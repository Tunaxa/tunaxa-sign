import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { prisma } from "@axa-sign/database";
import { errorHandler } from "../src/middleware/error.js";
import { documentRoutes } from "../src/modules/documents/document.routes.js";

function duplicateVersionError(target: unknown) {
  return Object.assign(new Error("Unique constraint failed"), {
    code: "P2002",
    meta: { target },
  });
}

function createTestApp() {
  const app = express();
  app.use((req, _res, next) => {
    req.user = {
      sub: "user-test-1",
      email: "test@example.test",
      organizationId: "org-test-1",
      role: "ADMIN",
    } as any;
    next();
  });
  app.use("/documents", documentRoutes);
  app.use(errorHandler);
  return app;
}

async function postDocument(baseUrl: string) {
  const form = new FormData();
  form.append(
    "file",
    new Blob([Buffer.from("%PDF-1.7\n%%EOF\n")], { type: "application/pdf" }),
    "duplicate.pdf"
  );
  form.append("contractId", "contract-test-1");
  return fetch(`${baseUrl}/documents`, { method: "POST", body: form });
}

test("TUN2-82: duplicate version conflicts return a clean 409", async (t) => {
  const server = createServer(createTestApp());
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));

  const logged: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  t.after(() => {
    console.error = originalConsoleError;
  });

  await t.test("contract version constraint maps to 409 CONFLICT", async (t) => {
    logged.length = 0;
    const originalFindFirst = prisma.contract.findFirst;
    (prisma.contract as any).findFirst = async () => {
      throw duplicateVersionError("contract_versions_contractId_version_key");
    };
    t.after(() => {
      (prisma.contract as any).findFirst = originalFindFirst;
    });

    const response = await postDocument(baseUrl);
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;

    assert.equal(response.status, 409);
    assert.equal(body.code, "CONFLICT");
    assert.match(body.error, /latest version/);
    for (const forbidden of ["P2002", "Prisma", "contract_versions", "stack"]) {
      assert.equal(text.includes(forbidden), false);
    }
    assert.equal(logged.length, 0);
  });

  await t.test("template version constraint maps to 409 CONFLICT", async (t) => {
    logged.length = 0;
    const originalFindFirst = prisma.contract.findFirst;
    (prisma.contract as any).findFirst = async () => {
      throw duplicateVersionError(["templateId", "version"]);
    };
    t.after(() => {
      (prisma.contract as any).findFirst = originalFindFirst;
    });

    const response = await postDocument(baseUrl);
    const body = await response.json();

    assert.equal(response.status, 409);
    assert.equal(body.code, "CONFLICT");
    assert.equal(logged.length, 0);
  });

  await t.test("non-version uniqueness errors remain internal errors", async (t) => {
    logged.length = 0;
    const originalFindFirst = prisma.contract.findFirst;
    (prisma.contract as any).findFirst = async () => {
      throw duplicateVersionError("users_email_key");
    };
    t.after(() => {
      (prisma.contract as any).findFirst = originalFindFirst;
    });

    const response = await postDocument(baseUrl);
    const body = await response.json();

    assert.equal(response.status, 500);
    assert.equal(body.code, "INTERNAL_ERROR");
    assert.equal(logged.length, 1);
  });
});
