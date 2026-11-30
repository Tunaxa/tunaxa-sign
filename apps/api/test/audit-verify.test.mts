import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);
process.env.NODE_ENV = "test";

const { default: prisma } = await import("@axa-sign/database");
const {
  buildAuditEventData,
  canonicalJsonStringify,
  computeAuditEventHash,
  verifyAuditChain,
} = await import("@axa-sign/domain");
const { sha256 } = await import("@axa-sign/shared");
const { AuditService } = await import("../src/modules/audit/audit.service.js");

const audit = new AuditService();
const orgIds: string[] = [];

async function createOrg(label: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const org = await prisma.organization.create({
    data: { name: `${label} ${suffix}`, slug: `${label.toLowerCase()}-${suffix}` },
  });
  const user = await prisma.user.create({
    data: {
      email: `${label.toLowerCase()}-${suffix}@example.test`,
      passwordHash: "not-used",
      firstName: "Audit",
      lastName: "Tester",
      organizationId: org.id,
    },
  });
  orgIds.push(org.id);
  return { org, user };
}

function createContract(organizationId: string, userId: string, title: string) {
  return prisma.contract.create({
    data: { title, organizationId, createdBy: userId },
  });
}

function append(organizationId: string, index: number, extra: Record<string, unknown> = {}) {
  return audit.recordEvent({
    type: "audit.verify.event",
    organizationId,
    data: {
      zeta: true,
      alpha: { parent: "x", child: { beta: 2, alpha: 1 } },
      list: [{ delta: 4, charlie: 3 }, null, "text", 7],
      optional: null,
      nested: { deep: { z: "z", a: "a" } },
      index,
    },
    ...extra,
  });
}

async function readChain(organizationId: string) {
  return prisma.auditEvent.findMany({
    where: { organizationId },
    orderBy: { sequence: "asc" },
  });
}

function clone(events: Array<Record<string, any>>) {
  return events.map((event) => ({ ...event }));
}

test("TUN2-85: canonical JSON sorts keys, normalizes undefined and preserves arrays", () => {
  assert.equal(canonicalJsonStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJsonStringify({ a: undefined }), '{"a":null}');
  assert.equal(canonicalJsonStringify([undefined, 1]), "[null,1]");
  assert.equal(
    canonicalJsonStringify({ z: [{ d: 1, c: 2 }], a: null }),
    '{"a":null,"z":[{"c":2,"d":1}]}'
  );
  assert.equal(
    canonicalJsonStringify({ b: { y: 1, x: 2 }, a: 1 }),
    canonicalJsonStringify({ a: 1, b: { x: 2, y: 1 } })
  );
  assert.equal(
    canonicalJsonStringify(new Date("2026-01-02T03:04:05.000Z")),
    '"2026-01-02T03:04:05.000Z"'
  );

  const base = { type: "audit.test", organizationId: "org_1", data: { z: 1, a: 2 } };
  assert.equal(
    computeAuditEventHash(base, "previous"),
    computeAuditEventHash(
      {
        ...base,
        contractId: null,
        userId: null,
        ipAddress: null,
        userAgent: null,
      },
      "previous"
    )
  );
});

