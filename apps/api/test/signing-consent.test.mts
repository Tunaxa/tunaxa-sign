/**
 * AXS-020 — Record legal consent (eIDAS / ESIGN / UETA)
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
const { createStorageClient } = await import("@axa-sign/storage");
const { generateCertificate } = await import("@axa-sign/pdf");
const { generateToken, hashToken, USER_AGENT_MAX_LENGTH } = await import("@axa-sign/shared");
const { emailQueue, getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");
const { AuditService } = await import("../src/modules/audit/audit.service.js");
const { DocumentService } = await import("../src/modules/documents/document.service.js");
const { SigningService } = await import("../src/modules/signing/signing.service.js");
const { DEFAULT_TEST_SIGNATURE_PLACEMENT } = await import(
  "./helpers/signing-placement.helper.mts"
);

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
    issuer: "AXS-020-test",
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

async function seedSigningFixture(label: string, signerCount = 1) {
  const org = await prisma.organization.create({
    data: {
      name: label,
      slug: `axs020-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    },
  });
  createdOrgIds.push(org.id);

  const user = await prisma.user.create({
    data: {
      email: `axs020-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
      firstName: "Owner",
      lastName: label,
      passwordHash: "x",
      organizationId: org.id,
      role: "ADMIN",
    },
  });

  const contract = await prisma.contract.create({
    data: {
      title: `Consent Contract ${label}`,
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
    },
  });

  const docService = new DocumentService();
  const doc = await docService.upload(
    org.id,
    user.id,
    makeMulterFile(`${label}.pdf`, await validPdfBuffer(label)),
    contract.id
  );
  createdStorageKeys.push(doc.storageKey);

  await prisma.contract.update({
    where: { id: contract.id },
    data: { status: "SENT", sentAt: new Date() },
  });

  const sessions: Array<{ participantId: string; token: string; name: string; email: string }> = [];
  for (let i = 0; i < signerCount; i++) {
    const participant = await prisma.participant.create({
      data: {
        contractId: contract.id,
        name: `Signer ${i + 1}`,
        email: `signer${i + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
        type: "SIGNER",
        signingOrder: 1,
        status: "PENDING",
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
    sessions.push({
      participantId: participant.id,
      token,
      name: participant.name,
      email: participant.email,
    });
  }

  return { org, user, contract, sessions };
}

await test("AXS-020: legal consent recording, idempotency, signing gate, and audit trail", async (t) => {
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

  const signingService = new SigningService();
  const auditService = new AuditService();

  // 1. Session-info before consent, then record consent (without authenticatedAt), then idempotency
  {
    const { contract, sessions } = await seedSigningFixture("basic");
    const s = sessions[0];

    const infoBefore = await fetch(`${baseUrl}/api/v1/signing/session/${s.token}`);
    assert.equal(infoBefore.status, 200);
    const infoBeforeBody = (await infoBefore.json()) as any;
    assert.deepEqual(infoBeforeBody.consent, { given: false, consentAcceptedAt: null });

    const consentRes = await fetch(`${baseUrl}/api/v1/signing/session/${s.token}/consent`, {
      method: "POST",
      headers: { "User-Agent": "AXA-Browser/1.0" },
    });
    assert.equal(consentRes.status, 200);
    const consentBody = (await consentRes.json()) as any;
    assert.ok(consentBody.consentAcceptedAt);
    assert.ok(consentBody.consentIp);
    assert.equal(consentBody.consentUserAgent, "AXA-Browser/1.0");

    // Second call keeps original values and succeeds
    const secondRes = await fetch(`${baseUrl}/api/v1/signing/session/${s.token}/consent`, {
      method: "POST",
      headers: { "User-Agent": "Different-Browser/2.0" },
    });
    assert.equal(secondRes.status, 200);
    const secondBody = (await secondRes.json()) as any;
    assert.equal(secondBody.consentAcceptedAt, consentBody.consentAcceptedAt);
    assert.equal(secondBody.consentIp, consentBody.consentIp);
    assert.equal(secondBody.consentUserAgent, "AXA-Browser/1.0");

    // Session-info after consent
    const infoAfter = await fetch(`${baseUrl}/api/v1/signing/session/${s.token}`);
    assert.equal(infoAfter.status, 200);
    const infoAfterBody = (await infoAfter.json()) as any;
    assert.equal(infoAfterBody.consent.given, true);
    assert.equal(infoAfterBody.consent.consentAcceptedAt, consentBody.consentAcceptedAt);

    // Audit event consent.accepted recorded with contractId and participant actor (no token/hash)
    const auditEvents = await prisma.auditEvent.findMany({
      where: { contractId: contract.id, type: "consent.accepted" },
    });
    assert.equal(auditEvents.length, 1);
    const eventData = auditEvents[0].data as any;
    assert.deepEqual(eventData.actor, {
      type: "participant",
      id: s.participantId,
      name: s.name,
      email: s.email,
    });
    assert.equal("token" in eventData, false);
    assert.equal("tokenHash" in eventData, false);
  }

  // 2. Two simultaneous consent calls leave one record and one audit event
  {
    const { contract, sessions } = await seedSigningFixture("race");
    const s = sessions[0];

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/signing/session/${s.token}/consent`, {
        method: "POST",
        headers: { "User-Agent": "Race-Agent-1" },
      }),
      fetch(`${baseUrl}/api/v1/signing/session/${s.token}/consent`, {
        method: "POST",
        headers: { "User-Agent": "Race-Agent-2" },
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const [b1, b2] = (await Promise.all([r1.json(), r2.json()])) as any[];
    assert.equal(b1.consentAcceptedAt, b2.consentAcceptedAt);
    assert.equal(b1.consentUserAgent, b2.consentUserAgent);

    const auditCount = await prisma.auditEvent.count({
      where: { contractId: contract.id, type: "consent.accepted" },
    });
    assert.equal(auditCount, 1);
  }

  // 3. Signing without consent returns 403 CONSENT_REQUIRED and writes nothing
  {
    const { contract, sessions } = await seedSigningFixture("no-consent");
    const s = sessions[0];
    await signingService.authenticate(s.token, "127.0.0.1", "test");

    const signRes = await fetch(`${baseUrl}/api/v1/signing/sign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: s.token,
        type: "DRAWN",
        imageData: SIGNATURE_DATA,
      }),
    });
    assert.equal(signRes.status, 403);
    const signBody = (await signRes.json()) as any;
    assert.equal(signBody.code, "CONSENT_REQUIRED");

    const [sigCount, versionCount, participant] = await Promise.all([
      prisma.signature.count({ where: { contractId: contract.id } }),
      prisma.contractVersion.count({ where: { contractId: contract.id } }),
      prisma.participant.findUniqueOrThrow({ where: { id: s.participantId } }),
    ]);
    assert.equal(sigCount, 0);
    assert.equal(versionCount, 1); // only initial version
    assert.equal(participant.status, "PENDING");
  }

  // 4. Signing after consent works, including two-signer chained scenario
  {
    const { contract, sessions } = await seedSigningFixture("chained", 2);
    for (const s of sessions) {
      await signingService.recordConsent(s.token, "127.0.0.1", "chained-agent");
      await signingService.authenticate(s.token, "127.0.0.1", "chained-agent");
      await signingService.sign(s.token, {
        type: "DRAWN",
        imageData: SIGNATURE_DATA,
        ...DEFAULT_TEST_SIGNATURE_PLACEMENT,
      });
    }
    const updated = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    assert.equal(updated.status, "COMPLETED");
  }

  // 5. Invalid and expired tokens are rejected on the consent route
  {
    const invalidRes = await fetch(`${baseUrl}/api/v1/signing/session/${generateToken(32)}/consent`, {
      method: "POST",
    });
    assert.equal(invalidRes.status, 404);

    const { sessions } = await seedSigningFixture("expired");
    await prisma.signingSession.updateMany({
      where: { tokenHash: hashToken(sessions[0].token) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expiredRes = await fetch(`${baseUrl}/api/v1/signing/session/${sessions[0].token}/consent`, {
      method: "POST",
    });
    assert.equal(expiredRes.status, 401);
  }

  // 6. Very long User-Agent is capped, not rejected
  {
    const { sessions } = await seedSigningFixture("long-ua");
    const longUa = "x".repeat(USER_AGENT_MAX_LENGTH + 200);
    const res = await fetch(`${baseUrl}/api/v1/signing/session/${sessions[0].token}/consent`, {
      method: "POST",
      headers: { "User-Agent": longUa },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.consentUserAgent.length, USER_AGENT_MAX_LENGTH);
  }

  // 7. Audit event written inside a transaction is rolled back with it
  {
    const { org, contract } = await seedSigningFixture("tx-rollback");
    await assert.rejects(
      () =>
        prisma.$transaction(async (tx) => {
          await auditService.recordEvent(
            {
              type: "consent.accepted",
              organizationId: org.id,
              contractId: contract.id,
            },
            tx
          );
          throw new Error("force rollback");
        }),
      /force rollback/
    );

    const count = await prisma.auditEvent.count({
      where: { contractId: contract.id, type: "consent.accepted" },
    });
    assert.equal(count, 0);
  }
});

test.after(async () => {
  try {
    if (createdOrgIds.length > 0) {
      await prisma.contract.updateMany({
        where: { organizationId: { in: createdOrgIds } },
        data: { currentVersionId: null },
      });
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
    }
    for (const key of createdStorageKeys) {
      await storage.delete(key).catch(() => undefined);
    }
  } catch {}
  await emailQueue.close().catch(() => undefined);
  const redis = getRedisConnection();
  await redis.quit().catch(() => redis.disconnect());
  await prisma.$disconnect();
});
