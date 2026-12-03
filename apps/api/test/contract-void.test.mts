/**
 * AXS-023 — Void (cancel) a contract
 */

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const { default: prisma } = await import("@axa-sign/database");
const { signAccessToken } = await import("@axa-sign/auth");
const { generateToken, hashToken, REASON_MAX_LENGTH } = await import("@axa-sign/shared");
const { generateCertificate } = await import("@axa-sign/pdf");
const { createStorageClient } = await import("@axa-sign/storage");
const { contractVoidedEmail } = await import("@axa-sign/notifications");
const { emailQueue, webhookQueue, getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");
const { CertificateService } = await import("../src/modules/certificates/certificate.service.js");
const { DocumentService } = await import("../src/modules/documents/document.service.js");
const { SigningService } = await import("../src/modules/signing/signing.service.js");
const { ContractService } = await import("../src/modules/contracts/contract.service.js");
const { registerEventHandlers } = await import("../src/events/register.js");

registerEventHandlers(new CertificateService());

const SIGNATURE_DATA =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X1uAAAAABJRU5ErkJggg==";

const storage = createStorageClient();
const createdOrgIds: string[] = [];
const createdStorageKeys: string[] = [];

async function validPdfBuffer(label: string): Promise<Buffer> {
  return generateCertificate({
    contractTitle: label,
    contractId: label,
    documentHash: "0".repeat(64),
    completedAt: new Date(),
    participants: [],
    serialNumber: label,
    issuer: "AXS-023-test",
  });
}

function makeMulterFile(name: string, buffer: Buffer): Express.Multer.File {
  return {
    fieldname: "file",
    originalname: name,
    encoding: "7bit",
    mimetype: "application/pdf",
    size: buffer.length,
    buffer,
    destination: "",
    filename: name,
    path: "",
  } as unknown as Express.Multer.File;
}

async function seedOrgAndUser(label: string, customName?: { firstName: string; lastName: string }) {
  const suffix = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const org = await prisma.organization.create({
    data: { name: `AXS023 ${label}`, slug: `axs023-${suffix}` },
  });
  createdOrgIds.push(org.id);

  const user = await prisma.user.create({
    data: {
      email: `axs023-${suffix}@test.invalid`,
      firstName: customName?.firstName ?? "Sender",
      lastName: customName?.lastName ?? label,
      passwordHash: "x",
      organizationId: org.id,
      role: "ADMIN",
    },
  });

  const accessToken = signAccessToken({
    sub: user.id,
    email: user.email,
    role: user.role,
    organizationId: org.id,
  });

  return { org, user, accessToken };
}

async function seedContract(
  orgId: string,
  userId: string,
  label: string,
  options?: {
    title?: string;
    status?: "DRAFT" | "SENT" | "VIEWED" | "IN_PROGRESS" | "COMPLETED" | "DECLINED" | "EXPIRED" | "CANCELLED";
    withPdf?: boolean;
    participants?: Array<{
      name?: string;
      email?: string;
      type?: "SIGNER" | "APPROVER" | "VIEWER";
      status?: "PENDING" | "SENT" | "IN_PROGRESS" | "SIGNED" | "DECLINED" | "EXPIRED";
      signingOrder?: number;
      withSession?: boolean;
      completedSession?: boolean;
      consentAndAuth?: boolean;
      stepStatus?: "PENDING" | "WAITING" | "IN_PROGRESS" | "COMPLETED" | "SKIPPED" | "DECLINED";
    }>;
  }
) {
  const status = options?.status ?? "SENT";
  let contract = await prisma.contract.create({
    data: {
      title: options?.title ?? `Void Contract ${label}`,
      organizationId: orgId,
      createdBy: userId,
      source: "MANUAL",
      status: "DRAFT",
    },
  });

  if (options?.withPdf) {
    const docService = new DocumentService();
    const doc = await docService.upload(
      orgId,
      userId,
      makeMulterFile(`${label}.pdf`, await validPdfBuffer(label)),
      contract.id
    );
    createdStorageKeys.push(doc.storageKey);
  }

  if (status !== "DRAFT") {
    contract = await prisma.contract.update({
      where: { id: contract.id },
      data: {
        status,
        sentAt: new Date(),
        cancelledAt: status === "CANCELLED" ? new Date(Date.now() - 60_000) : null,
      },
    });
  }

  const participants: Array<{ id: string; name: string; email: string; token?: string }> = [];
  const specs = options?.participants ?? [{ type: "SIGNER", signingOrder: 1, withSession: true }];

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const p = await prisma.participant.create({
      data: {
        contractId: contract.id,
        name: spec.name ?? `Signer ${i + 1}`,
        email:
          spec.email ??
          `s${i + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
        type: spec.type ?? "SIGNER",
        signingOrder: spec.signingOrder ?? 1,
        status: spec.status ?? "PENDING",
        signedAt: spec.status === "SIGNED" ? new Date() : null,
      },
    });

    if (spec.stepStatus) {
      await prisma.signingStep.create({
        data: {
          contractId: contract.id,
          participantId: p.id,
          step: i + 1,
          type: spec.type === "APPROVER" ? "APPROVE" : "SIGN",
          status: spec.stepStatus,
        },
      });
    }

    let token: string | undefined;
    if (spec.withSession !== false) {
      token = generateToken(32);
      await prisma.signingSession.create({
        data: {
          participantId: p.id,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
          completedAt: spec.completedSession ? new Date() : null,
          consentAcceptedAt: spec.consentAndAuth ? new Date() : null,
          authenticatedAt: spec.consentAndAuth ? new Date() : null,
        },
      });
    }

    participants.push({ id: p.id, name: p.name, email: p.email, token });
  }

  return { contract, participants };
}

async function startServer() {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    },
  };
}

let ipCounter = 1;
function nextIp() {
  return `198.51.101.${(ipCounter++ % 240) + 1}`;
}

test.after(async () => {
  if (createdOrgIds.length > 0) {
    await prisma.contract.updateMany({
      where: { organizationId: { in: createdOrgIds } },
      data: { currentVersionId: null },
    });
    await prisma.organization.deleteMany({
      where: { id: { in: createdOrgIds } },
    });
  }
  await Promise.all(
    createdStorageKeys.map((k) => storage.delete(k).catch(() => undefined))
  );
  await emailQueue.close().catch(() => undefined);
  await webhookQueue.close().catch(() => undefined);
  await getRedisConnection().quit().catch(() => undefined);
  await prisma.$disconnect();
});

test("AXS-023: void succeeds with cancelledAt, step SKIPPED, unchanged participant status, and audit event", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("success");
  const { contract, participants } = await seedContract(org.id, user.id, "success", {
    status: "IN_PROGRESS",
    participants: [
      { type: "SIGNER", status: "SIGNED", withSession: true, completedSession: true, stepStatus: "COMPLETED" },
      { type: "SIGNER", status: "PENDING", withSession: true, stepStatus: "WAITING" },
    ],
  });

  const res = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "  Terms renegotiated  " }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.status, "CANCELLED");
  assert.ok(body.cancelledAt);

  const steps = await prisma.signingStep.findMany({
    where: { contractId: contract.id },
    orderBy: { step: "asc" },
  });
  assert.equal(steps[0].status, "COMPLETED");
  assert.equal(steps[1].status, "SKIPPED");
  assert.ok(steps[1].completedAt);

  const dbParticipants = await prisma.participant.findMany({
    where: { contractId: contract.id },
    orderBy: { id: "asc" },
  });
  const p0 = dbParticipants.find((p) => p.id === participants[0].id)!;
  const p1 = dbParticipants.find((p) => p.id === participants[1].id)!;
  assert.equal(p0.status, "SIGNED");
  assert.equal(p1.status, "PENDING");

  const auditEvents = await prisma.auditEvent.findMany({
    where: { contractId: contract.id, type: "contract.cancelled" },
  });
  assert.equal(auditEvents.length, 1);
  assert.equal(auditEvents[0].userId, user.id);
  assert.deepEqual(auditEvents[0].data, { reason: "Terms renegotiated" });
});

test("AXS-023: reason validation rejects missing, empty, whitespace, and oversized reasons with 400", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("validation");
  const { contract } = await seedContract(org.id, user.id, "validation");

  const invalidBodies = [
    {},
    { reason: "" },
    { reason: "   " },
    { reason: "x".repeat(REASON_MAX_LENGTH + 1) },
  ];
  for (const payload of invalidBodies) {
    const res = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Forwarded-For": nextIp(),
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400);
  }
});

test("AXS-023: cross-organization contract returns 404 and malformed id returns 400", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { accessToken: tokenA } = await seedOrgAndUser("scope-a");
  const { org: orgB, user: userB } = await seedOrgAndUser("scope-b");
  const { contract: contractB } = await seedContract(orgB.id, userB.id, "scope-b");

  const crossOrg = await fetch(`${srv.baseUrl}/api/v1/contracts/${contractB.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenA}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "No access" }),
  });
  assert.equal(crossOrg.status, 404);

  const badId = await fetch(`${srv.baseUrl}/api/v1/contracts/not-a-cuid/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenA}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "Bad id" }),
  });
  assert.equal(badId.status, 400);
});

test("AXS-023: void on COMPLETED, DECLINED, and EXPIRED contracts returns 409 and writes nothing", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("terminal");

  for (const status of ["COMPLETED", "DECLINED", "EXPIRED"] as const) {
    const { contract } = await seedContract(org.id, user.id, `term-${status}`, { status });
    const res = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Forwarded-For": nextIp(),
      },
      body: JSON.stringify({ reason: "Too late" }),
    });
    assert.equal(res.status, 409, `Expected 409 for ${status}`);

    const after = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    assert.equal(after.status, status);
    assert.equal(after.cancelledAt, null);

    const audits = await prisma.auditEvent.count({
      where: { contractId: contract.id, type: "contract.cancelled" },
    });
    assert.equal(audits, 0);
  }
});

test("AXS-023: second void is idempotent and sends no second email, audit event, or webhook", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("idempotent");
  const { contract, participants } = await seedContract(org.id, user.id, "idempotent");
  await prisma.webhookEndpoint.create({
    data: {
      organizationId: org.id,
      url: "https://example.invalid/webhook",
      secret: "secret",
      events: ["contract.cancelled"],
      active: true,
    },
  });

  const first = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "Original reason" }),
  });
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as any;

  const emailJobsBefore = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const emailBeforeIds = new Set(emailJobsBefore.map((j) => j.id));
  const whBefore = await prisma.webhookDelivery.count({ where: { event: "contract.cancelled" } });

  const second = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "Second reason" }),
  });
  assert.equal(second.status, 200);
  const secondBody = (await second.json()) as any;
  assert.equal(secondBody.cancelledAt, firstBody.cancelledAt);

  const audits = await prisma.auditEvent.findMany({
    where: { contractId: contract.id, type: "contract.cancelled" },
  });
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].data, { reason: "Original reason" });

  const emailJobsAfter = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const newEmails = emailJobsAfter.filter(
    (j) => !emailBeforeIds.has(j.id) && j.data?.to === participants[0].email
  );
  assert.equal(newEmails.length, 0);

  const whAfter = await prisma.webhookDelivery.count({ where: { event: "contract.cancelled" } });
  assert.equal(whAfter, whBefore);
});

test("AXS-023: revokes ALL active sessions including signed participants' tokens", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("revoke-all");
  const { contract, participants } = await seedContract(org.id, user.id, "revoke-all", {
    status: "IN_PROGRESS",
    participants: [
      { type: "SIGNER", status: "SIGNED", withSession: true, completedSession: true },
      { type: "SIGNER", status: "PENDING", withSession: true },
    ],
  });

  const res = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "Void agreement" }),
  });
  assert.equal(res.status, 200);

  for (const p of participants) {
    const sRes = await fetch(`${srv.baseUrl}/api/v1/signing/session/${p.token}`, {
      headers: { "X-Forwarded-For": nextIp() },
    });
    assert.equal(sRes.status, 401);
  }
});

test("AXS-023: signing attempt after void is refused and writes no signature or version", async () => {
  const { org, user } = await seedOrgAndUser("sign-after-void");
  const { contract, participants } = await seedContract(org.id, user.id, "sign-after-void", {
    withPdf: true,
    participants: [{ type: "SIGNER", status: "PENDING", withSession: true, consentAndAuth: true }],
  });

  const contractsService = new ContractService();
  const signingService = new SigningService();

  await contractsService.cancel(org.id, contract.id, user.id, "Cancelled before sign");

  await assert.rejects(
    () =>
      signingService.sign(participants[0].token!, {
        type: "DRAWN",
        imageData: SIGNATURE_DATA,
        fieldX: 100,
        fieldY: 100,
        page: 1,
      }),
    (err: any) => err?.statusCode === 409
  );

  const sigCount = await prisma.signature.count({ where: { contractId: contract.id } });
  const versionCount = await prisma.contractVersion.count({ where: { contractId: contract.id } });
  assert.equal(sigCount, 0);
  assert.equal(versionCount, 1);
});

test("AXS-023: void vs last signature 50 races leave exactly one terminal outcome without deadlock", async () => {
  const contractsService = new ContractService();
  const signingService = new SigningService();

  for (let i = 0; i < 50; i++) {
    const { org, user } = await seedOrgAndUser(`race-${i}`);
    const { contract, participants } = await seedContract(org.id, user.id, `race-${i}`, {
      withPdf: true,
      participants: [{ type: "SIGNER", status: "PENDING", withSession: true, consentAndAuth: true }],
    });

    const [voidRes, signRes] = await Promise.allSettled([
      contractsService.cancel(org.id, contract.id, user.id, `Race ${i}`),
      signingService.sign(participants[0].token!, {
        type: "DRAWN",
        imageData: SIGNATURE_DATA,
        fieldX: 100,
        fieldY: 100,
        page: 1,
      }),
    ]);

    const finalContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    assert.ok(
      finalContract.status === "CANCELLED" || finalContract.status === "COMPLETED",
      `Iteration ${i} unexpected status: ${finalContract.status}`
    );

    if (finalContract.status === "CANCELLED") {
      assert.equal(voidRes.status, "fulfilled");
      assert.equal(signRes.status, "rejected");
    } else {
      assert.equal(signRes.status, "fulfilled");
      assert.equal(voidRes.status, "rejected");
    }
  }
});

test("AXS-023: void vs decline and void vs resend leave one consistent final state", async () => {
  const contractsService = new ContractService();
  const signingService = new SigningService();

  // Void vs decline
  {
    const { org, user } = await seedOrgAndUser("void-decline");
    const { contract, participants } = await seedContract(org.id, user.id, "void-decline");

    const [voidRes, declineRes] = await Promise.allSettled([
      contractsService.cancel(org.id, contract.id, user.id, "Void wins or loses"),
      signingService.decline(participants[0].token!, "Decline wins or loses"),
    ]);

    const finalContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    assert.ok(finalContract.status === "CANCELLED" || finalContract.status === "DECLINED");
    if (finalContract.status === "CANCELLED") {
      assert.equal(voidRes.status, "fulfilled");
      assert.equal(declineRes.status, "rejected");
    } else {
      assert.equal(declineRes.status, "fulfilled");
      assert.equal(voidRes.status, "rejected");
    }
  }

  // Void vs resend
  {
    const { org, user } = await seedOrgAndUser("void-resend");
    const { contract, participants } = await seedContract(org.id, user.id, "void-resend");

    const [voidRes, resendRes] = await Promise.allSettled([
      contractsService.cancel(org.id, contract.id, user.id, "Void"),
      contractsService.resendInvitation(org.id, contract.id, participants[0].id, user.id),
    ]);

    assert.equal(voidRes.status, "fulfilled");
    const finalContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    assert.equal(finalContract.status, "CANCELLED");

    const activeSessions = await prisma.signingSession.count({
      where: { participantId: participants[0].id, expiresAt: { gt: new Date() } },
    });
    if (resendRes.status === "fulfilled") {
      // Resend committed first, then void revoked the new session
      assert.equal(activeSessions, 0);
    } else {
      // Void committed first, then resend was rejected with 409
      assert.equal(activeSessions, 0);
    }
  }
});

test("AXS-023: forced commit-time failure rolls back status, sessions, steps, audit row, and queues no email", async () => {
  const { org, user } = await seedOrgAndUser("commit-rollback");
  const { contract, participants } = await seedContract(org.id, user.id, "commit-rollback", {
    participants: [{ type: "SIGNER", status: "PENDING", withSession: true, stepStatus: "WAITING" }],
  });

  const emailBefore = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const beforeIds = new Set(emailBefore.map((j) => j.id));

  const fnName = `fail_void_${contract.id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const trigName = `trg_${fnName}`;
  const contractsService = new ContractService();

  try {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigName}" ON "contracts";`);
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION "${fnName}"() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${contract.id}' AND NEW.status = 'CANCELLED' THEN
          RAISE EXCEPTION 'Forced deferred commit failure for %', NEW.id;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER "${trigName}"
      AFTER UPDATE ON "contracts"
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW
      EXECUTE FUNCTION "${fnName}"();
    `);

    await assert.rejects(() =>
      contractsService.cancel(org.id, contract.id, user.id, "Should roll back")
    );
  } finally {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigName}" ON "contracts";`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${fnName}"();`);
  }

  const dbContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
  assert.equal(dbContract.status, "SENT");
  assert.equal(dbContract.cancelledAt, null);

  const session = await prisma.signingSession.findFirstOrThrow({
    where: { participantId: participants[0].id },
  });
  assert.ok(session.expiresAt > new Date());

  const step = await prisma.signingStep.findFirstOrThrow({ where: { contractId: contract.id } });
  assert.equal(step.status, "WAITING");

  const audits = await prisma.auditEvent.count({
    where: { contractId: contract.id, type: "contract.cancelled" },
  });
  assert.equal(audits, 0);

  const emailAfter = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const newEmails = emailAfter.filter(
    (j) => !beforeIds.has(j.id) && j.data?.to === participants[0].email
  );
  assert.equal(newEmails.length, 0);
});

