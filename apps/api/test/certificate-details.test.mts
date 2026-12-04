/**
 * AXS-025 — Detailed certificate of completion
 */

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  sha256,
  USER_AGENT_MAX_LENGTH,
} = await import("@axa-sign/shared");
const { generateCertificate } = await import("@axa-sign/pdf");
const { createStorageClient, StorageClient, STORAGE_FOLDERS } = await import("@axa-sign/storage");
const { emailQueue, webhookQueue, getRedisConnection } = await import("@axa-sign/queue");
const { app } = await import("../src/app.js");
const { CertificateService } = await import("../src/modules/certificates/certificate.service.js");
const { DocumentService } = await import("../src/modules/documents/document.service.js");
const { ContractService } = await import("../src/modules/contracts/contract.service.js");
const { SigningService } = await import("../src/modules/signing/signing.service.js");
const { TemplateEngine } = await import("../src/modules/templates/template-engine.service.js");
const { registerEventHandlers } = await import("../src/events/register.js");

const pdfjs = await import(
  pathToFileURL(resolve(repoRoot, "node_modules/pdfjs-dist/legacy/build/pdf.mjs")).href
);
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
  resolve(repoRoot, "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs")
).href;

registerEventHandlers(new CertificateService());

const SIGNATURE_DATA =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X1uAAAAABJRU5ErkJggg==";

const storage = createStorageClient();
const createdOrgIds: string[] = [];
const createdStorageKeys: string[] = [];

async function extractPdfText(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
  const pageTexts: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    pageTexts.push(content.items.map((item: any) => item.str).join(" "));
  }
  return { text: pageTexts.join("\n"), pageCount: doc.numPages };
}

