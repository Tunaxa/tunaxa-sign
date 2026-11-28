import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startServer } from "./helpers/http-server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const { default: prisma } = await import("@axa-sign/database");
const { generateTokenPair } = await import("@axa-sign/auth");
const { getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");

const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const organizationIds: string[] = [];

async function api(baseUrl, method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function register(baseUrl, label) {
  const res = await api(baseUrl, "POST", "/api/v1/auth/register", undefined, {
    email: `tun2-80-${label}-${suffix}@example.test`,
    password: "ThrowawayPass123!",
    firstName: "TUN2",
    lastName: "Eighty",
    organizationName: `TUN2-80 ${label} ${suffix}`,
  });
  assert.equal(res.status, 201);
  organizationIds.push(res.data.organization.id);
  return { token: res.data.accessToken, orgId: res.data.organization.id };
}

async function createContract(baseUrl, token, title) {
  const res = await api(baseUrl, "POST", "/api/v1/contracts", token, { title });
  assert.equal(res.status, 201);
  return res.data.id;
}

test("TUN2-80: participants routes are contract-scoped", async (t) => {
  const server = await startServer(app);
  const baseUrl = server.baseUrl;
  t.after(async () => {
    await server.close();
    await prisma.organization.deleteMany({
      where: { id: { in: organizationIds } },
    });
    const redis = getRedisConnection();
    await redis.quit().catch(() => redis.disconnect());
    await prisma.$disconnect();
  });

  const orgA = await register(baseUrl, "org-a");
  const orgB = await register(baseUrl, "org-b");
  const c1 = await createContract(baseUrl, orgA.token, "Participants route test 1");
  const c2 = await createContract(baseUrl, orgA.token, "Participants route test 2");
  const listPath = `/api/v1/contracts/${c1}/participants`;
  const itemPath = (participantId) => `${listPath}/${participantId}`;
  const payload = (name) => ({
    name,
    email: `${name.toLowerCase().replace(/[^a-z0-9]/g, "-")}@example.test`,
  });

  await t.test("GET, POST, PATCH and DELETE work on the new path", async () => {
    const added = await api(baseUrl, "POST", listPath, orgA.token, payload("Happy"));
    assert.equal(added.status, 201);
    assert.equal(added.data.contractId, c1);
    assert.equal(added.data.status, "PENDING");
    const participantId = added.data.id;

    const listed = await api(baseUrl, "GET", listPath, orgA.token);
    assert.equal(listed.status, 200);
    assert.equal(listed.data.length, 1);
    assert.equal(listed.data[0].id, participantId);

    const updated = await api(baseUrl, "PATCH", itemPath(participantId), orgA.token, {
      name: "Happy Updated",
      type: "APPROVER",
      signingOrder: 2,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.name, "Happy Updated");
    assert.equal(updated.data.type, "APPROVER");
    assert.equal(updated.data.signingOrder, 2);

    const deleted = await api(baseUrl, "DELETE", itemPath(participantId), orgA.token);
    assert.equal(deleted.status, 204);
    const afterDelete = await api(baseUrl, "GET", listPath, orgA.token);
    assert.equal(afterDelete.data.length, 0);
  });

  const forSecurity = await api(baseUrl, "POST", listPath, orgA.token, payload("Security"));
  assert.equal(forSecurity.status, 201);
  const p1 = forSecurity.data.id;

  await t.test("old GET and POST are gone; PATCH and DELETE alias remains", async () => {
    const oldList = `/api/v1/participants/contracts/${c1}/participants`;
    assert.equal((await api(baseUrl, "GET", oldList, orgA.token)).status, 404);
    assert.equal((await api(baseUrl, "POST", oldList, orgA.token, payload("Old"))).status, 404);

    const patched = await api(baseUrl, "PATCH", `/api/v1/participants/${p1}`, orgA.token, {
      name: "Legacy Alias",
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.name, "Legacy Alias");
    assert.equal((await api(baseUrl, "DELETE", `/api/v1/participants/${p1}`, orgA.token)).status, 204);
  });

  const p2 = (await api(baseUrl, "POST", listPath, orgA.token, payload("Victim"))).data.id;

  await t.test("unauthenticated requests get 401", async () => {
    assert.equal((await api(baseUrl, "GET", listPath)).status, 401);
    assert.equal((await api(baseUrl, "POST", listPath, undefined, payload("Anon"))).status, 401);
    assert.equal((await api(baseUrl, "PATCH", itemPath(p2), undefined, { name: "Anon" })).status, 401);
    assert.equal((await api(baseUrl, "DELETE", itemPath(p2))).status, 401);
  });

  await t.test("another organization gets 404 on every route", async () => {
    assert.equal((await api(baseUrl, "GET", listPath, orgB.token)).status, 404);
    assert.equal((await api(baseUrl, "POST", listPath, orgB.token, payload("Other"))).status, 404);
    assert.equal((await api(baseUrl, "PATCH", itemPath(p2), orgB.token, { name: "Other" })).status, 404);
    assert.equal((await api(baseUrl, "DELETE", itemPath(p2), orgB.token)).status, 404);
    assert.equal((await api(baseUrl, "PATCH", `/api/v1/participants/${p2}`, orgB.token, { name: "Other" })).status, 404);
    assert.equal((await api(baseUrl, "DELETE", `/api/v1/participants/${p2}`, orgB.token)).status, 404);
  });

  await t.test("a participant of another contract gets 404", async () => {
    const otherContractPath = `/api/v1/contracts/${c2}/participants`;
    const patched = await api(baseUrl, "PATCH", `${otherContractPath}/${p2}`, orgA.token, {
      name: "Cross contract",
    });
    assert.equal(patched.status, 404);
    assert.equal(patched.data.code, "NOT_FOUND");
    assert.equal((await api(baseUrl, "DELETE", `${otherContractPath}/${p2}`, orgA.token)).status, 404);
    const stillThere = await prisma.participant.findUniqueOrThrow({ where: { id: p2 } });
    assert.equal(stillThere.contractId, c1);
  });

  await t.test("mass assignment fields are ignored", async () => {
    const added = await api(baseUrl, "POST", listPath, orgA.token, {
      ...payload("Clean"),
      status: "SIGNED",
      signedAt: "2020-01-01T00:00:00.000Z",
      declinedAt: "2020-01-01T00:00:00.000Z",
      declinedReason: "injected",
      contractId: c2,
    });
    assert.equal(added.status, 201);
    const storedAdd = await prisma.participant.findUniqueOrThrow({ where: { id: added.data.id } });
    assert.equal(storedAdd.status, "PENDING");
    assert.equal(storedAdd.signedAt, null);
    assert.equal(storedAdd.declinedAt, null);
    assert.equal(storedAdd.declinedReason, null);
    assert.equal(storedAdd.contractId, c1);

    const patched = await api(baseUrl, "PATCH", itemPath(added.data.id), orgA.token, {
      name: "Clean Updated",
      status: "DECLINED",
      signedAt: "2020-01-01T00:00:00.000Z",
      contractId: c2,
    });
    assert.equal(patched.status, 200);
    const storedPatch = await prisma.participant.findUniqueOrThrow({ where: { id: added.data.id } });
    assert.equal(storedPatch.status, "PENDING");
    assert.equal(storedPatch.signedAt, null);
    assert.equal(storedPatch.contractId, c1);
  });

  await t.test("invalid type, email and signingOrder get 400", async () => {
    const invalidType = await api(baseUrl, "POST", listPath, orgA.token, {
      ...payload("Badtype"),
      type: "OWNER",
    });
    assert.equal(invalidType.status, 400);
    assert.equal(invalidType.data.code, "VALIDATION_ERROR");

    const invalidEmail = await api(baseUrl, "POST", listPath, orgA.token, {
      name: "Bad Email",
      email: "not-an-email",
    });
    assert.equal(invalidEmail.status, 400);
    assert.equal(invalidEmail.data.code, "VALIDATION_ERROR");

    const negativeOrder = await api(baseUrl, "POST", listPath, orgA.token, {
      ...payload("Negative"),
      signingOrder: -1,
    });
    assert.equal(negativeOrder.status, 400);
    assert.equal(negativeOrder.data.code, "VALIDATION_ERROR");
  });

  await t.test("a duplicate request is accepted without changing another participant", async () => {
    const body = payload("Same");
    const first = await api(baseUrl, "POST", listPath, orgA.token, body);
    const second = await api(baseUrl, "POST", listPath, orgA.token, body);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const sameEmail = await prisma.participant.count({
      where: { contractId: c1, email: body.email },
    });
    assert.equal(sameEmail, 2);
  });

  await t.test("a same-organization MEMBER may manage participants", async () => {
    const memberToken = generateTokenPair({
      sub: `member-${suffix}`,
      email: `member-${suffix}@example.test`,
      organizationId: orgA.orgId,
      role: "MEMBER",
    }).accessToken;
    const added = await api(baseUrl, "POST", listPath, memberToken, payload("Member"));
    assert.equal(added.status, 201);
    assert.equal((await api(baseUrl, "DELETE", itemPath(added.data.id), memberToken)).status, 204);
  });

  await t.test("non-DRAFT contracts reject POST, PATCH and DELETE with 409", async () => {
    const added = await api(baseUrl, "POST", `/api/v1/contracts/${c2}/participants`, orgA.token, payload("Frozen"));
    assert.equal(added.status, 201, JSON.stringify(added.data));
    await prisma.contract.update({ where: { id: c2 }, data: { status: "SENT" } });

    const posted = await api(baseUrl, "POST", `/api/v1/contracts/${c2}/participants`, orgA.token, payload("Too Late"));
    assert.equal(posted.status, 409, JSON.stringify(posted.data));
    assert.equal(posted.data.code, "CONFLICT");
    assert.match(posted.data.error, /DRAFT/);

    const patched = await api(baseUrl, "PATCH", `/api/v1/contracts/${c2}/participants/${added.data.id}`, orgA.token, { name: "Too Late" });
    assert.equal(patched.status, 409);
    assert.match(patched.data.error, /DRAFT/);

    const deleted = await api(baseUrl, "DELETE", `/api/v1/contracts/${c2}/participants/${added.data.id}`, orgA.token);
    assert.equal(deleted.status, 409);
    assert.match(deleted.data.error, /DRAFT/);
  });
});
