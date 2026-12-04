/**
 * AXS-024 — Contract expiry date and message to signers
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
const {
  CONTRACT_EXPIRY_DEFAULT_DAYS,
  CONTRACT_MESSAGE_MAX_LENGTH,
  generateToken,
  hashToken,
} = await import("@axa-sign/shared");
const { verifyAuditChain } = await import("@axa-sign/domain");
const { generateCertificate } = await import("@axa-sign/pdf");
const { createStorageClient } = await import("@axa-sign/storage");
const { emailQueue, webhookQueue, getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");
const { CertificateService } = await import("../src/modules/certificates/certificate.service.js");
const { DocumentService } = await import("../src/modules/documents/document.service.js");
const { ContractService } = await import("../src/modules/contracts/contract.service.js");
const { SigningService } = await import("../src/modules/signing/signing.service.js");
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
    issuer: "AXS-024-test",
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

async function seedOrgAndUser(label: string) {
  const suffix = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const org = await prisma.organization.create({
    data: { name: `AXS024 ${label}`, slug: `axs024-${suffix}` },
  });
  createdOrgIds.push(org.id);

  const user = await prisma.user.create({
    data: {
      email: `axs024-${suffix}@test.invalid`,
      firstName: "Sender",
      lastName: label,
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

async function attachPdfAndSigners(
  orgId: string,
  userId: string,
  contractId: string,
  label: string,
  orders: number[] = [1]
) {
  const docService = new DocumentService();
  const doc = await docService.upload(
    orgId,
    userId,
    makeMulterFile(`${label}.pdf`, await validPdfBuffer(label)),
    contractId
  );
  createdStorageKeys.push(doc.storageKey);

  const participants = [];
  for (let i = 0; i < orders.length; i++) {
    const p = await prisma.participant.create({
      data: {
        contractId,
        name: `Signer ${i + 1}`,
        email: `s${i + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
        type: "SIGNER",
        signingOrder: orders[i],
        status: "PENDING",
      },
    });
    participants.push(p);
  }
  return participants;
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
  return `198.51.102.${(ipCounter++ % 240) + 1}`;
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

test("AXS-024: expiresAt validation, 30-day default at send, and explicit value preserved", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("expiry-default");

  // Past expiresAt rejected on create (400)
  const pastRes = await fetch(`${srv.baseUrl}/api/v1/contracts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({
      title: "Past Contract",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  });
  assert.equal(pastRes.status, 400);

  // Create without expiresAt -> still null in DRAFT -> default 30d applied at send
  const createRes = await fetch(`${srv.baseUrl}/api/v1/contracts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ title: "Default Expiry" }),
  });
  assert.equal(createRes.status, 201);
  const draft = (await createRes.json()) as any;
  assert.equal(draft.expiresAt, null);

  await attachPdfAndSigners(org.id, user.id, draft.id, "default-exp");
  const beforeSend = Date.now();
  const sendRes = await fetch(`${srv.baseUrl}/api/v1/contracts/${draft.id}/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": nextIp() },
  });
  assert.equal(sendRes.status, 200);
  const sent = (await sendRes.json()) as any;
  const expectedMs = CONTRACT_EXPIRY_DEFAULT_DAYS * 24 * 60 * 60 * 1000;
  const delta = new Date(sent.expiresAt).getTime() - beforeSend;
  assert.ok(delta >= expectedMs - 10_000 && delta <= expectedMs + 10_000);

  // Explicit future expiresAt is kept
  const customDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const createCustomRes = await fetch(`${srv.baseUrl}/api/v1/contracts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({ title: "Custom Expiry", expiresAt: customDate.toISOString() }),
  });
  assert.equal(createCustomRes.status, 201);
  const customDraft = (await createCustomRes.json()) as any;
  await attachPdfAndSigners(org.id, user.id, customDraft.id, "custom-exp");
  const sendCustomRes = await fetch(`${srv.baseUrl}/api/v1/contracts/${customDraft.id}/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": nextIp() },
  });
  assert.equal(sendCustomRes.status, 200);
  const sentCustom = (await sendCustomRes.json()) as any;
  assert.equal(new Date(sentCustom.expiresAt).toISOString(), customDate.toISOString());
});

test("AXS-024: message stored, over-length rejected (400), and returned in contract response", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { accessToken } = await seedOrgAndUser("message-crud");

  const overRes = await fetch(`${srv.baseUrl}/api/v1/contracts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({
      title: "Too Long Message",
      message: "a".repeat(CONTRACT_MESSAGE_MAX_LENGTH + 1),
    }),
  });
  assert.equal(overRes.status, 400);

  const okRes = await fetch(`${srv.baseUrl}/api/v1/contracts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({
      title: "With Message",
      message: "Please review & sign.\nThanks!",
    }),
  });
  assert.equal(okRes.status, 201);
  const created = (await okRes.json()) as any;
  assert.equal(created.message, "Please review & sign.\nThanks!");

  const getRes = await fetch(`${srv.baseUrl}/api/v1/contracts/${created.id}`, {
    headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": nextIp() },
  });
  assert.equal(getRes.status, 200);
  const fetched = (await getRes.json()) as any;
  assert.equal(fetched.message, "Please review & sign.\nThanks!");
});

test("AXS-024: expiresAt and message cannot be changed after send", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("frozen");
  const contractsService = new ContractService();
  const contract = await contractsService.create(org.id, user.id, {
    title: "Frozen Contract",
    source: "MANUAL",
    message: "Initial message",
  });
  await attachPdfAndSigners(org.id, user.id, contract.id, "frozen");
  await contractsService.send(org.id, contract.id, user.id);

  const patchRes = await fetch(`${srv.baseUrl}/api/v1/contracts/${contract.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "X-Forwarded-For": nextIp(),
    },
    body: JSON.stringify({
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      message: "Tampered",
    }),
  });
  assert.equal(patchRes.status, 409);

  const dbContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
  assert.equal(dbContract.message, "Initial message");
});

test("AXS-024: first invitation, next-signer invitation, and resend emails contain escaped message with line breaks, never in subject", async () => {
  const { org, user } = await seedOrgAndUser("emails");
  const contractsService = new ContractService();
  const signingService = new SigningService();

  const rawMessage = "Line 1 <script>alert(1)</script>\nLine 2 & Co";
  const contract = await contractsService.create(org.id, user.id, {
    title: "Msg Email Contract",
    source: "MANUAL",
    message: rawMessage,
  });
  const participants = await attachPdfAndSigners(org.id, user.id, contract.id, "emails", [1, 2]);

  const jobsBefore = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const beforeIds = new Set(jobsBefore.map((j) => j.id));

  // 1. First invitation
  await contractsService.send(org.id, contract.id, user.id);
  // 2. Resend to first signer
  await contractsService.resendInvitation(org.id, contract.id, participants[0].id, user.id);

  const jobsAfterResend = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const firstSignerJobs = jobsAfterResend.filter(
    (j) => !beforeIds.has(j.id) && j.data?.to === participants[0].email
  );
  assert.equal(firstSignerJobs.length, 2);

  for (const job of firstSignerJobs) {
    assert.equal(job.data.subject.includes("Line 1"), false);
    assert.equal(job.data.subject.includes("<script>"), false);
    assert.equal(job.data.html.includes("<script>"), false);
    assert.equal(
      job.data.html.includes("Line 1 &lt;script&gt;alert(1)&lt;/script&gt;<br>Line 2 &amp; Co"),
      true
    );
  }

  // Extract the active token for signer 1, sign -> triggers next-signer invitation to signer 2
  const activeSession = await prisma.signingSession.findFirstOrThrow({
    where: { participantId: participants[0].id, expiresAt: { gt: new Date() } },
  });
  const candidateTokens = firstSignerJobs.map((j) => {
    const m = j.data.html.match(/\/session\/([A-Za-z0-9_-]+)/);
    assert.ok(m);
    return m[1];
  });
  const token1 = candidateTokens.find((t) => hashToken(t) === activeSession.tokenHash);
  assert.ok(token1, "Expected active session token in email jobs");

  await signingService.recordConsent(token1, "127.0.0.1", "test");
  await signingService.authenticate(token1, "127.0.0.1", "test");
  await signingService.sign(token1, {
    type: "DRAWN",
    imageData: SIGNATURE_DATA,
    fieldX: 100,
    fieldY: 100,
    page: 1,
  });

  const jobsAfterSign = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const secondSignerJobs = jobsAfterSign.filter(
    (j) => !beforeIds.has(j.id) && j.data?.to === participants[1].email
  );
  assert.equal(secondSignerJobs.length, 1);
  assert.equal(secondSignerJobs[0].data.subject.includes("Line 1"), false);
  assert.equal(
    secondSignerJobs[0].data.html.includes(
      "Line 1 &lt;script&gt;alert(1)&lt;/script&gt;<br>Line 2 &amp; Co"
    ),
    true
  );
});

test("AXS-024: past expiresAt (before job runs) refuses sign, decline, resend, session, and document with CONTRACT_EXPIRED", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("runtime-expiry");
  const contractsService = new ContractService();
  const signingService = new SigningService();

  const contract = await contractsService.create(org.id, user.id, {
    title: "Expired At Runtime",
    source: "MANUAL",
  });
  const participants = await attachPdfAndSigners(org.id, user.id, contract.id, "runtime-exp");
  await contractsService.send(org.id, contract.id, user.id);

  // Set expiresAt in the past directly in DB (job has NOT run yet; status is still SENT)
  await prisma.contract.update({
    where: { id: contract.id },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });

  const rawToken = generateToken(32);
  await prisma.signingSession.create({
    data: {
      participantId: participants[0].id,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      consentAcceptedAt: new Date(),
      authenticatedAt: new Date(),
    },
  });

  // GET session -> 409 CONTRACT_EXPIRED
  const sessionRes = await fetch(`${srv.baseUrl}/api/v1/signing/session/${rawToken}`, {
    headers: { "X-Forwarded-For": nextIp() },
  });
  assert.equal(sessionRes.status, 409);
  assert.equal(((await sessionRes.json()) as any).code, "CONTRACT_EXPIRED");

  // GET document -> 409 CONTRACT_EXPIRED
  const docRes = await fetch(`${srv.baseUrl}/api/v1/signing/session/${rawToken}/document`, {
    headers: { "X-Forwarded-For": nextIp() },
  });
  assert.equal(docRes.status, 409);
  assert.equal(((await docRes.json()) as any).code, "CONTRACT_EXPIRED");

  // POST decline -> 409 CONTRACT_EXPIRED
  const declineRes = await fetch(`${srv.baseUrl}/api/v1/signing/session/${rawToken}/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": nextIp() },
    body: JSON.stringify({ reason: "Too late" }),
  });
  assert.equal(declineRes.status, 409);
  assert.equal(((await declineRes.json()) as any).code, "CONTRACT_EXPIRED");

  // POST resend -> 409 CONTRACT_EXPIRED
  const resendRes = await fetch(
    `${srv.baseUrl}/api/v1/contracts/${contract.id}/participants/${participants[0].id}/resend`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": nextIp() },
    }
  );
  assert.equal(resendRes.status, 409);
  assert.equal(((await resendRes.json()) as any).code, "CONTRACT_EXPIRED");

  // sign() -> 409 CONTRACT_EXPIRED, nothing written
  await assert.rejects(
    () =>
      signingService.sign(rawToken, {
        type: "DRAWN",
        imageData: SIGNATURE_DATA,
        fieldX: 100,
        fieldY: 100,
        page: 1,
      }),
    (err: any) => err?.statusCode === 409 && err?.code === "CONTRACT_EXPIRED"
  );
  assert.equal(await prisma.signature.count({ where: { contractId: contract.id } }), 0);
});

test("AXS-024: expiry job transitions due SENT, VIEWED, IN_PROGRESS contracts, revokes sessions, skips steps, writes system audit & webhook", async () => {
  const { org, user } = await seedOrgAndUser("job-due");
  await prisma.webhookEndpoint.create({
    data: {
      organizationId: org.id,
      url: "https://example.invalid/expired-hook",
      secret: "secret",
      events: ["contract.expired"],
      active: true,
    },
  });

  const dueIds: string[] = [];
  for (const status of ["SENT", "VIEWED", "IN_PROGRESS"] as const) {
    const c = await prisma.contract.create({
      data: {
        title: `Due ${status}`,
        organizationId: org.id,
        createdBy: user.id,
        source: "MANUAL",
        status,
        sentAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 10_000),
      },
    });
    const p = await prisma.participant.create({
      data: {
        contractId: c.id,
        name: "Signer",
        email: `due-${status}-${Date.now()}@test.invalid`,
        type: "SIGNER",
        signingOrder: 1,
        status: "PENDING",
      },
    });
    await prisma.signingStep.create({
      data: { contractId: c.id, participantId: p.id, step: 1, type: "SIGN", status: "WAITING" },
    });
    await prisma.signingSession.create({
      data: {
        participantId: p.id,
        tokenHash: hashToken(generateToken(32)),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    dueIds.push(c.id);
  }

  const contractsService = new ContractService();
  const res = await contractsService.expireDueContracts();
  assert.ok(res.expired >= 3);

  for (const id of dueIds) {
    const c = await prisma.contract.findUniqueOrThrow({ where: { id } });
    assert.equal(c.status, "EXPIRED");

    const activeSessions = await prisma.signingSession.count({
      where: { participant: { contractId: id }, expiresAt: { gt: new Date() } },
    });
    assert.equal(activeSessions, 0);

    const step = await prisma.signingStep.findFirstOrThrow({ where: { contractId: id } });
    assert.equal(step.status, "SKIPPED");
    assert.ok(step.completedAt);

    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { contractId: id, type: "contract.expired" },
    });
    assert.equal(audit.userId, null);
  }

  // Verify audit chain for org is valid
  const orgEvents = await prisma.auditEvent.findMany({
    where: { organizationId: org.id },
    orderBy: { sequence: "asc" },
  });
  const chainResult = verifyAuditChain(
    orgEvents.map((e) => ({
      id: e.id,
      type: e.type,
      organizationId: e.organizationId,
      contractId: e.contractId ?? undefined,
      userId: e.userId ?? undefined,
      data: (e.data as Record<string, unknown>) || {},
      hash: e.hash,
      previousHash: e.previousHash ?? undefined,
      createdAt: e.createdAt,
    }))
  );
  assert.equal(chainResult.isValid, true);

  const whCount = await prisma.webhookDelivery.count({
    where: { event: "contract.expired", endpoint: { organizationId: org.id } },
  });
  assert.equal(whCount, 3);
});

test("AXS-024: expiry job ignores future, DRAFT, COMPLETED, DECLINED, and CANCELLED contracts", async () => {
  const { org, user } = await seedOrgAndUser("job-ignore");

  const specs = [
    { status: "SENT" as const, expiresAt: new Date(Date.now() + 3600_000) },
    { status: "DRAFT" as const, expiresAt: new Date(Date.now() - 10_000) },
    { status: "COMPLETED" as const, expiresAt: new Date(Date.now() - 10_000) },
    { status: "DECLINED" as const, expiresAt: new Date(Date.now() - 10_000) },
    { status: "CANCELLED" as const, expiresAt: new Date(Date.now() - 10_000) },
  ];

  const created = [];
  for (const spec of specs) {
    const c = await prisma.contract.create({
      data: {
        title: `Ignore ${spec.status}`,
        organizationId: org.id,
        createdBy: user.id,
        source: "MANUAL",
        status: spec.status,
        expiresAt: spec.expiresAt,
      },
    });
    created.push({ id: c.id, expected: spec.status });
  }

  const contractsService = new ContractService();
  await contractsService.expireDueContracts();

  for (const item of created) {
    const c = await prisma.contract.findUniqueOrThrow({ where: { id: item.id } });
    assert.equal(c.status, item.expected);
  }
});

test("AXS-024: expiry job second run is a no-op", async () => {
  const { org, user } = await seedOrgAndUser("job-idempotent");
  await prisma.webhookEndpoint.create({
    data: {
      organizationId: org.id,
      url: "https://example.invalid/idemp-hook",
      secret: "secret",
      events: ["contract.expired"],
      active: true,
    },
  });

  const c = await prisma.contract.create({
    data: {
      title: "Idempotent Expiry",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "SENT",
      sentAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 10_000),
    },
  });

  const contractsService = new ContractService();
  await contractsService.expireDueContracts();
  const second = await contractsService.expireDueContracts();
  assert.equal(second.expired, 0);

  const audits = await prisma.auditEvent.count({
    where: { contractId: c.id, type: "contract.expired" },
  });
  assert.equal(audits, 1);

  const whs = await prisma.webhookDelivery.count({
    where: { event: "contract.expired", endpoint: { organizationId: org.id } },
  });
  assert.equal(whs, 1);
});

test("AXS-024: expiry job respects batch limit", async () => {
  const { org, user } = await seedOrgAndUser("job-batch");
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const c = await prisma.contract.create({
      data: {
        title: `Batch ${i}`,
        organizationId: org.id,
        createdBy: user.id,
        source: "MANUAL",
        status: "SENT",
        sentAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 10_000 - i * 1000),
      },
    });
    ids.push(c.id);
  }

  const contractsService = new ContractService();
  const firstRun = await contractsService.expireDueContracts(2);
  assert.equal(firstRun.expired, 2);

  const expiredAfterFirst = await prisma.contract.count({
    where: { id: { in: ids }, status: "EXPIRED" },
  });
  assert.equal(expiredAfterFirst, 2);

  const secondRun = await contractsService.expireDueContracts(2);
  assert.equal(secondRun.expired, 1);
});

test("AXS-024: expiry job vs last signature 50 races leave one terminal outcome without deadlock", async () => {
  const contractsService = new ContractService();
  const signingService = new SigningService();

  for (let i = 0; i < 50; i++) {
    const { org, user } = await seedOrgAndUser(`exp-race-${i}`);
    const contract = await prisma.contract.create({
      data: {
        title: `Exp Race ${i}`,
        organizationId: org.id,
        createdBy: user.id,
        source: "MANUAL",
        status: "DRAFT",
      },
    });
    const participants = await attachPdfAndSigners(org.id, user.id, contract.id, `exp-race-${i}`);
    await prisma.contract.update({
      where: { id: contract.id },
      data: {
        status: "SENT",
        sentAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() - 10_000),
      },
    });

    const token = generateToken(32);
    await prisma.signingSession.create({
      data: {
        participantId: participants[0].id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
        consentAcceptedAt: new Date(),
        authenticatedAt: new Date(),
      },
    });

    await Promise.allSettled([
      contractsService.expireDueContracts(),
      signingService.sign(token, {
        type: "DRAWN",
        imageData: SIGNATURE_DATA,
        fieldX: 100,
        fieldY: 100,
        page: 1,
      }),
    ]);

    const finalContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    assert.ok(
      finalContract.status === "EXPIRED" || finalContract.status === "COMPLETED",
      `Iteration ${i} unexpected status: ${finalContract.status}`
    );
  }
});

test("AXS-024: forced commit failure in expiry job rolls back status, sessions, steps, audit row, and queues no webhook", async () => {
  const { org, user } = await seedOrgAndUser("exp-rollback");
  await prisma.webhookEndpoint.create({
    data: {
      organizationId: org.id,
      url: "https://example.invalid/rollback-hook",
      secret: "secret",
      events: ["contract.expired"],
      active: true,
    },
  });

  const contract = await prisma.contract.create({
    data: {
      title: "Rollback Expiry",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "SENT",
      sentAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 10_000),
    },
  });
  const p = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "Signer",
      email: `rb-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "PENDING",
    },
  });
  await prisma.signingStep.create({
    data: { contractId: contract.id, participantId: p.id, step: 1, type: "SIGN", status: "WAITING" },
  });
  await prisma.signingSession.create({
    data: {
      participantId: p.id,
      tokenHash: hashToken(generateToken(32)),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });

  const fnName = `fail_exp_${contract.id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const trigName = `trg_${fnName}`;
  const contractsService = new ContractService();

  try {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigName}" ON "contracts";`);
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION "${fnName}"() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = '${contract.id}' AND NEW.status = 'EXPIRED' THEN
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

    await assert.rejects(() => contractsService.expireDueContracts());
  } finally {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigName}" ON "contracts";`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${fnName}"();`);
  }

  const dbContract = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
  assert.equal(dbContract.status, "SENT");

  const activeSessions = await prisma.signingSession.count({
    where: { participantId: p.id, expiresAt: { gt: new Date() } },
  });
  assert.equal(activeSessions, 1);

  const step = await prisma.signingStep.findFirstOrThrow({ where: { contractId: contract.id } });
  assert.equal(step.status, "WAITING");

  const audits = await prisma.auditEvent.count({
    where: { contractId: contract.id, type: "contract.expired" },
  });
  assert.equal(audits, 0);

  const whs = await prisma.webhookDelivery.count({
    where: { event: "contract.expired", endpoint: { organizationId: org.id } },
  });
  assert.equal(whs, 0);
});
