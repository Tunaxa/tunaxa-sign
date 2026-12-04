import prisma, { type Prisma } from "@axa-sign/database";
import {
  CERTIFICATE_TRANSACTION_TIMEOUT_MS,
  NotFoundError,
  ConflictError,
  generateId,
} from "@axa-sign/shared";
import {
  generateCertificate,
  type CertificateOptions,
  type CertificateParticipantData,
} from "@axa-sign/pdf";
import { StorageClient, STORAGE_FOLDERS } from "@axa-sign/storage";
import { eventBus } from "@axa-sign/events";

const storage = new StorageClient({
  endpoint: process.env.STORAGE_ENDPOINT || "localhost",
  port: Number(process.env.STORAGE_PORT) || 9000,
  bucket: process.env.STORAGE_BUCKET || "axa-sign",
  accessKey: process.env.STORAGE_ACCESS_KEY || "minioadmin",
  secretKey: process.env.STORAGE_SECRET_KEY || "minioadmin",
  useSSL: process.env.STORAGE_USE_SSL === "true",
});

const CERT_ISSUER = "AXA Sign (Tunaxa)";

export class CertificateService {
  /**
   * Assembles the plain, unsanitized certificate data object from stored DB records.
   */
  async assembleCertificateData(
    contractId: string,
    organizationId: string,
    client: Prisma.TransactionClient | typeof prisma = prisma,
    options: { serialNumber?: string; generatedAt?: Date } = {}
  ): Promise<CertificateOptions> {
    const contract = await client.contract.findFirst({
      where: { id: contractId, organizationId },
      include: {
        participants: {
          where: { status: "SIGNED" },
          orderBy: [{ signingOrder: "asc" }, { signedAt: "asc" }],
          include: {
            signingSessions: {
              where: { completedAt: { not: null } },
              orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
              take: 1,
            },
            signatures: {
              orderBy: { createdAt: "desc" },
              take: 1,
              include: { evidence: true },
            },
          },
        },
        versions: {
          orderBy: { version: "asc" },
        },
      },
    });

    if (!contract) throw new NotFoundError("Contract", contractId);
    if (contract.status !== "COMPLETED") {
      throw new ConflictError("Certificate can only be generated for completed contracts");
    }

    const currentVersion =
      contract.versions.find((v) => v.isCurrent) ??
      contract.versions[contract.versions.length - 1];

    // Original document = the version that was current when the contract was sent.
    // The earliest signer's SignatureEvidence.documentHashBefore records that exact
    // version's SHA-256; if no signatures exist, currentVersion is unchanged since send.
    const firstEvidenceHash = contract.participants
      .map((p) => p.signatures[0]?.evidence?.documentHashBefore)
      .find((hash): hash is string => Boolean(hash));

    const originalVersion = firstEvidenceHash
      ? contract.versions.find((v) => v.sha256 === firstEvidenceHash)
      : currentVersion;
    const originalDocumentHash =
      originalVersion?.sha256 ?? firstEvidenceHash ?? "Not recorded";

    const participants: CertificateParticipantData[] = contract.participants.map((p) => {
      const completingSession = p.signingSessions[0];
      const signature = p.signatures[0];
      const evidence = signature?.evidence;

      return {
        name: p.name,
        email: p.email,
        role: p.role || p.type,
        signatureType: signature?.type ?? null,
        ipAddress: evidence?.ipAddress ?? completingSession?.ipAddress ?? null,
        userAgent: evidence?.userAgent ?? completingSession?.userAgent ?? null,
        authenticationMethod: evidence?.authenticationMethod ?? null,
        consentAcceptedAt: completingSession?.consentAcceptedAt ?? null,
        authenticatedAt: completingSession?.authenticatedAt ?? null,
        viewedAt: completingSession?.viewedAt ?? null,
        signedAt: p.signedAt ?? null,
      };
    });

    return {
      contractTitle: contract.title,
      contractId: contract.id,
      originalDocumentHash,
      finalDocumentHash: currentVersion?.sha256 ?? "Not recorded",
      generatedAt: options.generatedAt ?? new Date(),
      completedAt: contract.completedAt ?? null,
      participants,
      serialNumber: options.serialNumber ?? `AXA-${generateId("cert").slice(0, 20)}`,
      issuer: CERT_ISSUER,
    };
  }

  /**
   * Generates (or returns existing) completion certificate PDF for a completed contract.
   */
  async generateForContract(contractId: string, organizationId: string) {
    const precheck = await prisma.contract.findFirst({
      where: { id: contractId, organizationId },
      select: { id: true, status: true },
    });
    if (!precheck) throw new NotFoundError("Contract", contractId);
    if (precheck.status !== "COMPLETED") {
      throw new ConflictError("Certificate can only be generated for completed contracts");
    }

    const certKey = `${STORAGE_FOLDERS.CERTIFICATES}/${organizationId}/${contractId}/certificate.pdf`;
    let uploaded = false;

    try {
      const committed = await prisma.$transaction(
        async (tx) => {
          const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "contracts" WHERE id = ${contractId} FOR UPDATE
        `;
          if (locked.length !== 1) throw new NotFoundError("Contract", contractId);

          const contract = await tx.contract.findFirst({
            where: { id: contractId, organizationId },
            select: { id: true, status: true, completedAt: true },
          });
          if (!contract) throw new NotFoundError("Contract", contractId);
          if (contract.status !== "COMPLETED") {
            throw new ConflictError("Certificate can only be generated for completed contracts");
          }

          const existing = await tx.certificate.findFirst({
            where: { contractId },
            orderBy: { createdAt: "asc" },
          });
          if (existing) {
            return { certificate: existing, created: false };
          }

          const data = await this.assembleCertificateData(contractId, organizationId, tx);
          const certPdf = await generateCertificate(data);

          await storage.upload(certKey, certPdf, "application/pdf");
          uploaded = true;

          const certificate = await tx.certificate.create({
            data: {
              contractId,
              serialNumber: data.serialNumber,
              subject: data.contractTitle,
              issuer: CERT_ISSUER,
              validFrom: contract.completedAt || new Date(),
              validTo: new Date(Date.now() + 365 * 24 * 3600 * 1000),
              pdfKey: certKey,
            },
          });

          return { certificate, created: true };
        },
        { timeout: CERTIFICATE_TRANSACTION_TIMEOUT_MS }
      );

      if (committed.created) {
        await eventBus.emit({
          type: "certificate.generated",
          organizationId,
          contractId,
          certificateId: committed.certificate.id,
          occurredAt: new Date(),
        });
      }

      return committed.certificate;
    } catch (error) {
      if (uploaded) {
        await storage.delete(certKey).catch(() => undefined);
      }
      throw error;
    }
  }

  async download(contractId: string, organizationId: string) {
    const certificate = await prisma.certificate.findFirst({
      where: { contractId, contract: { organizationId } },
    });
    if (!certificate) throw new NotFoundError("Certificate", contractId);

    const buffer = await storage.download(certificate.pdfKey);
    return { buffer, certificate };
  }
}
