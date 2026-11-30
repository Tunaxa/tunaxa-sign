import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);

const { maskHexTokens } = await import("@axa-sign/shared");
const { createApp } = await import("../src/app.js");
const { SigningService } = await import("../src/modules/signing/signing.service.js");
const { startServer } = await import("./helpers/start-server.mjs");

const HEX = "0123456789abcdef";

function hex64(seed = 0): string {
  let out = "";
  for (let i = 0; i < 64; i++) out += HEX[(i + seed) % HEX.length];
  return out;
}

function masked(token: string): string {
  return `${token.slice(0, 4)}...`;
}

class CaptureStream {
  private buffer = "";
  write(chunk: string | Buffer): boolean {
    this.buffer += chunk.toString();
    return true;
  }
  text(): string {
    return this.buffer;
  }
}

async function sleep(ms: number) {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForLog(stream: CaptureStream, needle: string) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const match = stream
      .text()
      .split(/\r?\n/)
      .find((line) => line.includes(needle));
    if (match) return match;
    await sleep(25);
  }
  throw new Error(`Access log line containing "${needle}" was not captured`);
}

test("TUN2-87: maskHexTokens masks 64-hex tokens in any text", () => {
  const token = hex64();
  const other = hex64(7);

  assert.equal(
    maskHexTokens(`/api/v1/signing/session/${token}`),
    `/api/v1/signing/session/${masked(token)}`
  );
  assert.equal(
    maskHexTokens(`/api/v1/signing/session?token=${token}`),
    `/api/v1/signing/session?token=${masked(token)}`
  );
  assert.equal(
    maskHexTokens(`http://localhost:5174/session/${token}`),
    `http://localhost:5174/session/${masked(token)}`
  );
  assert.equal(
    maskHexTokens(`first ${token} second ${other}`),
    `first ${masked(token)} second ${masked(other)}`
  );
  assert.equal(
    maskHexTokens("no token here"),
    "no token here"
  );
  assert.equal(
    maskHexTokens(`/session/${token.slice(0, 63)}`),
    `/session/${token.slice(0, 63)}`,
    "a 63-character hex string is not a token"
  );
  assert.equal(
    maskHexTokens(`/session/${token}a`),
    `/session/${token}a`,
    "a 65-character hex string is not a token"
  );
  const upper = hex64().toUpperCase();
  assert.equal(
    maskHexTokens(`/session/${upper}`),
    `/session/${masked(upper)}`,
    "uppercase hex tokens are masked too"
  );
});

test("TUN2-87: access log never contains a raw 64-hex signing token", { timeout: 30000 }, async (t) => {
  const stream = new CaptureStream();
  const app = createApp(stream as unknown as NodeJS.WritableStream);
  const server = await startServer(app);
  t.after(() => server.close());

  t.mock.method(SigningService.prototype, "getSession", async () => ({ id: "session-1" }));
  t.mock.method(SigningService.prototype, "getDocument", async () => ({
    buffer: Buffer.from("pdf"),
    document: { mimeType: "application/pdf", name: "doc.pdf" },
  }));

  const token = hex64(3);
  const referer = `http://localhost:5174/session/${token}`;

  const sessionRes = await fetch(`${server.baseUrl}/api/v1/signing/session/${token}`, {
    headers: { referer },
  });
  assert.equal(sessionRes.status, 200);
  await sessionRes.text();

  const documentRes = await fetch(
    `${server.baseUrl}/api/v1/signing/session/${token}/document`,
    { headers: { referer } }
  );
  assert.equal(documentRes.status, 200);
  await documentRes.text();

  const sessionLine = await waitForLog(stream, `/api/v1/signing/session/${token.slice(0, 4)}...`);
  const documentLine = await waitForLog(
    stream,
    `/api/v1/signing/session/${token.slice(0, 4)}.../document`
  );

  const captured = stream.text();
  assert.equal(/[0-9a-fA-F]{64}/.test(captured), false, "raw 64-hex token leaked into logs");
  assert.equal(captured.includes(token), false, "raw token leaked into logs");

  for (const line of [sessionLine, documentLine]) {
    assert.ok(line.includes(masked(token)), "masked token is present");
    assert.ok(line.includes("GET"), "method is still logged");
    assert.ok(line.includes(" 200 "), "status is still logged");
    assert.ok(
      line.includes(`http://localhost:5174/session/${masked(token)}`),
      "referrer is masked too"
    );
  }

  assert.ok(sessionLine.includes("HTTP/1.1"));
  assert.ok(sessionLine.includes('"node"'), "user-agent is still logged");

  const healthRes = await fetch(`${server.baseUrl}/health?probe=unchanged`);
  assert.equal(healthRes.status, 200);
  await healthRes.text();

  const healthLine = await waitForLog(stream, "/health?probe=unchanged");
  assert.ok(healthLine.includes("GET /health?probe=unchanged HTTP/1.1"));
  assert.ok(healthLine.includes(" 200 "));
  assert.equal(maskHexTokens(healthLine), healthLine, "token-free line is unchanged by masking");
});
