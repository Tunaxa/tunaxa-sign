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
const { generateToken, hashToken, DECLINE_REASON_MAX_LENGTH, sha256 } = await import("@axa-sign/shared");
const { emailQueue, webhookQueue, getRedisConnection } = await import("@axa-sign/queue");
const { contractDeclinedEmail } = await import("@axa-sign/notifications");
const { PDFDocument } = await import("pdf-lib");
const { createStorageClient, STORAGE_FOLDERS } = await import("@axa-sign/storage");
const { app } = await import("../src/app.js");
const { SigningService } = await import("../src/modules/signing/signing.service.js");
const { CertificateService } = await import("../src/modules/certificates/certificate.service.js");
const { registerEventHandlers } = await import("../src/events/register.js");

registerEventHandlers(new CertificateService());

const createdOrgIds: string[] = [];
const createdStorageKeys: string[] = [];
const storage = createStorageClient();

async function seedFixture(label: string, signerCount = 1) {
  const org = await prisma.organization.create({
    data: {
      name: label,
      slug: `axs021-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    },
  });
  createdOrgIds.push(org.id);

  const user = await prisma.user.create({
    data: {
      email: `axs021-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
      firstName: "Owner",
      lastName: label,
      passwordHash: "x",
      organizationId: org.id,
      role: "ADMIN",
    },
  });

  const contract = await prisma.contract.create({
    data: {
      title: `Decline Contract ${label}`,
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "IN_PROGRESS",
      sentAt: new Date(),
    },
  });

  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  const pdfBytes = Buffer.from(await pdf.save());
  const storageKey = `${STORAGE_FOLDERS.ORIGINAL}/${org.id}/${contract.id}/source.pdf`;
  await storage.upload(storageKey, pdfBytes, "application/pdf");
  createdStorageKeys.push(storageKey);

  const document = await prisma.document.create({
    data: {
      name: `${label}.pdf`,
      mimeType: "application/pdf",
      size: pdfBytes.length,
      sha256: sha256(pdfBytes),
      storageKey,
      organizationId: org.id,
    },
  });
  const version = await prisma.contractVersion.create({
    data: {
      contractId: contract.id,
      version: 1,
      sha256: sha256(pdfBytes),
      documentId: document.id,
      isCurrent: true,
      createdBy: user.id,
    },
  });
  await prisma.contract.update({
    where: { id: contract.id },
    data: { currentVersionId: version.id },
  });

  const participants: any[] = [];
  const sessions: Array<{ participantId: string; token: string; name: string }> = [];
  for (let i = 0; i < signerCount; i++) {
    const participant = await prisma.participant.create({
      data: {
        contractId: contract.id,
        name: `Signer ${i + 1}`,
        email: `signer${i + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
        type: "SIGNER",
        signingOrder: 1,
        status: "IN_PROGRESS",
      },
    });
    await prisma.signingStep.create({
      data: {
        contractId: contract.id,
        participantId: participant.id,
        step: i + 1,
        status: "IN_PROGRESS",
      },
    });
    const token = generateToken(32);
    await prisma.signingSession.create({
      data: {
        participantId: participant.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      },
    });
    participants.push(participant);
    sessions.push({ participantId: participant.id, token, name: participant.name });
  }

  return { org, user, contract, participants, sessions };
}

await test("AXS-021: decline validation, state, idempotency, revocation and notifications", async (t) => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  });

  const signing = new SigningService();
  const fixture = await seedFixture("success", 2);

  await prisma.webhookEndpoint.create({
    data: {
      organizationId: fixture.org.id,
      url: "http://127.0.0.1:59999/webhook",
      secret: "whsec-test",
      events: ["contract.declined"],
    },
  });

  const missing = await fetch(`${baseUrl}/api/v1/signing/session/${fixture.sessions[0].token}/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(missing.status, 400);

  for (const reason of ["", "   ", "x".repeat(DECLINE_REASON_MAX_LENGTH + 1)]) {
    const response = await fetch(`${baseUrl}/api/v1/signing/session/${fixture.sessions[0].token}/decline`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    assert.equal(response.status, 400);
  }

  const invalid = await fetch(`${baseUrl}/api/v1/signing/session/not-a-real-token/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "Not interested" }),
  });
  assert.equal(invalid.status, 404);

  const expiredFixture = await seedFixture("expired");
  await prisma.signingSession.updateMany({
    where: { participantId: expiredFixture.participants[0].id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const expired = await fetch(`${baseUrl}/api/v1/signing/session/${expiredFixture.sessions[0].token}/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "Expired" }),
  });
  assert.equal(expired.status, 401);

  const successReason = "I <do not> want to \"continue\"\nthanks";
  const decline = await fetch(`${baseUrl}/api/v1/signing/session/${fixture.sessions[0].token}/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: successReason }),
  });
  assert.equal(decline.status, 200);

  const participant = await prisma.participant.findUniqueOrThrow({
    where: { id: fixture.participants[0].id },
  });
  const contract = await prisma.contract.findUniqueOrThrow({
    where: { id: fixture.contract.id },
  });
  assert.equal(participant.status, "DECLINED");
  assert.equal(participant.declinedReason, successReason.trim());
  assert.ok(participant.declinedAt);
  assert.equal(contract.status, "DECLINED");

  const audit = await prisma.auditEvent.findFirst({
    where: { contractId: fixture.contract.id, type: "contract.declined" },
  });
  assert.ok(audit);
  assert.deepEqual((audit.data as any).actor, {
    type: "participant",
    id: participant.id,
    name: participant.name,
    email: participant.email,
  });

  const revoked = await prisma.signingSession.findMany({
    where: { participantId: { in: fixture.participants.map((item) => item.id) } },
  });
  for (const session of revoked) {
    assert.ok(session.expiresAt.getTime() <= Date.now());
  }

  const steps = await prisma.signingStep.findMany({
    where: { contractId: fixture.contract.id },
  });
  assert.ok(steps.every((step) => step.status === "DECLINED"));

  const originalDeclinedAt = participant.declinedAt;
  const originalReason = participant.declinedReason;
  const second = await signing.decline(fixture.sessions[0].token, "A different reason");
  assert.equal(second.declinedAt?.toISOString(), originalDeclinedAt?.toISOString());
  assert.equal(second.declinedReason, originalReason);

  const auditCount = await prisma.auditEvent.count({
    where: { contractId: fixture.contract.id, type: "contract.declined" },
  });
  assert.equal(auditCount, 1);

  await assert.rejects(
    signing.sign(fixture.sessions[1].token, { type: "TYPED", fieldX: 10, fieldY: 10 }),
    (error: any) => error?.statusCode === 409
  );
});

await test("AXS-021: signed participant cannot decline and concurrent declines are idempotent", async () => {
  const fixture = await seedFixture("signed");
  await prisma.participant.update({
    where: { id: fixture.participants[0].id },
    data: { status: "SIGNED", signedAt: new Date() },
  });

  const signing = new SigningService();
  await assert.rejects(
    signing.decline(fixture.sessions[0].token, "Too late"),
    (error: any) => error?.statusCode === 409
  );

  const concurrentFixture = await seedFixture("concurrent");
  const concurrent = new SigningService();
  const results = await Promise.all([
    concurrent.decline(concurrentFixture.sessions[0].token, "First"),
    concurrent.decline(concurrentFixture.sessions[0].token, "Second"),
  ]);
  assert.equal(results.filter((item) => !item.idempotent).length, 1);
  assert.equal(results.filter((item) => item.idempotent).length, 1);
  assert.equal(results[0].declinedReason, results[1].declinedReason);
});

await test(
  "AXS-021: decline and last-sign concurrency leaves one terminal state",
  { timeout: 120000 },
  async () => {
    const signing = new SigningService();

    for (let attempt = 0; attempt < 50; attempt++) {
      const fixture = await seedFixture(`decline-vs-sign-${attempt}`);
      const session = fixture.sessions[0];
      await signing.recordConsent(session.token, "127.0.0.1", "test-agent");
      const authenticated = await prisma.signingSession.updateMany({
        where: { participantId: session.participantId },
        data: { authenticatedAt: new Date() },
      });
      assert.equal(authenticated.count, 1);

      const outcomes = await Promise.allSettled([
        signing.decline(session.token, "I decline"),
        signing.sign(session.token, {
          type: "TYPED",
          fieldX: 10,
          fieldY: 10,
        }),
      ]);
      assert.equal(
        outcomes.filter((item) => item.status === "fulfilled").length,
        1,
        `attempt ${attempt + 1}: expected exactly one winner`
      );
      const rejected = outcomes.find((item) => item.status === "rejected");
      assert.equal(
        (rejected as PromiseRejectedResult).reason?.statusCode,
        409,
        `attempt ${attempt + 1}: expected a conflict for the losing operation`
      );

      const contract = await prisma.contract.findUniqueOrThrow({
        where: { id: fixture.contract.id },
      });
      assert.ok(
        contract.status === "DECLINED" || contract.status === "COMPLETED",
        `attempt ${attempt + 1}: unexpected terminal status ${contract.status}`
      );
      if (contract.status === "COMPLETED") {
        assert.equal(
          await prisma.auditEvent.count({
            where: {
              contractId: fixture.contract.id,
              type: "contract.declined",
            },
          }),
          0,
          `attempt ${attempt + 1}: completed contract has decline audit`
        );
      }
    }
  }
);

await test("AXS-021: decline email sanitizes user text", () => {
  const email = contractDeclinedEmail({
    recipientName: "Owner",
    contractTitle: "Plan\r\nA",
    signerName: "<Signer>",
    reason: "<script>alert('x')</script> & \"text\"",
  });
  assert.ok(!/[\r\n]/.test(email.subject));
  assert.ok(email.html.includes("&lt;Signer&gt;"));
  assert.ok(email.html.includes("&lt;script&gt;"));
  assert.ok(!email.html.includes("<script>"));
});

test.after(async () => {
  await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
  for (const storageKey of createdStorageKeys) {
    await storage.delete(storageKey).catch(() => undefined);
  }
  await emailQueue.obliterate({ force: true });
  await webhookQueue.obliterate({ force: true });
  await emailQueue.close().catch(() => undefined);
  await webhookQueue.close().catch(() => undefined);
  await getRedisConnection().quit().catch(() => undefined);
  await prisma.$disconnect();
});