test(
  "TUN2-85: verifyAuditChain recomputes stored event hashes",
  { timeout: 180000 },
  async (t) => {
    try {
      await t.test("valid chains read from the database verify ten times", async () => {
        const { org, user } = await createOrg("audit-verify-valid");
        const contract = await createContract(org.id, user.id, "Audit verify valid");
        for (let index = 0; index < 6; index++) {
          await append(org.id, index, {
            contractId: index % 2 === 0 ? undefined : contract.id,
            userId: index % 3 === 0 ? undefined : user.id,
            ipAddress: index % 2 === 0 ? undefined : `10.0.0.${index}`,
            userAgent: index % 3 === 0 ? undefined : `agent/${index}`,
          });
        }

        const events = await readChain(org.id);
        assert.equal(events.length, 6);
        for (let run = 0; run < 10; run++) {
          const trail = verifyAuditChain(events as any[]);
          assert.equal(trail.isValid, true, `run ${run}: chain should be valid`);
          assert.equal(trail.brokenAt, undefined);
          assert.equal(trail.events, events);
        }
      });

      await t.test("tampered fields report the exact broken index", async () => {
        const { org, user } = await createOrg("audit-verify-tamper");
        const contract = await createContract(org.id, user.id, "Audit verify tamper");
        for (let index = 0; index < 5; index++) {
          await append(org.id, index, {
            contractId: contract.id,
            userId: user.id,
            ipAddress: `10.0.0.${index}`,
            userAgent: `agent/${index}`,
          });
        }
        const events = await readChain(org.id);
        assert.equal(verifyAuditChain(events as any[]).isValid, true);

        const tampers: Array<[string, (event: Record<string, any>) => void]> = [
          ["type", (event) => { event.type = "audit.tampered.type"; }],
          ["data", (event) => { event.data = { ...event.data, injected: "tampered" }; }],
          ["userId", (event) => { event.userId = "tampered-user"; }],
          ["ipAddress", (event) => { event.ipAddress = "203.0.113.9"; }],
          ["contractId", (event) => { event.contractId = "tampered-contract"; }],
          ["userAgent", (event) => { event.userAgent = "tampered-agent"; }],
          ["hash", (event) => { event.hash = "0".repeat(64); }],
        ];

        for (const [field, mutate] of tampers) {
          const tampered = clone(events as any[]);
          mutate(tampered[2]);
          const trail = verifyAuditChain(tampered as any[]);
          assert.equal(trail.isValid, false, `${field} tamper should be invalid`);
          assert.equal(trail.brokenAt, 2, `${field} tamper should break at 2`);
          assert.equal(trail.events, tampered);
        }
      });

      await t.test("changing previousHash is detected", async () => {
        const { org } = await createOrg("audit-verify-previous");
        for (let index = 0; index < 4; index++) await append(org.id, index);
        const events = clone((await readChain(org.id)) as any[]);
        events[2].previousHash = "f".repeat(64);
        const trail = verifyAuditChain(events as any[]);
        assert.equal(trail.isValid, false);
        assert.equal(trail.brokenAt, 2);
      });

      await t.test("swapped event order is detected", async () => {
        const { org } = await createOrg("audit-verify-swap");
        for (let index = 0; index < 4; index++) await append(org.id, index);
        const events = clone((await readChain(org.id)) as any[]);
        [events[1], events[2]] = [events[2], events[1]];
        const trail = verifyAuditChain(events as any[]);
        assert.equal(trail.isValid, false);
        assert.equal(trail.brokenAt, 1);
      });

      await t.test("empty and single-event chains are valid; mid-chain slices are allowed", async () => {
        const empty = verifyAuditChain([]);
        assert.equal(empty.isValid, true);
        assert.equal(empty.brokenAt, undefined);

        const { org } = await createOrg("audit-verify-slice");
        for (let index = 0; index < 4; index++) await append(org.id, index);
        const events = (await readChain(org.id)) as any[];

        const single = verifyAuditChain([events[0]]);
        assert.equal(single.isValid, true);

        const slice = verifyAuditChain(events.slice(2));
        assert.equal(slice.isValid, true);
        assert.equal(slice.events.length, 2);
      });

      await t.test("first event content tampering breaks at zero", async () => {
        const { org } = await createOrg("audit-verify-first");
        await append(org.id, 0);
        const events = clone((await readChain(org.id)) as any[]);
        events[0].data = { ...events[0].data, injected: "tampered" };
        const trail = verifyAuditChain(events as any[]);
        assert.equal(trail.isValid, false);
        assert.equal(trail.brokenAt, 0);
      });

      await t.test("two organization chains stay independent", async () => {
        const { org: a } = await createOrg("audit-verify-org-a");
        const { org: b } = await createOrg("audit-verify-org-b");
        const results = await Promise.allSettled([
          ...Array.from({ length: 4 }, (_, index) => append(a.id, index)),
          ...Array.from({ length: 4 }, (_, index) => append(b.id, index)),
        ]);
        assert.equal(results.filter((result) => result.status === "rejected").length, 0);

        const chainA = (await readChain(a.id)) as any[];
        const chainB = (await readChain(b.id)) as any[];
        assert.equal(verifyAuditChain(chainA).isValid, true);
        assert.equal(verifyAuditChain(chainB).isValid, true);

        const tamperedA = clone(chainA);
        tamperedA[1].type = "audit.tampered";
        assert.equal(verifyAuditChain(tamperedA as any[]).brokenAt, 1);
        assert.equal(verifyAuditChain(chainB).isValid, true);
      });

      await t.test("hashes produced by the old serialization no longer validate", async () => {
        const { org } = await createOrg("audit-verify-legacy");
        const stored = await audit.recordEvent({
          type: "audit.legacy",
          organizationId: org.id,
        });
        const legacyHash = sha256(
          JSON.stringify(buildAuditEventData(stored as any)) + (stored.previousHash || "")
        );
        const legacyEvent = { ...stored, hash: legacyHash };
        const trail = verifyAuditChain([legacyEvent] as any[]);
        assert.equal(trail.isValid, false);
        assert.equal(trail.brokenAt, 0);
      });
    } finally {
      try {
        if (orgIds.length > 0) {
          await prisma.contract.updateMany({
            where: { organizationId: { in: orgIds } },
            data: { currentVersionId: null },
          });
          await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
        }
      } catch {}
      await prisma.$disconnect();
    }
  }
);
