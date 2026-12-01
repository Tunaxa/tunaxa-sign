/**
 * AXS-022 — Resend invitation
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
  generateToken,
  hashToken,
  RESEND_RATE_LIMIT_MAX,
  SIGNING_SESSION_EXPIRY_HOURS,
} = await import("@axa-sign/shared");
const { emailQueue, getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");
const { AuditService } = await import("../src/modules/audit/audit.service.js");
const { ContractService } = await import("../src/modules/contracts/contract.service.js");
const { resendInvitationLimiter } = await import("../src/middleware/rate-limit.js");

const createdOrgIds: string[] = [];

function extractTokenFromEmailHtml(html: string): string {
  const match = html.match(/\/session\/([A-Za-z0-9_-]+)/);
  assert.ok(match, "Expected signing URL with token in email HTML");
  return match[1];
}

async function seedOrgAndUser(label: string) {
  const suffix = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const org = await prisma.organization.create({
    data: {
      name: `AXS022 ${label}`,
      slug: `axs022-${suffix}`,
    },
  });
  createdOrgIds.push(org.id);

  const user = await prisma.user.create({
    data: {
      email: `axs022-${suffix}@test.invalid`,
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

async function seedContractWithParticipants(
  orgId: string,
  userId: string,
  label: string,
  participantsSpec: Array<{
    type?: "SIGNER" | "APPROVER" | "VIEWER";
    status?: "PENDING" | "SENT" | "IN_PROGRESS" | "SIGNED" | "DECLINED" | "EXPIRED";
    signingOrder?: number;
    withSession?: boolean;
    consentAccepted?: boolean;
  }>,
  contractStatus: "DRAFT" | "SENT" | "VIEWED" | "IN_PROGRESS" | "COMPLETED" | "DECLINED" | "EXPIRED" | "CANCELLED" = "SENT"
) {
  const contract = await prisma.contract.create({
    data: {
      title: `Resend Contract ${label}`,
      organizationId: orgId,
      createdBy: userId,
      source: "MANUAL",
      status: contractStatus,
      sentAt: contractStatus === "DRAFT" ? null : new Date(),
    },
  });

  const participants: Array<{
    id: string;
    name: string;
    email: string;
    token?: string;
  }> = [];

  for (let i = 0; i < participantsSpec.length; i++) {
    const spec = participantsSpec[i];
    const p = await prisma.participant.create({
      data: {
        contractId: contract.id,
        name: `Participant ${i + 1}`,
        email: `p${i + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.invalid`,
        type: spec.type ?? "SIGNER",
        signingOrder: spec.signingOrder ?? 1,
        status: spec.status ?? "PENDING",
      },
    });

    let token: string | undefined;
    if (spec.withSession !== false) {
      token = generateToken(32);
      await prisma.signingSession.create({
        data: {
          participantId: p.id,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
          consentAcceptedAt: spec.consentAccepted ? new Date() : null,
        },
      });
    }

    participants.push({ id: p.id, name: p.name, email: p.email, token });
  }

  return { contract, participants };
}

await test("AXS-022: resend invitation lifecycle, security, concurrency, and rate limiting", async (t) => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );

    if (createdOrgIds.length > 0) {
      await prisma.contract.updateMany({
        where: { organizationId: { in: createdOrgIds } },
        data: { currentVersionId: null },
      });
      await prisma.organization.deleteMany({
        where: { id: { in: createdOrgIds } },
      });
    }

    await emailQueue.close().catch(() => undefined);
    await getRedisConnection().quit().catch(() => undefined);
    await prisma.$disconnect();
  });

  // 1. Happy path: revokes old session, creates new 72h session without consent,
  //    queues email after commit, does not leak token in response or audit data.
  {
    const { org, user, accessToken } = await seedOrgAndUser("happy");
    const { contract, participants } = await seedContractWithParticipants(
      org.id,
      user.id,
      "happy",
      [{ type: "SIGNER", signingOrder: 1, consentAccepted: true }]
    );
    const target = participants[0];
    t.after(() => resendInvitationLimiter.resetKey(target.id));

    const jobsBefore = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 200);
    const beforeIds = new Set(jobsBefore.map((j) => j.id));

    const beforeCall = Date.now();
    const res = await fetch(
      `${baseUrl}/api/v1/contracts/${contract.id}/participants/${target.id}/resend`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-Forwarded-For": "198.51.100.10",
        },
      }
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["expiresAt", "participantId"]);
    assert.equal(body.participantId, target.id);

    const expectedExpiryMs = SIGNING_SESSION_EXPIRY_HOURS * 60 * 60 * 1000;
    const expiryDelta = new Date(body.expiresAt as string).getTime() - beforeCall;
    assert.ok(
      expiryDelta >= expectedExpiryMs - 10_000 && expiryDelta <= expectedExpiryMs + 10_000,
      `Expected ~72h expiry, got delta ${expiryDelta}ms`
    );

    // Old token is rejected (401 expired)
    const oldSessionRes = await fetch(
      `${baseUrl}/api/v1/signing/session/${target.token}`,
      { headers: { "X-Forwarded-For": "198.51.100.10" } }
    );
    assert.equal(oldSessionRes.status, 401);

    // Email queued after commit with new token
    const jobsAfter = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 200);
    const newJobs = jobsAfter.filter(
      (j) => !beforeIds.has(j.id) && j.data?.to === target.email
    );
    assert.equal(newJobs.length, 1);
    const newToken = extractTokenFromEmailHtml(newJobs[0].data.html);
    assert.notEqual(newToken, target.token);

    // Response does not contain raw token
    assert.equal(JSON.stringify(body).includes(newToken), false);

    // New token works and requires consent again
    const newSessionRes = await fetch(
      `${baseUrl}/api/v1/signing/session/${newToken}`,
      { headers: { "X-Forwarded-For": "198.51.100.10" } }
    );
    assert.equal(newSessionRes.status, 200);
    const newSessionBody = (await newSessionRes.json()) as any;
    assert.deepEqual(newSessionBody.consent, { given: false, consentAcceptedAt: null });

    // Audit event recorded with userId column and only { participantId } in data
    const auditEvents = await prisma.auditEvent.findMany({
      where: { contractId: contract.id, type: "participant.invitation_resent" },
    });
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0].userId, user.id);
    assert.deepEqual(auditEvents[0].data, { participantId: target.id });
    const serializedAudit = JSON.stringify(auditEvents[0]);
    assert.equal(serializedAudit.includes(newToken), false);
    assert.equal(serializedAudit.includes(hashToken(newToken)), false);
  }

  // 2. Transaction failure rolls back session changes and queues no email
  {
    const { org, user, accessToken } = await seedOrgAndUser("tx-fail");
    const { contract, participants } = await seedContractWithParticipants(
      org.id,
      user.id,
      "tx-fail",
      [{ type: "SIGNER", signingOrder: 1 }]
    );
    const target = participants[0];
    t.after(() => resendInvitationLimiter.resetKey(target.id));

    const jobsBefore = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 200);
    const beforeIds = new Set(jobsBefore.map((j) => j.id));

    const mockAudit = t.mock.method(
      AuditService.prototype,
      "recordEvent",
      async () => {
        throw new Error("Simulated audit failure inside tx");
      }
    );

    const res = await fetch(
      `${baseUrl}/api/v1/contracts/${contract.id}/participants/${target.id}/resend`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-Forwarded-For": "198.51.100.11",
        },
      }
    );
    mockAudit.mock.restore();
    assert.equal(res.status, 500);

    // No email queued
    const jobsAfter = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 200);
    const newJobs = jobsAfter.filter(
      (j) => !beforeIds.has(j.id) && j.data?.to === target.email
    );
    assert.equal(newJobs.length, 0);

    // Old session still valid
    const oldSessionRes = await fetch(
      `${baseUrl}/api/v1/signing/session/${target.token}`,
      { headers: { "X-Forwarded-For": "198.51.100.11" } }
    );
    assert.equal(oldSessionRes.status, 200);
  }

  // 3. Turn enforcement, participant status/type guards, contract status guards, and 404 org/contract scoping
  {
    const { org: orgA, user: userA, accessToken: tokenA } = await seedOrgAndUser("guards-a");
    const { org: orgB, user: userB } = await seedOrgAndUser("guards-b");

    // Sequential contract: order 1 pending, order 2 out-of-turn, viewer
    const { contract: seqContract, participants: seqP } = await seedContractWithParticipants(
      orgA.id,
      userA.id,
      "seq",
      [
        { type: "SIGNER", signingOrder: 1, status: "PENDING" },
        { type: "SIGNER", signingOrder: 2, status: "PENDING", withSession: false },
        { type: "VIEWER", signingOrder: 1, status: "PENDING", withSession: false },
      ],
      "IN_PROGRESS"
    );

    // Out-of-turn participant -> 409 and no session created
    const outOfTurnRes = await fetch(
      `${baseUrl}/api/v1/contracts/${seqContract.id}/participants/${seqP[1].id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
      }
    );
    assert.equal(outOfTurnRes.status, 409);
    const outOfTurnSessions = await prisma.signingSession.count({
      where: { participantId: seqP[1].id },
    });
    assert.equal(outOfTurnSessions, 0);

    // VIEWER participant -> 409
    const viewerRes = await fetch(
      `${baseUrl}/api/v1/contracts/${seqContract.id}/participants/${seqP[2].id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
      }
    );
    assert.equal(viewerRes.status, 409);

    // Signed and declined participants -> 409
    const { contract: statusContract, participants: statusP } = await seedContractWithParticipants(
      orgA.id,
      userA.id,
      "p-status",
      [
        { type: "SIGNER", signingOrder: 1, status: "SIGNED" },
        { type: "SIGNER", signingOrder: 1, status: "DECLINED" },
      ],
      "SENT"
    );
    for (const p of statusP) {
      const r = await fetch(
        `${baseUrl}/api/v1/contracts/${statusContract.id}/participants/${p.id}/resend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
        }
      );
      assert.equal(r.status, 409);
    }

    // Disallowed contract statuses -> 409
    for (const badStatus of ["DRAFT", "COMPLETED", "CANCELLED", "DECLINED", "EXPIRED"] as const) {
      const { contract: cBad, participants: pBad } = await seedContractWithParticipants(
        orgA.id,
        userA.id,
        `c-${badStatus}`,
        [{ type: "SIGNER", signingOrder: 1 }],
        badStatus
      );
      const r = await fetch(
        `${baseUrl}/api/v1/contracts/${cBad.id}/participants/${pBad[0].id}/resend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
        }
      );
      assert.equal(r.status, 409, `Expected 409 for contract status ${badStatus}`);
    }

    // Cross-org contract -> 404
    const { contract: orgBContract, participants: orgBP } = await seedContractWithParticipants(
      orgB.id,
      userB.id,
      "cross-org",
      [{ type: "SIGNER", signingOrder: 1 }],
      "SENT"
    );
    const crossOrgRes = await fetch(
      `${baseUrl}/api/v1/contracts/${orgBContract.id}/participants/${orgBP[0].id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
      }
    );
    assert.equal(crossOrgRes.status, 404);

    // Participant belonging to another contract in the SAME org -> 404
    const wrongContractRes = await fetch(
      `${baseUrl}/api/v1/contracts/${seqContract.id}/participants/${statusP[0].id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
      }
    );
    assert.equal(wrongContractRes.status, 404);

    // Malformed IDs -> 400
    const badIdRes = await fetch(
      `${baseUrl}/api/v1/contracts/not-a-cuid/participants/${seqP[0].id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.12" },
      }
    );
    assert.equal(badIdRes.status, 400);
  }

  // 4. Simultaneous resends leave exactly one active session
  {
    const { org, user, accessToken } = await seedOrgAndUser("concurrent");
    const { contract, participants } = await seedContractWithParticipants(
      org.id,
      user.id,
      "concurrent",
      [{ type: "SIGNER", signingOrder: 1 }],
      "SENT"
    );
    const target = participants[0];
    t.after(() => resendInvitationLimiter.resetKey(target.id));

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/contracts/${contract.id}/participants/${target.id}/resend`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": "198.51.100.13" },
      }),
      fetch(`${baseUrl}/api/v1/contracts/${contract.id}/participants/${target.id}/resend`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": "198.51.100.13" },
      }),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    const activeSessions = await prisma.signingSession.findMany({
      where: {
        participantId: target.id,
        completedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
    assert.equal(activeSessions.length, 1);
  }

  // 5. Rate limit: 409, cross-org 404, and post-commit email failure do NOT count;
  //    exceeding RESEND_RATE_LIMIT_MAX returns 429 with Retry-After and RATE_LIMIT_EXCEEDED.
  {
    const { org: orgA, user: userA, accessToken: tokenA } = await seedOrgAndUser("limit-a");
    const { org: orgB, user: userB } = await seedOrgAndUser("limit-b");

    const { contract: cA, participants: pA } = await seedContractWithParticipants(
      orgA.id,
      userA.id,
      "limit-a",
      [
        { type: "SIGNER", signingOrder: 1, status: "PENDING" },
        { type: "SIGNER", signingOrder: 2, status: "PENDING", withSession: false },
      ],
      "SENT"
    );
    const { contract: cB, participants: pB } = await seedContractWithParticipants(
      orgB.id,
      userB.id,
      "limit-b",
      [{ type: "SIGNER", signingOrder: 1 }],
      "SENT"
    );

    const target = pA[0];
    const outOfTurn = pA[1];
    t.after(() => {
      resendInvitationLimiter.resetKey(target.id);
      resendInvitationLimiter.resetKey(outOfTurn.id);
      resendInvitationLimiter.resetKey(pB[0].id);
    });

    // 409 must not count toward outOfTurn's quota
    for (let i = 0; i < RESEND_RATE_LIMIT_MAX + 2; i++) {
      const r409 = await fetch(
        `${baseUrl}/api/v1/contracts/${cA.id}/participants/${outOfTurn.id}/resend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.14" },
        }
      );
      assert.equal(r409.status, 409);
    }

    // Cross-org 404 must not count
    for (let i = 0; i < RESEND_RATE_LIMIT_MAX + 2; i++) {
      const r404 = await fetch(
        `${baseUrl}/api/v1/contracts/${cB.id}/participants/${pB[0].id}/resend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.14" },
        }
      );
      assert.equal(r404.status, 404);
    }

    // Post-commit queue failure returns 500 and must not count toward target's quota
    const mockAdd = t.mock.method(emailQueue, "add", async () => {
      throw new Error("Simulated Redis outage");
    });
    const failedQueueRes = await fetch(
      `${baseUrl}/api/v1/contracts/${cA.id}/participants/${target.id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.15" },
      }
    );
    mockAdd.mock.restore();
    assert.equal(failedQueueRes.status, 500);

    // Still has full RESEND_RATE_LIMIT_MAX successful resends available
    for (let i = 0; i < RESEND_RATE_LIMIT_MAX; i++) {
      const ok = await fetch(
        `${baseUrl}/api/v1/contracts/${cA.id}/participants/${target.id}/resend`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.15" },
        }
      );
      assert.equal(ok.status, 200, `Expected 200 on attempt ${i + 1}`);
    }

    // Next resend hits 429 with Retry-After
    const blocked = await fetch(
      `${baseUrl}/api/v1/contracts/${cA.id}/participants/${target.id}/resend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "X-Forwarded-For": "198.51.100.15" },
      }
    );
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("retry-after"));
    const blockedBody = (await blocked.json()) as { code: string };
    assert.equal(blockedBody.code, "RATE_LIMIT_EXCEEDED");
  }
});