test("AXS-023: void email dedupes recipients, skips sender and viewers, strips CR/LF, and HTML-escapes", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("email-sanitization", {
    firstName: "<Alice>",
    lastName: "& Co",
  });

  const sharedEmail = `dup-${Date.now()}@test.invalid`;
  const signedEmail = `signed-${Date.now()}@test.invalid`;
  const viewerEmail = `viewer-${Date.now()}@test.invalid`;

  const { contract } = await seedContract(org.id, user.id, "email-sanitization", {
    title: "Contract <script>alert(1)</script>\r\nInjected",
    participants: [
      { name: "Dup 1", email: sharedEmail, type: "SIGNER", withSession: true },
      { name: "Dup 2", email: sharedEmail.toUpperCase(), type: "APPROVER", withSession: true },
      { name: "Signed User", email: signedEmail, type: "SIGNER", status: "SIGNED", withSession: false },
      { name: "Sender Copy", email: user.email, type: "SIGNER", withSession: true },
      { name: "Viewer", email: viewerEmail, type: "VIEWER", withSession: false },
    ],
  });

  const emailBefore = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const beforeIds = new Set(emailBefore.map((j) => j.id));

  const res = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "Internal secret reason" }),
  });
  assert.equal(res.status, 200);

  const emailAfter = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const newJobs = emailAfter.filter((j) => !beforeIds.has(j.id));
  const recipients = newJobs.map((j) => j.data?.to);

  assert.equal(recipients.filter((e) => e?.toLowerCase() === sharedEmail).length, 1);
  assert.equal(recipients.includes(signedEmail), true);
  assert.equal(recipients.includes(user.email), false);
  assert.equal(recipients.includes(viewerEmail), false);

  const sampleJob = newJobs.find((j) => j.data?.to === signedEmail)!;
  assert.equal(/[\r\n]/.test(sampleJob.data.subject), false);
  assert.equal(sampleJob.data.html.includes("<script>"), false);
  assert.equal(sampleJob.data.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
  assert.equal(sampleJob.data.html.includes("&lt;Alice&gt; &amp; Co"), true);
  assert.equal(sampleJob.data.html.includes("Internal secret reason"), false);

  const templateDirect = contractVoidedEmail({
    recipientName: "<b>Bob</b>",
    contractTitle: "Title\r\n<img src=x>",
    senderName: "Sender",
  });
  assert.equal(/[\r\n]/.test(templateDirect.subject), false);
  assert.equal(templateDirect.html.includes("&lt;b&gt;Bob&lt;/b&gt;"), true);
});

test("AXS-023: webhook is queued for contract.cancelled and accepted by endpoint validation", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("webhook");
  const { contract } = await seedContract(org.id, user.id, "webhook");

  const epRes = await fetch(`${srv.baseUrl}/api/v1/webhooks/endpoints`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({
      url: "https://example.invalid/hook",
      events: ["contract.cancelled"],
    }),
  });
  assert.equal(epRes.status, 201);
  const endpoint = (await epRes.json()) as any;

  const res = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}/void`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ reason: "Webhook test reason" }),
  });
  assert.equal(res.status, 200);

  const deliveries = await prisma.webhookDelivery.findMany({
    where: { endpointId: endpoint.id, event: "contract.cancelled" },
  });
  assert.equal(deliveries.length, 1);
  assert.equal((deliveries[0].payload as any).reason, "Webhook test reason");
});
