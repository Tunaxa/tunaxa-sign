import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);
process.env.NODE_ENV = "test";

const { default: prisma } = await import("@axa-sign/database");
const { signAccessToken } = await import("@axa-sign/auth");
const { hashToken } = await import("@axa-sign/shared");
const { verifyAuditChain } = await import("@axa-sign/domain");
const { emailQueue, getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");
const { ContractService } = await import("../src/modules/contracts/contract.service.js");
const { CertificateService } = await import("../src/modules/certificates/certificate.service.js");
const { registerEventHandlers } = await import("../src/events/register.js");

registerEventHandlers(new CertificateService());

const contracts = new ContractService();
const organizationIds: string[] = [];
const jobIds: string[] = [];

async function fixture(label: string, signerCount: number) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const organization = await prisma.organization.create({
    data: { name: `TUN2-86 ${label} ${suffix}`, slug: `tun2-86-${label}-${suffix}` },
  });
  organizationIds.push(organization.id);
  const user = await prisma.user.create({
    data: {
      email: `owner-${suffix}@example.test`,
      passwordHash: "not-used",
      firstName: "Viewed",
      lastName: "Tester",
      organizationId: organization.id,
      role: "OWNER",
    },
  });
  const contract = await prisma.contract.create({
    data: {
      title: `TUN2-86 ${label} ${suffix}`,
      organizationId: organization.id,
      createdBy: user.id,
    },
  });
  const document = await prisma.document.create({
    data: {
      name: `tun2-86-${suffix}.pdf`,
      mimeType: "application/pdf",
      size: 128,
      sha256: "a".repeat(64),
      storageKey: `test/tun2-86/${suffix}.pdf`,
      organizationId: organization.id,
    },
  });
  const version = await prisma.contractVersion.create({
    data: {
      contractId: contract.id,
      version: 1,
      documentId: document.id,
      sha256: document.sha256,
      isCurrent: true,
      createdBy: user.id,
    },
  });
  await prisma.contract.update({
    where: { id: contract.id },
    data: { currentVersionId: version.id },
  });

  const participants = [];
  for (let index = 0; index < signerCount; index++) {
    participants.push(
      await prisma.participant.create({
        data: {
          contractId: contract.id,
          name: `Signer ${index + 1}`,
          email: `signer-${index + 1}-${suffix}@example.test`,
          type: "SIGNER",
          signingOrder: 0,
        },
      })
    );
  }

  await contracts.send(organization.id, contract.id, user.id);
  const jobs = await emailQueue.getJobs(
    ["waiting", "active", "completed", "delayed", "paused", "failed"],
    0,
    1000,
    true
  );
  jobIds.push(...jobs.filter((job) => String(job.data?.contractId) === contract.id).map((job) => job.id));

  const tokens = new Map<string, string>();
  for (const participant of participants) {
    const session = await prisma.signingSession.findFirst({
      where: {
        participantId: participant.id,
        completedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(session, "active session exists for participant");
    const jobsForParticipant = jobs.filter((job) => job.data?.to === participant.email);
    const token = jobsForParticipant
      .map((job) => String(job.data?.html ?? "").match(/\/session\/([a-f0-9]{64})/)?.[1])
      .find((candidate) => candidate && hashToken(candidate) === session.tokenHash);
    assert.ok(token, "invitation token exists for participant");
    tokens.set(participant.id, token);
  }

  const jwt = signAccessToken({
    sub: user.id,
    email: user.email,
    organizationId: organization.id,
    role: "OWNER",
  });

  return { organization, user, contract, participants, tokens, jwt };
}

async function chain(organizationId: string) {
  const events = await prisma.auditEvent.findMany({
    where: { organizationId },
    orderBy: { sequence: "asc" },
  });
  return { events, trail: verifyAuditChain(events as any) };
}

function viewedEvents(events: Array<{ type: string }>) {
  return events.filter((event) => event.type === "contract.viewed");
}

test("TUN2-86: contract.viewed is recorded under the contract organization", { timeout: 180000 }, async (t) => {
  const server = createServer(app);
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
    for (const jobId of jobIds) await emailQueue.remove(jobId).catch(() => undefined);
    await emailQueue.close().catch(() => undefined);
    await getRedisConnection().quit().catch(() => undefined);
    await prisma.$disconnect();
  });

  async function authenticate(token: string, body?: unknown) {
    const response = await fetch(`${baseUrl}/api/v1/signing/session/authenticate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? { token }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  await t.test("first open records one event; repeated opens do not duplicate it", async () => {
    const item = await fixture("single", 1);
    const participantId = item.participants[0].id;
    const token = item.tokens.get(participantId)!;

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await authenticate(token);
      assert.equal(response.status, 200);
      assert.ok(response.body.authenticatedAt);
    }

    const { events, trail } = await chain(item.organization.id);
    const viewed = viewedEvents(events as any);
    assert.equal(viewed.length, 1);
    assert.equal(viewed[0].organizationId, item.organization.id);
    assert.equal(viewed[0].contractId, item.contract.id);
    assert.equal((viewed[0].data as any).participantId, participantId);
    assert.equal(trail.isValid, true);
    const participant = await prisma.participant.findUniqueOrThrow({ where: { id: participantId } });
    assert.equal(participant.status, "VIEWED");
  });

  await t.test("two participants of one contract each get exactly one event", async () => {
    const item = await fixture("two", 2);
    for (const participant of item.participants) {
      const token = item.tokens.get(participant.id)!;
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal((await authenticate(token)).status, 200);
      }
    }

    const { events, trail } = await chain(item.organization.id);
    const viewed = viewedEvents(events as any);
    assert.equal(viewed.length, 2);
    assert.deepEqual(
      viewed.map((event: any) => event.data.participantId).sort(),
      item.participants.map((participant) => participant.id).sort()
    );
    assert.equal(trail.isValid, true);
  });

  await t.test("another organization's chain stays independent and valid", async () => {
    const itemA = await fixture("org-a", 1);
    const itemB = await fixture("org-b", 1);
    const beforeA = viewedEvents((await chain(itemA.organization.id)).events as any).length;

    const responseB = await authenticate(itemB.tokens.get(itemB.participants[0].id)!);
    assert.equal(responseB.status, 200);

    const afterA = await chain(itemA.organization.id);
    const afterB = await chain(itemB.organization.id);
    assert.equal(viewedEvents(afterA.events as any).length, beforeA);
    assert.equal(afterA.trail.isValid, true);
    assert.equal(viewedEvents(afterB.events as any).length, 1);
    assert.equal(viewedEvents(afterB.events as any)[0].organizationId, itemB.organization.id);
    assert.equal(afterB.trail.isValid, true);
  });

  await t.test("invalid, expired and malformed tokens record nothing", async () => {
    const item = await fixture("negative", 1);
    const before = viewedEvents((await chain(item.organization.id)).events as any).length;

    const invalid = await authenticate("not-a-token");
    assert.equal(invalid.status, 404);
    assert.equal(invalid.body.code, "NOT_FOUND");

    const malformed = await authenticate("", {});
    assert.equal(malformed.status, 400);

    await prisma.signingSession.updateMany({
      where: { participantId: item.participants[0].id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await authenticate(item.tokens.get(item.participants[0].id)!);
    assert.equal(expired.status, 401);

    const after = viewedEvents((await chain(item.organization.id)).events as any).length;
    assert.equal(after, before);
  });

  await t.test("protected audit reads still require authentication and organization scope", async () => {
    const itemA = await fixture("scope-a", 1);
    const itemB = await fixture("scope-b", 1);
    await authenticate(itemA.tokens.get(itemA.participants[0].id)!);

    const unauthenticated = await fetch(
      `${baseUrl}/api/v1/audit/contracts/${itemA.contract.id}`
    );
    assert.equal(unauthenticated.status, 401);

    const wrongOrganization = await fetch(
      `${baseUrl}/api/v1/audit/contracts/${itemA.contract.id}`,
      { headers: { authorization: `Bearer ${itemB.jwt}` } }
    );
    assert.equal(wrongOrganization.status, 200);
    assert.equal((await wrongOrganization.json()).events.length, 0);

    const ownOrganization = await fetch(
      `${baseUrl}/api/v1/audit/contracts/${itemA.contract.id}`,
      { headers: { authorization: `Bearer ${itemA.jwt}` } }
    );
    assert.equal(ownOrganization.status, 200);
    assert.equal(viewedEvents((await ownOrganization.json()).events).length, 1);
  });
});