async function validPdfBuffer(label: string): Promise<Buffer> {
  return generateCertificate({
    contractTitle: label,
    contractId: label,
    documentHash: "0".repeat(64),
    completedAt: new Date(),
    participants: [],
    serialNumber: label,
    issuer: "AXS-025-test",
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
    data: { name: `AXS025 ${label}`, slug: `axs025-${suffix}` },
  });
  createdOrgIds.push(org.id);

  const user = await prisma.user.create({
    data: {
      email: `axs025-${suffix}@test.invalid`,
      firstName: "Owner",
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

async function createCompletedTwoSignerContract(label: string) {
  const { org, user, accessToken } = await seedOrgAndUser(label);
  const contractsService = new ContractService();
  const signingService = new SigningService();
  const docService = new DocumentService();

  const contract = await contractsService.create(org.id, user.id, {
    title: `Agreement ${label}`,
    source: "MANUAL",
  });
  const doc = await docService.upload(
    org.id,
    user.id,
    makeMulterFile(`${label}.pdf`, await validPdfBuffer(label)),
    contract.id
  );
  createdStorageKeys.push(doc.storageKey);

  const p1 = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "Alice Signer",
      email: `alice-${label}-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "PENDING",
    },
  });
  const p2 = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "Bob Signer",
      email: `bob-${label}-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 2,
      status: "PENDING",
    },
  });

  await contractsService.send(org.id, contract.id, user.id);

  // Get signer 1 token via email queue
  const jobs1 = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const job1 = jobs1.find((j) => j.data?.to === p1.email)!;
  const token1 = job1.data.html.match(/\/session\/([A-Za-z0-9_-]+)/)![1];

  await signingService.recordConsent(token1, "203.0.113.10", "Browser-One/1.0");
  await signingService.authenticate(token1, "203.0.113.10", "Browser-One/1.0");
  await signingService.getDocument(token1);
  await signingService.sign(token1, {
    type: "DRAWN",
    imageData: SIGNATURE_DATA,
    fieldX: 100,
    fieldY: 100,
    page: 1,
  });

  // Get signer 2 token via email queue
  const jobs2 = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const job2 = jobs2.find((j) => j.data?.to === p2.email)!;
  const token2 = job2.data.html.match(/\/session\/([A-Za-z0-9_-]+)/)![1];

  await signingService.recordConsent(token2, "203.0.113.20", "Browser-Two/2.0");
  await signingService.authenticate(token2, "203.0.113.20", "Browser-Two/2.0");
  await signingService.getDocument(token2);
  await signingService.sign(token2, {
    type: "TYPED",
    fieldX: 100,
    fieldY: 180,
    page: 1,
  });

  const versions = await prisma.contractVersion.findMany({
    where: { contractId: contract.id },
    include: { document: true },
    orderBy: { version: "asc" },
  });
  for (const v of versions) createdStorageKeys.push(v.document.storageKey);

  const cert = await prisma.certificate.findFirst({ where: { contractId: contract.id } });
  if (cert) createdStorageKeys.push(cert.pdfKey);

  return { org, user, accessToken, contract, p1, p2, versions, cert };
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
  return `198.51.103.${(ipCounter++ % 240) + 1}`;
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

test("AXS-025: two-signer chained completion assembles full evidence data in signing order", async () => {
  const { org, contract, p1, p2, versions } = await createCompletedTwoSignerContract("assemble");
  const certService = new CertificateService();
  const data = await certService.assembleCertificateData(contract.id, org.id);

  assert.equal(data.contractId, contract.id);
  assert.equal(data.contractTitle, contract.title);
  assert.equal(data.originalDocumentHash, versions[0].sha256);
  assert.equal(data.finalDocumentHash, versions[versions.length - 1].sha256);
  assert.equal(data.participants.length, 2);

  const s1 = data.participants[0] as any;
  assert.equal(s1.name, p1.name);
  assert.equal(s1.email, p1.email);
  assert.equal(s1.signatureType, "DRAWN");
  assert.equal(s1.ipAddress, "203.0.113.10");
  assert.equal(s1.userAgent, "Browser-One/1.0");
  assert.equal(s1.authenticationMethod, "session-token");
  assert.ok(s1.consentAcceptedAt instanceof Date);
  assert.ok(s1.authenticatedAt instanceof Date);
  assert.ok(s1.viewedAt instanceof Date);
  assert.ok(s1.signedAt instanceof Date);

  const s2 = data.participants[1] as any;
  assert.equal(s2.name, p2.name);
  assert.equal(s2.email, p2.email);
  assert.equal(s2.signatureType, "TYPED");
  assert.equal(s2.ipAddress, "203.0.113.20");
  assert.equal(s2.userAgent, "Browser-Two/2.0");
  assert.equal(s2.authenticationMethod, "session-token");
  assert.ok(s2.viewedAt instanceof Date);
});

test("AXS-025: original and final hashes in certificate match SHA-256 of stored PDFs", async () => {
  const { org, contract, versions } = await createCompletedTwoSignerContract("verifiable");
  const certService = new CertificateService();
  const data = await certService.assembleCertificateData(contract.id, org.id);

  const v1Bytes = await storage.download(versions[0].document.storageKey);
  const finalBytes = await storage.download(versions[versions.length - 1].document.storageKey);

  assert.equal(data.originalDocumentHash, sha256(v1Bytes));
  assert.equal(data.finalDocumentHash, sha256(finalBytes));
});

test("AXS-025: rendered PDF opens and contains all required evidence fields and UTC timestamps", async () => {
  const { org, contract, p1, p2, versions, cert } = await createCompletedTwoSignerContract("pdf-text");
  assert.ok(cert);

  const certBytes = await storage.download(cert.pdfKey);
  const { text } = await extractPdfText(certBytes);

  assert.equal(text.includes(contract.id), true);
  assert.equal(text.includes(versions[0].sha256), true);
  assert.equal(text.includes(versions[versions.length - 1].sha256), true);
  assert.equal(text.includes(p1.name), true);
  assert.equal(text.includes(p1.email), true);
  assert.equal(text.includes("DRAWN"), true);
  assert.equal(text.includes("203.0.113.10"), true);
  assert.equal(text.includes(p2.name), true);
  assert.equal(text.includes(p2.email), true);
  assert.equal(text.includes("TYPED"), true);
  assert.equal(text.includes("203.0.113.20"), true);
  assert.equal(text.includes("Unique signing session token"), true);
  assert.equal(
    text.includes("The signer accessed the document through a unique link sent to the address above."),
    true
  );
  assert.equal(/verified email/i.test(text), false);
  assert.match(text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
});

test("AXS-025: missing IP, User-Agent, and viewedAt print as 'Not recorded'", async () => {
  const { org, user } = await seedOrgAndUser("not-recorded");
  const contract = await prisma.contract.create({
    data: {
      title: "Missing Fields Contract",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });
  const p = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "Sparse Signer",
      email: `sparse-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "SIGNED",
      signedAt: new Date(),
    },
  });
  await prisma.signingSession.create({
    data: {
      participantId: p.id,
      tokenHash: hashToken(generateToken(32)),
      expiresAt: new Date(Date.now() + 3600_000),
      completedAt: new Date(),
      ipAddress: null,
      userAgent: null,
      viewedAt: null,
    },
  });

  const certService = new CertificateService();
  const cert = await certService.generateForContract(contract.id, org.id);
  createdStorageKeys.push(cert.pdfKey);

  const { text } = await extractPdfText(await storage.download(cert.pdfKey));
  assert.equal(text.includes("IP Address: Not recorded"), true);
  assert.equal(text.includes("User-Agent: Not recorded"), true);
  assert.equal(text.includes("Document Viewed: Not recorded"), true);
});

test("AXS-025: signer with multiple sessions uses the session that completed the signature", async () => {
  const { org, user } = await seedOrgAndUser("multi-session");
  const contract = await prisma.contract.create({
    data: {
      title: "Multi Session",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });
  const p = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "Resent Signer",
      email: `resent-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "SIGNED",
      signedAt: new Date(),
    },
  });

  // Old revoked session
  await prisma.signingSession.create({
    data: {
      participantId: p.id,
      tokenHash: hashToken(generateToken(32)),
      expiresAt: new Date(Date.now() - 1000),
      ipAddress: "10.0.0.1",
      userAgent: "OldBrowser/1.0",
    },
  });
  // Completing session
  await prisma.signingSession.create({
    data: {
      participantId: p.id,
      tokenHash: hashToken(generateToken(32)),
      expiresAt: new Date(Date.now() + 3600_000),
      completedAt: new Date(),
      ipAddress: "192.0.2.55",
      userAgent: "CompletingBrowser/2.0",
    },
  });

  const certService = new CertificateService();
  const data = await certService.assembleCertificateData(contract.id, org.id);
  const s = data.participants[0] as any;
  assert.equal(s.ipAddress, "192.0.2.55");
  assert.equal(s.userAgent, "CompletingBrowser/2.0");
});

test("AXS-025: hostile text (long title, 512-char UA, Arabic, emoji) renders without throwing and preserves Unicode in data", async () => {
  const { org, user } = await seedOrgAndUser("hostile");
  const longTitle = "Very Long Title ".repeat(12) + "📄";
  const arabicName = "محمد التونسي 🚀";
  const longUa = "Mozilla/5.0 ".repeat(42).slice(0, USER_AGENT_MAX_LENGTH);

  const contract = await prisma.contract.create({
    data: {
      title: longTitle,
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });
  const p = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: arabicName,
      email: `hostile-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "SIGNED",
      signedAt: new Date(),
    },
  });
  await prisma.signingSession.create({
    data: {
      participantId: p.id,
      tokenHash: hashToken(generateToken(32)),
      expiresAt: new Date(Date.now() + 3600_000),
      completedAt: new Date(),
      ipAddress: "203.0.113.99",
      userAgent: longUa,
    },
  });

  const certService = new CertificateService();
  const data = await certService.assembleCertificateData(contract.id, org.id);
  assert.equal(data.contractTitle, longTitle);
  assert.equal(data.participants[0].name, arabicName);

  const cert = await certService.generateForContract(contract.id, org.id);
  createdStorageKeys.push(cert.pdfKey);

  const { text } = await extractPdfText(await storage.download(cert.pdfKey));
  assert.equal(
    text.includes("Some characters could not be displayed in this font and were replaced with '?'"),
    true
  );
});

test("AXS-025: twelve signers paginate across multiple pages and every signer appears", async () => {
  const { org, user } = await seedOrgAndUser("twelve-signers");
  const contract = await prisma.contract.create({
    data: {
      title: "Twelve Signer Agreement",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });

  for (let i = 1; i <= 12; i++) {
    await prisma.participant.create({
      data: {
        contractId: contract.id,
        name: `Batch Signer ${i}`,
        email: `batch${i}-${Date.now()}@test.invalid`,
        type: "SIGNER",
        signingOrder: i,
        status: "SIGNED",
        signedAt: new Date(),
      },
    });
  }

  const certService = new CertificateService();
  const cert = await certService.generateForContract(contract.id, org.id);
  createdStorageKeys.push(cert.pdfKey);

  const { text, pageCount } = await extractPdfText(await storage.download(cert.pdfKey));
  assert.ok(pageCount > 1, `Expected >1 pages for 12 signers, got ${pageCount}`);
  for (let i = 1; i <= 12; i++) {
    assert.equal(text.includes(`Batch Signer ${i}`), true);
  }
});

test("AXS-025: repeated generation returns existing certificate without touching storage or creating a second row", async (t) => {
  const { org, contract, cert } = await createCompletedTwoSignerContract("no-dup");
  assert.ok(cert);

  const mockUpload = t.mock.method(StorageClient.prototype, "upload", async () => {
    throw new Error("Storage upload should not be called on duplicate generation");
  });

  const certService = new CertificateService();
  const second = await certService.generateForContract(contract.id, org.id);
  mockUpload.mock.restore();

  assert.equal(second.id, cert.id);
  assert.equal(await prisma.certificate.count({ where: { contractId: contract.id } }), 1);
});

test("AXS-025: non-completed contract is refused with 409 via service and HTTP route", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { org, user, accessToken } = await seedOrgAndUser("non-completed");
  const contract = await prisma.contract.create({
    data: {
      title: "Still Sent",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "SENT",
    },
  });

  const certService = new CertificateService();
  await assert.rejects(
    () => certService.generateForContract(contract.id, org.id),
    (err: any) => err?.statusCode === 409
  );

  const res = await fetch(`${srv.baseUrl}/api/v1/certificates/contracts/${contract.id}`, {
    headers: { Authorization: `Bearer ${accessToken}`, "X-Forwarded-For": nextIp() },
  });
  assert.equal(res.status, 409);
  assert.equal(await prisma.certificate.count({ where: { contractId: contract.id } }), 0);
});

test("AXS-025: download route returns stored certificate for owner and 404 for another organization", async (t) => {
  const srv = await startServer();
  t.after(() => srv.close());

  const { accessToken: ownerToken, contract } = await createCompletedTwoSignerContract("download");
  const { accessToken: otherToken } = await seedOrgAndUser("other-org");

  const okRes = await fetch(
    `${srv.baseUrl}/api/v1/certificates/contracts/${contract.id}/download`,
    { headers: { Authorization: `Bearer ${ownerToken}`, "X-Forwarded-For": nextIp() } }
  );
  assert.equal(okRes.status, 200);
  const bytes = Buffer.from(await okRes.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString("utf8"), "%PDF");

  const crossOrgRes = await fetch(
    `${srv.baseUrl}/api/v1/certificates/contracts/${contract.id}/download`,
    { headers: { Authorization: `Bearer ${otherToken}`, "X-Forwarded-For": nextIp() } }
  );
  assert.equal(crossOrgRes.status, 404);
});

test("AXS-025: replaced draft document before send uses current-at-send version as original hash, not version 1", async () => {
  const { org, user } = await seedOrgAndUser("replaced-draft");
  const contractsService = new ContractService();
  const signingService = new SigningService();
  const docService = new DocumentService();

  const contract = await contractsService.create(org.id, user.id, {
    title: "Replaced Draft Contract",
    source: "MANUAL",
  });

  const v1Bytes = await validPdfBuffer("v1-draft");
  const doc1 = await docService.upload(
    org.id,
    user.id,
    makeMulterFile("v1.pdf", v1Bytes),
    contract.id
  );
  createdStorageKeys.push(doc1.storageKey);

  // Replace draft document before sending (creates version 2)
  const v2Bytes = await validPdfBuffer("v2-replaced-draft");
  const doc2 = await docService.upload(
    org.id,
    user.id,
    makeMulterFile("v2.pdf", v2Bytes),
    contract.id
  );
  createdStorageKeys.push(doc2.storageKey);

  const p1 = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "First Signer",
      email: `first-rep-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "PENDING",
    },
  });
  const p2 = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "Second Signer",
      email: `second-rep-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 2,
      status: "PENDING",
    },
  });

  await contractsService.send(org.id, contract.id, user.id);

  const jobs1 = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const token1 = jobs1
    .find((j) => j.data?.to === p1.email)!
    .data.html.match(/\/session\/([A-Za-z0-9_-]+)/)![1];
  await signingService.recordConsent(token1, "198.51.100.1", "Agent/1");
  await signingService.authenticate(token1, "198.51.100.1", "Agent/1");
  await signingService.sign(token1, {
    type: "DRAWN",
    imageData: SIGNATURE_DATA,
    fieldX: 100,
    fieldY: 100,
    page: 1,
  });

  const jobs2 = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const token2 = jobs2
    .find((j) => j.data?.to === p2.email)!
    .data.html.match(/\/session\/([A-Za-z0-9_-]+)/)![1];
  await signingService.recordConsent(token2, "198.51.100.2", "Agent/2");
  await signingService.authenticate(token2, "198.51.100.2", "Agent/2");
  await signingService.sign(token2, {
    type: "TYPED",
    fieldX: 100,
    fieldY: 180,
    page: 1,
  });

  const firstSigEvidence = await prisma.signatureEvidence.findFirstOrThrow({
    where: { signature: { participantId: p1.id } },
  });
  const currentVer = await prisma.contractVersion.findFirstOrThrow({
    where: { contractId: contract.id, isCurrent: true },
    include: { document: true },
  });
  createdStorageKeys.push(currentVer.document.storageKey);

  const certService = new CertificateService();
  const data = await certService.assembleCertificateData(contract.id, org.id);

  assert.notEqual(data.originalDocumentHash, sha256(v1Bytes));
  assert.equal(data.originalDocumentHash, sha256(v2Bytes));
  assert.equal(data.originalDocumentHash, firstSigEvidence.documentHashBefore);

  const finalBytes = await storage.download(currentVer.document.storageKey);
  assert.equal(data.finalDocumentHash, sha256(finalBytes));
});

test("AXS-025: template-generated contract uses the cloned document hash as original hash", async () => {
  const { org, user } = await seedOrgAndUser("template-orig");
  const engine = new TemplateEngine();
  const contractsService = new ContractService();
  const signingService = new SigningService();

  const sourceBytes = await validPdfBuffer("template-source");
  const sourceKey = `${STORAGE_FOLDERS.TEMPLATES}/${org.id}/source-${Date.now()}.pdf`;
  await storage.upload(sourceKey, sourceBytes, "application/pdf");
  createdStorageKeys.push(sourceKey);

  const sourceDoc = await prisma.document.create({
    data: {
      name: "template-source.pdf",
      mimeType: "application/pdf",
      size: sourceBytes.length,
      sha256: sha256(sourceBytes),
      storageKey: sourceKey,
      organizationId: org.id,
    },
  });
  const template = await prisma.template.create({
    data: { name: "Cert Template", organizationId: org.id },
  });
  await prisma.templateVersion.create({
    data: {
      templateId: template.id,
      version: 1,
      documentId: sourceDoc.id,
      sha256: sha256(sourceBytes),
    },
  });

  const signerEmail = `tpl-${Date.now()}@test.invalid`;
  const generated = await engine.generateContractFromTemplate(
    org.id,
    user.id,
    template.id,
    {},
    [{ email: signerEmail, name: "Template Signer", type: "SIGNER", signingOrder: 1 }],
    { title: "Generated From Template" }
  );
  const clonedDoc = await prisma.document.findUniqueOrThrow({
    where: { id: generated.document.id },
  });
  createdStorageKeys.push(clonedDoc.storageKey);

  await contractsService.send(org.id, generated.contract.id, user.id);

  const jobs = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const token = jobs
    .find((j) => j.data?.to === signerEmail)!
    .data.html.match(/\/session\/([A-Za-z0-9_-]+)/)![1];

  await signingService.recordConsent(token, "198.51.100.3", "Agent/3");
  await signingService.authenticate(token, "198.51.100.3", "Agent/3");
  await signingService.sign(token, {
    type: "TYPED",
    fieldX: 100,
    fieldY: 100,
    page: 1,
  });

  const certService = new CertificateService();
  const data = await certService.assembleCertificateData(generated.contract.id, org.id);
  const clonedBytes = await storage.download(clonedDoc.storageKey);
  assert.equal(data.originalDocumentHash, sha256(clonedBytes));
});

test("AXS-025: viewedAt is set on first successful fetch, unchanged later, and not set on invalid/expired/failed fetch", async (t) => {
  const { org, user } = await seedOrgAndUser("viewed-at");
  const contractsService = new ContractService();
  const signingService = new SigningService();
  const docService = new DocumentService();

  const contract = await contractsService.create(org.id, user.id, {
    title: "ViewedAt Contract",
    source: "MANUAL",
  });
  const doc = await docService.upload(
    org.id,
    user.id,
    makeMulterFile("view.pdf", await validPdfBuffer("view")),
    contract.id
  );
  createdStorageKeys.push(doc.storageKey);

  const p = await prisma.participant.create({
    data: {
      contractId: contract.id,
      name: "View Signer",
      email: `view-${Date.now()}@test.invalid`,
      type: "SIGNER",
      signingOrder: 1,
      status: "PENDING",
    },
  });
  await contractsService.send(org.id, contract.id, user.id);

  const jobs = await emailQueue.getJobs(["waiting", "active", "completed", "delayed"], 0, 300);
  const token = jobs
    .find((j) => j.data?.to === p.email)!
    .data.html.match(/\/session\/([A-Za-z0-9_-]+)/)![1];
  const session = await prisma.signingSession.findFirstOrThrow({
    where: { tokenHash: hashToken(token) },
  });
  assert.equal(session.viewedAt, null);

  // Invalid token does not set viewedAt
  await assert.rejects(() => signingService.getDocument("invalid-token-xyz"), (e: any) => e?.statusCode === 404);
  assert.equal(
    (await prisma.signingSession.findUniqueOrThrow({ where: { id: session.id } })).viewedAt,
    null
  );

  // Storage download failure does not set viewedAt
  const mockDownload = t.mock.method(StorageClient.prototype, "download", async () => {
    throw new Error("Simulated S3 outage");
  });
  await assert.rejects(() => signingService.getDocument(token));
  mockDownload.mock.restore();
  assert.equal(
    (await prisma.signingSession.findUniqueOrThrow({ where: { id: session.id } })).viewedAt,
    null
  );

  // Expired contract does not set viewedAt
  await prisma.contract.update({
    where: { id: contract.id },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  await assert.rejects(
    () => signingService.getDocument(token),
    (e: any) => e?.code === "CONTRACT_EXPIRED"
  );
  assert.equal(
    (await prisma.signingSession.findUniqueOrThrow({ where: { id: session.id } })).viewedAt,
    null
  );

  // Restore future expiry -> first successful fetch sets viewedAt
  await prisma.contract.update({
    where: { id: contract.id },
    data: { expiresAt: new Date(Date.now() + 3600_000) },
  });
  await signingService.getDocument(token);
  const firstViewedAt = (
    await prisma.signingSession.findUniqueOrThrow({ where: { id: session.id } })
  ).viewedAt;
  assert.ok(firstViewedAt instanceof Date);

  // Second fetch does NOT change viewedAt
  await new Promise((r) => setTimeout(r, 20));
  await signingService.getDocument(token);
  const secondViewedAt = (
    await prisma.signingSession.findUniqueOrThrow({ where: { id: session.id } })
  ).viewedAt;
  assert.equal(secondViewedAt?.getTime(), firstViewedAt.getTime());
});

test("AXS-025: failed storage upload in generateForContract leaves no Certificate row", async (t) => {
  const { org, user } = await seedOrgAndUser("upload-fail");
  const contract = await prisma.contract.create({
    data: {
      title: "Upload Fail Contract",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });

  const mockUpload = t.mock.method(StorageClient.prototype, "upload", async () => {
    throw new Error("Simulated MinIO upload failure");
  });

  const certService = new CertificateService();
  await assert.rejects(() => certService.generateForContract(contract.id, org.id));
  mockUpload.mock.restore();

  assert.equal(await prisma.certificate.count({ where: { contractId: contract.id } }), 0);
});

test("AXS-025: commit failure after storage upload leaves no Certificate row and no orphan object in storage", async () => {
  const { org, user } = await seedOrgAndUser("commit-fail-cert");
  const contract = await prisma.contract.create({
    data: {
      title: "Commit Fail Cert Contract",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });

  const expectedKey = `${STORAGE_FOLDERS.CERTIFICATES}/${org.id}/${contract.id}/certificate.pdf`;
  const fnName = `fail_cert_${contract.id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const trigName = `trg_${fnName}`;
  const certService = new CertificateService();

  try {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigName}" ON "certificates";`);
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION "${fnName}"() RETURNS trigger AS $$
      BEGIN
        IF NEW."contractId" = '${contract.id}' THEN
          RAISE EXCEPTION 'Forced deferred commit failure for certificate %', NEW."contractId";
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER "${trigName}"
      AFTER INSERT ON "certificates"
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW
      EXECUTE FUNCTION "${fnName}"();
    `);

    await assert.rejects(() => certService.generateForContract(contract.id, org.id));
  } finally {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigName}" ON "certificates";`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${fnName}"();`);
  }

  assert.equal(await prisma.certificate.count({ where: { contractId: contract.id } }), 0);
  await assert.rejects(() => storage.download(expectedKey));
});

test("AXS-025: two simultaneous generateForContract calls produce one Certificate row and matching stored file", async () => {
  const { org, user } = await seedOrgAndUser("concurrent-cert");
  const contract = await prisma.contract.create({
    data: {
      title: "Concurrent Cert Contract",
      organizationId: org.id,
      createdBy: user.id,
      source: "MANUAL",
      status: "COMPLETED",
      completedAt: new Date(),
    },
  });

  const certService = new CertificateService();
  const [c1, c2] = await Promise.all([
    certService.generateForContract(contract.id, org.id),
    certService.generateForContract(contract.id, org.id),
  ]);
  createdStorageKeys.push(c1.pdfKey);

  assert.equal(c1.id, c2.id);
  assert.equal(c1.serialNumber, c2.serialNumber);
  assert.equal(await prisma.certificate.count({ where: { contractId: contract.id } }), 1);

  const storedBytes = await storage.download(c1.pdfKey);
  const downloaded = await certService.download(contract.id, org.id);
  assert.equal(sha256(storedBytes), sha256(downloaded.buffer));
});
