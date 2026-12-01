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

  await t.test(
    "AXS-022: rolls back a real resend audit insert when commit fails",
    async (testContext) => {
      const { org, user, accessToken } = await seedOrgAndUser("audit-rollback");
      const { contract, participants } = await seedContractWithParticipants(
        org.id,
        user.id,
        "audit-rollback",
        [{ type: "SIGNER", signingOrder: 1 }]
      );
      const target = participants[0];
      testContext.after(() => resendInvitationLimiter.resetKey(target.id));

      const suffix = generateToken(8);
      const auditSequence = `axs022_audit_xid_${suffix}`;
      const sessionSequence = `axs022_session_xid_${suffix}`;
      const auditCaptureFunction = `axs022_capture_audit_xid_${suffix}`;
      const sessionCaptureFunction = `axs022_capture_session_xid_${suffix}`;
      const failCommitFunction = `axs022_fail_resend_commit_${suffix}`;
      const auditCaptureTrigger = `axs022_capture_audit_${suffix}`;
      const sessionCaptureTrigger = `axs022_capture_session_${suffix}`;
      const failCommitTrigger = `axs022_fail_resend_${suffix}`;

      const jobsBefore = await emailQueue.getJobs(
        ["waiting", "active", "completed", "delayed", "paused", "failed"],
        0,
        1000,
        true
      );
      const beforeJobIds = new Set(jobsBefore.map((job) => job.id));
      const oldSession = await prisma.signingSession.findFirstOrThrow({
        where: { participantId: target.id },
      });

      try {
        await prisma.$executeRawUnsafe(`CREATE SEQUENCE "${auditSequence}"`);
        await prisma.$executeRawUnsafe(`CREATE SEQUENCE "${sessionSequence}"`);
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION "${auditCaptureFunction}"() RETURNS trigger AS $$
          BEGIN
            IF NEW."organizationId" = TG_ARGV[0]
              AND NEW.type = 'participant.invitation_resent' THEN
              PERFORM setval(TG_ARGV[1]::regclass, txid_current());
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql
        `);
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION "${sessionCaptureFunction}"() RETURNS trigger AS $$
          BEGIN
            IF NEW."participantId" = TG_ARGV[0]
              AND NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
              PERFORM setval(TG_ARGV[1]::regclass, txid_current());
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql
        `);
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION "${failCommitFunction}"() RETURNS trigger AS $$
          BEGIN
            IF NEW."organizationId" = TG_ARGV[0]
              AND NEW.type = 'participant.invitation_resent' THEN
              RAISE EXCEPTION 'AXS-022 forced failure after resend audit insert';
            END IF;
            RETURN NULL;
          END;
          $$ LANGUAGE plpgsql
        `);
        await prisma.$executeRawUnsafe(`
          CREATE TRIGGER "${auditCaptureTrigger}"
          BEFORE INSERT ON "audit_events"
          FOR EACH ROW EXECUTE FUNCTION "${auditCaptureFunction}"(
            '${org.id}', '${auditSequence}'
          )
        `);
        await prisma.$executeRawUnsafe(`
          CREATE TRIGGER "${sessionCaptureTrigger}"
          BEFORE UPDATE OF "expiresAt" ON "signing_sessions"
          FOR EACH ROW EXECUTE FUNCTION "${sessionCaptureFunction}"(
            '${target.id}', '${sessionSequence}'
          )
        `);
        await prisma.$executeRawUnsafe(`
          CREATE CONSTRAINT TRIGGER "${failCommitTrigger}"
          AFTER INSERT ON "audit_events"
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION "${failCommitFunction}"('${org.id}')
        `);

        const response = await fetch(
          `${baseUrl}/api/v1/contracts/${contract.id}/participants/${target.id}/resend`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "X-Forwarded-For": "198.51.100.16",
            },
          }
        );
        assert.equal(response.status, 500);

        const [auditTransaction] = await prisma.$queryRawUnsafe<
          Array<{ last_value: bigint; is_called: boolean }>
        >(`SELECT last_value, is_called FROM "${auditSequence}"`);
        const [sessionTransaction] = await prisma.$queryRawUnsafe<
          Array<{ last_value: bigint; is_called: boolean }>
        >(`SELECT last_value, is_called FROM "${sessionSequence}"`);
        assert.equal(auditTransaction.is_called, true);
        assert.equal(sessionTransaction.is_called, true);
        assert.equal(
          auditTransaction.last_value,
          sessionTransaction.last_value,
          "The real audit writer must use the transaction that revoked the old session"
        );

        assert.equal(
          await prisma.auditEvent.count({
            where: {
              contractId: contract.id,
              type: "participant.invitation_resent",
            },
          }),
          0
        );
        const sessionsAfter = await prisma.signingSession.findMany({
          where: { participantId: target.id },
        });
        assert.equal(sessionsAfter.length, 1);
        assert.equal(sessionsAfter[0].id, oldSession.id);
        assert.ok(sessionsAfter[0].expiresAt > new Date());

        const oldSessionResponse = await fetch(
          `${baseUrl}/api/v1/signing/session/${target.token}`,
          { headers: { "X-Forwarded-For": "198.51.100.16" } }
        );
        assert.equal(oldSessionResponse.status, 200);

        const jobsAfter = await emailQueue.getJobs(
          ["waiting", "active", "completed", "delayed", "paused", "failed"],
          0,
          1000,
          true
        );
        assert.equal(
          jobsAfter.some(
            (job) =>
              !beforeJobIds.has(job.id) && job.data?.to === target.email
          ),
          false
        );
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS "${failCommitTrigger}" ON "audit_events"`
        );
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS "${auditCaptureTrigger}" ON "audit_events"`
        );
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS "${sessionCaptureTrigger}" ON "signing_sessions"`
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS "${failCommitFunction}"()`
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS "${auditCaptureFunction}"()`
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS "${sessionCaptureFunction}"()`
        );
        await prisma.$executeRawUnsafe(
          `DROP SEQUENCE IF EXISTS "${auditSequence}"`
        );
        await prisma.$executeRawUnsafe(
          `DROP SEQUENCE IF EXISTS "${sessionSequence}"`
        );
      }
    }
  );

  await t.test(
    "AXS-022: rejects malformed and missing participant IDs without writes",
    async (testContext) => {
      const { org, user, accessToken } = await seedOrgAndUser("participant-ids");
      const { contract, participants } = await seedContractWithParticipants(
        org.id,
        user.id,
        "participant-ids",
        [{ type: "SIGNER", signingOrder: 1 }]
      );
      const target = participants[0];
      testContext.after(() => resendInvitationLimiter.resetKey(target.id));

      const sessionsBefore = await prisma.signingSession.findMany({
        where: { participantId: target.id },
        orderBy: { id: "asc" },
      });
      const auditCountBefore = await prisma.auditEvent.count({
        where: { contractId: contract.id },
      });
      const jobsBefore = await emailQueue.getJobs(
        ["waiting", "active", "completed", "delayed", "paused", "failed"],
        0,
        1000,
        true
      );
      const beforeJobIds = new Set(jobsBefore.map((job) => job.id));

      const malformedResponse = await fetch(
        `${baseUrl}/api/v1/contracts/${contract.id}/participants/not-a-cuid/resend`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "X-Forwarded-For": "198.51.100.17",
          },
        }
      );
      assert.equal(malformedResponse.status, 400);

      const missingParticipantId = `${target.id.slice(0, -1)}${
        target.id.endsWith("0") ? "1" : "0"
      }`;
      assert.equal(
        await prisma.participant.findUnique({
          where: { id: missingParticipantId },
        }),
        null
      );
      const missingResponse = await fetch(
        `${baseUrl}/api/v1/contracts/${contract.id}/participants/${missingParticipantId}/resend`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "X-Forwarded-For": "198.51.100.17",
          },
        }
      );
      assert.equal(missingResponse.status, 404);

      assert.deepEqual(
        await prisma.signingSession.findMany({
          where: { participantId: target.id },
          orderBy: { id: "asc" },
        }),
        sessionsBefore
      );
      assert.equal(
        await prisma.auditEvent.count({ where: { contractId: contract.id } }),
        auditCountBefore
      );
      const jobsAfter = await emailQueue.getJobs(
        ["waiting", "active", "completed", "delayed", "paused", "failed"],
        0,
        1000,
        true
      );
      assert.equal(
        jobsAfter.some(
          (job) => !beforeJobIds.has(job.id) && job.data?.to === target.email
        ),
        false
      );
    }
  );

  await t.test(
    "AXS-022: resend queues only after session and audit commit",
    async (testContext) => {
      const { org, user } = await seedOrgAndUser("commit-boundary");
      const { contract, participants } = await seedContractWithParticipants(
        org.id,
        user.id,
        "commit-boundary",
        [{ type: "SIGNER", signingOrder: 1 }]
      );
      const target = participants[0];
      testContext.after(() => resendInvitationLimiter.resetKey(target.id));
      const oldSession = await prisma.signingSession.findFirstOrThrow({
        where: { participantId: target.id },
      });

      const originalAdd = emailQueue.add.bind(emailQueue);
      const queuedTo: string[] = [];
      const queueAdd = testContext.mock.method(
        emailQueue,
        "add",
        async (name, data, options) => {
          const activeSessions = await prisma.signingSession.findMany({
            where: {
              participantId: target.id,
              completedAt: null,
              expiresAt: { gt: new Date() },
            },
          });
          const oldSessionAfter = await prisma.signingSession.findUniqueOrThrow({
            where: { id: oldSession.id },
          });
          const auditEvents = await prisma.auditEvent.findMany({
            where: {
              contractId: contract.id,
              type: "participant.invitation_resent",
            },
          });

          assert.equal(activeSessions.length, 1);
          assert.notEqual(activeSessions[0].id, oldSession.id);
          assert.ok(oldSessionAfter.expiresAt <= new Date());
          assert.equal(auditEvents.length, 1);
          queuedTo.push(data.to);
          return originalAdd(name, data, options);
        }
      );

      try {
        const result = await new ContractService().resendInvitation(
          org.id,
          contract.id,
          target.id,
          user.id
        );
        assert.equal(result.participantId, target.id);
        assert.deepEqual(queuedTo, [target.email]);
      } finally {
        queueAdd.mock.restore();
      }
    }
  );
});
