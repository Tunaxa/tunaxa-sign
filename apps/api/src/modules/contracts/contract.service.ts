import prisma, { type Prisma } from "@axa-sign/database";
import {
  CONTRACT_EXPIRY_BATCH_SIZE,
  CONTRACT_EXPIRY_DEFAULT_DAYS,
  NotFoundError,
  BadRequestError,
  ConflictError,
  paginate,
  paginationMeta,
} from "@axa-sign/shared";
import { transitionContract, type CreateContractInput, type UpdateContractInput } from "@axa-sign/domain";
import { eventBus } from "@axa-sign/events";
import { emailQueue } from "@axa-sign/queue";
import { contractInvitationEmail } from "@axa-sign/notifications";
import { StorageClient } from "@axa-sign/storage";
import { AuditService } from "../audit/audit.service";
import {
  ACTION_PARTICIPANT_TYPES,
  assertContractNotExpired,
  assertSigningTurn,
  buildInvitations,
  createInvitationSession,
  revokeAllSessions,
  revokeUnsignedParticipantSessions,
  type Invitation,
  type InvitationParticipant,
} from "../signing/signing-session.helpers";

export {
  buildInvitations,
  type Invitation,
  type InvitationParticipant,
};

const storage = new StorageClient({
  endpoint: process.env.STORAGE_ENDPOINT || "localhost",
  port: Number(process.env.STORAGE_PORT) || 9000,
  bucket: process.env.STORAGE_BUCKET || "axa-sign",
  accessKey: process.env.STORAGE_ACCESS_KEY || "minioadmin",
  secretKey: process.env.STORAGE_SECRET_KEY || "minioadmin",
  useSSL: process.env.STORAGE_USE_SSL === "true",
});

const auditService = new AuditService();

export async function queueInvitationEmails(
  invitations: Invitation[],
  context: {
    organizationId: string;
    contractId: string;
    contractTitle: string;
    senderName: string;
    message?: string | null;
  },
  options?: { throwOnError?: boolean }
): Promise<void> {
  if (invitations.length === 0) return;

  const signingBaseUrl = process.env.SIGNING_URL || "http://localhost:5174";

  try {
    for (const invitation of invitations) {
      const signingUrl = `${signingBaseUrl}/session/${invitation.token}`;
      const { subject, html } = contractInvitationEmail({
        senderName: context.senderName,
        contractTitle: context.contractTitle,
        signingUrl,
        expiresAt: invitation.expiresAt,
        message: context.message,
      });

      const notification = await prisma.notification.create({
        data: {
          type: "CONTRACT_INVITATION",
          channel: "EMAIL",
          subject,
          body: html.replace(signingUrl, "[signing link]"),
          organizationId: context.organizationId,
          deliveries: {
            create: {
              recipientEmail: invitation.participant.email,
            },
          },
        },
        include: { deliveries: true },
      });

      await emailQueue.add(
        "send",
        {
          to: invitation.participant.email,
          subject,
          html,
          notificationId: notification.deliveries[0].id,
        },
        { attempts: 3 }
      );
    }
  } catch (error) {
    console.error(
      "[ContractService] Failed to queue invitation email:",
      error instanceof Error ? error.message : error
    );
    if (options?.throwOnError) {
      throw error;
    }
  }
}

export async function recordInvitationAudit(
  invitations: Invitation[],
  context: { organizationId: string; contractId: string; userId?: string },
  tx?: Prisma.TransactionClient
): Promise<void> {
  for (const invitation of invitations) {
    await auditService.recordEvent(
      {
        type: "participant.invited",
        organizationId: context.organizationId,
        contractId: context.contractId,
        userId: context.userId,
        data: {
          participantId: invitation.participant.id,
          signingOrder: invitation.participant.signingOrder,
        },
      },
      tx
    );
  }
}

export class ContractService {
  async create(organizationId: string, userId: string, input: CreateContractInput) {
    const contract = await prisma.contract.create({
      data: {
        title: input.title,
        source: input.source || "MANUAL",
        organizationId,
        createdBy: userId,
        expiresAt: input.expiresAt,
        message: input.message,
        templateId: input.templateId,
      },
    });

    await eventBus.emit({
      type: "contract.created",
      organizationId,
      contractId: contract.id,
      createdBy: userId,
      occurredAt: new Date(),
    });

    return contract;
  }

  async list(organizationId: string, query: { page?: number; limit?: number; status?: string }) {
    const { skip, take, page, limit } = paginate(query.page, query.limit);

    const where = { organizationId, ...(query.status ? { status: query.status as any } : {}) };

    const [data, total] = await Promise.all([
      prisma.contract.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: {
          participants: { select: { id: true, name: true, email: true, status: true } },
          creator: { select: { id: true, firstName: true, lastName: true, email: true } },
          _count: { select: { versions: true, signatures: true } },
        },
      }),
      prisma.contract.count({ where }),
    ]);

    return { data, pagination: paginationMeta(total, page, limit) };
  }

  async getById(organizationId: string, contractId: string) {
    const contract = await prisma.contract.findFirst({
      where: { id: contractId, organizationId },
      include: {
        participants: {
          orderBy: { signingOrder: "asc" },
          include: { signatures: true },
        },
        versions: { orderBy: { version: "desc" }, take: 1 },
        creator: { select: { id: true, firstName: true, lastName: true, email: true } },
        template: { select: { id: true, name: true } },
        certificates: true,
      },
    });

    if (!contract) throw new NotFoundError("Contract", contractId);
    return contract;
  }

  async update(organizationId: string, contractId: string, input: UpdateContractInput) {
    const contract = await this.getById(organizationId, contractId);

    if (contract.status !== "DRAFT") {
      throw new ConflictError("Can only update contracts in DRAFT status");
    }

    return prisma.contract.update({
      where: { id: contractId },
      data: input,
    });
  }

  async send(organizationId: string, contractId: string, userId: string) {
    const contract = await prisma.contract.findFirst({
      where: { id: contractId, organizationId },
      include: {
        participants: true,
        currentVersion: { include: { document: true } },
        creator: true,
      },
    });

    if (!contract) throw new NotFoundError("Contract", contractId);

    if (contract.status !== "DRAFT") {
      throw new ConflictError("Can only send contracts in DRAFT status");
    }

    const transition = transitionContract(contract.status, "SENT");
    if (!transition.valid) throw new ConflictError(transition.error!);

    if (
      !contract.currentVersionId ||
      !contract.currentVersion?.isCurrent ||
      !contract.currentVersion.document
    ) {
      throw new BadRequestError(
        "Contract must have a current document before it can be sent"
      );
    }

    const signers = contract.participants.filter((p) => p.type === "SIGNER");
    if (signers.length === 0) {
      throw new BadRequestError(
        "Contract must have at least one participant with type SIGNER before it can be sent"
      );
    }

    const stepParticipants = contract.participants
      .filter((p) => p.type === "SIGNER" || p.type === "APPROVER")
      .sort(
        (a, b) => a.signingOrder - b.signingOrder || a.id.localeCompare(b.id)
      );
    const firstOrder = stepParticipants[0].signingOrder;
    const firstGroup = stepParticipants.filter(
      (participant) => participant.signingOrder === firstOrder
    );
    const invitations = buildInvitations(firstGroup);

    const updated = await prisma.$transaction(async (tx) => {
      const sentAt = new Date();
      const defaultExpiresAt = new Date(
        sentAt.getTime() + CONTRACT_EXPIRY_DEFAULT_DAYS * 24 * 60 * 60 * 1000
      );
      const claimed = await tx.contract.updateMany({
        where: { id: contractId, organizationId, status: "DRAFT" },
        data: {
          status: "SENT",
          sentAt,
          ...(contract.expiresAt ? {} : { expiresAt: defaultExpiresAt }),
        },
      });

      if (claimed.count !== 1) {
        throw new ConflictError("Can only send contracts in DRAFT status");
      }

      for (const invitation of invitations) {
        await createInvitationSession(tx, invitation);
      }

      if (stepParticipants.length > 0) {
        await tx.signingStep.createMany({
          data: stepParticipants.map((participant, index) => ({
            contractId,
            participantId: participant.id,
            step: index + 1,
            type: participant.type === "APPROVER" ? "APPROVE" : "SIGN",
            status: "WAITING",
          })),
        });
      }

      await auditService.recordEvent(
        {
          type: "contract.sent",
          organizationId,
          contractId,
          userId,
          data: {
            participantIds: contract.participants.map((p) => p.id),
            signerCount: signers.length,
          },
        },
        tx
      );

      await recordInvitationAudit(
        invitations,
        { organizationId, contractId, userId },
        tx
      );

      return tx.contract.findUniqueOrThrow({ where: { id: contractId } });
    });

    await queueInvitationEmails(invitations, {
      organizationId,
      contractId,
      contractTitle: contract.title,
      senderName: `${contract.creator.firstName} ${contract.creator.lastName}`,
      message: contract.message,
    });

    await eventBus.emit({
      type: "contract.sent",
      organizationId,
      contractId,
      participantIds: contract.participants.map((p) => p.id),
      occurredAt: new Date(),
    });

    return updated;
  }

  async resendInvitation(
    organizationId: string,
    contractId: string,
    participantId: string,
    userId: string,
    ipAddress?: string
  ): Promise<{ participantId: string; expiresAt: Date }> {
    const existingContract = await prisma.contract.findFirst({
      where: { id: contractId, organizationId },
      include: { creator: true },
    });
    if (!existingContract) throw new NotFoundError("Contract", contractId);

    const existingParticipant = await prisma.participant.findFirst({
      where: { id: participantId, contractId },
    });
    if (!existingParticipant) {
      throw new NotFoundError("Participant", participantId);
    }

    const invitation = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "contracts" WHERE id = ${contractId} FOR UPDATE
      `;
      if (locked.length !== 1) {
        throw new NotFoundError("Contract", contractId);
      }

      const contract = await tx.contract.findFirst({
        where: { id: contractId, organizationId },
        select: { id: true, status: true, expiresAt: true, organizationId: true },
      });
      if (!contract) throw new NotFoundError("Contract", contractId);

      const participant = await tx.participant.findFirst({
        where: { id: participantId, contractId },
      });
      if (!participant) {
        throw new NotFoundError("Participant", participantId);
      }

      assertContractNotExpired(contract);

      if (!["SENT", "VIEWED", "IN_PROGRESS"].includes(contract.status)) {
        throw new ConflictError("Contract is not in a signable state");
      }

      if (
        !ACTION_PARTICIPANT_TYPES.includes(
          participant.type as "SIGNER" | "APPROVER"
        )
      ) {
        throw new ConflictError(
          "This participant type does not receive invitations"
        );
      }

      if (participant.status === "SIGNED") {
        throw new ConflictError("Participant has already signed");
      }

      if (participant.status === "DECLINED") {
        throw new ConflictError(
          "Participant has declined and cannot be reinvited"
        );
      }

      await assertSigningTurn(tx, contract.id, participant.signingOrder);

      await revokeUnsignedParticipantSessions(tx, contract.id, participant.id);

      const [nextInvitation] = buildInvitations([participant]);
      await createInvitationSession(tx, nextInvitation);

      await auditService.recordEvent(
        {
          type: "participant.invitation_resent",
          organizationId: contract.organizationId,
          contractId: contract.id,
          userId,
          ipAddress,
          data: {
            participantId: participant.id,
          },
        },
        tx
      );

      return nextInvitation;
    });

    await queueInvitationEmails(
      [invitation],
      {
        organizationId: existingContract.organizationId,
        contractId: existingContract.id,
        contractTitle: existingContract.title,
        senderName: `${existingContract.creator.firstName} ${existingContract.creator.lastName}`,
        message: existingContract.message,
      },
      { throwOnError: true }
    );

    return {
      participantId: invitation.participant.id,
      expiresAt: invitation.expiresAt,
    };
  }

  async cancel(
    organizationId: string,
    contractId: string,
    userId: string,
    reason: string,
    ipAddress?: string
  ) {
    const existing = await prisma.contract.findFirst({
      where: { id: contractId, organizationId },
      select: { id: true },
    });
    if (!existing) throw new NotFoundError("Contract", contractId);

    const committed = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "contracts" WHERE id = ${contractId} FOR UPDATE
      `;
      if (locked.length !== 1) {
        throw new NotFoundError("Contract", contractId);
      }

      const contract = await tx.contract.findFirst({
        where: { id: contractId, organizationId },
      });
      if (!contract) throw new NotFoundError("Contract", contractId);

      if (contract.status === "CANCELLED") {
        return { contract, shouldEmit: false };
      }

      const transition = transitionContract(contract.status, "CANCELLED");
      if (!transition.valid) throw new ConflictError(transition.error!);

      const now = new Date();
      const updated = await tx.contract.update({
        where: { id: contract.id },
        data: { status: "CANCELLED", cancelledAt: now },
      });

      await revokeAllSessions(tx, contract.id);

      await tx.signingStep.updateMany({
        where: {
          contractId: contract.id,
          status: { in: ["PENDING", "WAITING", "IN_PROGRESS"] },
        },
        data: { status: "SKIPPED", completedAt: now },
      });

      await auditService.recordEvent(
        {
          type: "contract.cancelled",
          organizationId: contract.organizationId,
          contractId: contract.id,
          userId,
          ipAddress,
          data: { reason },
        },
        tx
      );

      return { contract: updated, shouldEmit: true };
    });

    if (committed.shouldEmit) {
      await eventBus.emit({
        type: "contract.cancelled",
        organizationId,
        contractId,
        cancelledBy: userId,
        reason,
        occurredAt: committed.contract.cancelledAt!,
      });
    }

    return committed.contract;
  }

  async complete(organizationId: string, contractId: string) {
    const contract = await this.getById(organizationId, contractId);

    const transition = transitionContract(contract.status, "COMPLETED");
    if (!transition.valid) throw new ConflictError(transition.error!);

    const updated = await prisma.contract.update({
      where: { id: contractId },
      data: { status: "COMPLETED", completedAt: new Date() },
    });

    await eventBus.emit({
      type: "contract.completed",
      organizationId,
      contractId,
      participantIds: contract.participants.map((p) => p.id),
      documentId: contract.versions[0]?.documentId || "",
      occurredAt: new Date(),
    });

    return updated;
  }

  async delete(organizationId: string, contractId: string) {
    const contract = await this.getById(organizationId, contractId);

    if (contract.status !== "DRAFT") {
      throw new ConflictError("Can only delete contracts in DRAFT status");
    }

    await prisma.contract.delete({ where: { id: contractId } });
  }

  async download(organizationId: string, contractId: string) {
    const contract = await prisma.contract.findFirst({
      where: { id: contractId, organizationId },
      select: { title: true, currentVersionId: true },
    });
    if (!contract) throw new NotFoundError("Contract", contractId);
    if (!contract.currentVersionId) {
      throw new NotFoundError("Document for contract", contractId);
    }

    const version = await prisma.contractVersion.findFirst({
      where: { contractId, isCurrent: true },
      include: { document: true },
    });
    if (!version?.document) throw new NotFoundError("Document for contract", contractId);

    const buffer = await storage.download(version.document.storageKey);
    return { buffer, title: contract.title };
  }

  async expireDueContracts(limit: number = CONTRACT_EXPIRY_BATCH_SIZE): Promise<{ expired: number }> {
    const now = new Date();
    const candidates = await prisma.contract.findMany({
      where: {
        status: { in: ["SENT", "VIEWED", "IN_PROGRESS"] },
        expiresAt: { lte: now },
      },
      orderBy: { expiresAt: "asc" },
      take: limit,
      select: { id: true },
    });

    let expiredCount = 0;

    for (const candidate of candidates) {
      const expired = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "contracts" WHERE id = ${candidate.id} FOR UPDATE
        `;
        if (locked.length !== 1) return null;

        const contract = await tx.contract.findUnique({
          where: { id: candidate.id },
          select: { id: true, status: true, expiresAt: true, organizationId: true },
        });
        if (!contract) return null;

        const currentTime = new Date();
        if (
          !["SENT", "VIEWED", "IN_PROGRESS"].includes(contract.status) ||
          !contract.expiresAt ||
          contract.expiresAt > currentTime
        ) {
          return null;
        }

        const transition = transitionContract(contract.status, "EXPIRED");
        if (!transition.valid) return null;

        await tx.contract.update({
          where: { id: contract.id },
          data: { status: "EXPIRED" },
        });

        await revokeAllSessions(tx, contract.id);

        await tx.signingStep.updateMany({
          where: {
            contractId: contract.id,
            status: { in: ["PENDING", "WAITING", "IN_PROGRESS"] },
          },
          data: { status: "SKIPPED", completedAt: currentTime },
        });

        await auditService.recordEvent(
          {
            type: "contract.expired",
            organizationId: contract.organizationId,
            contractId: contract.id,
          },
          tx
        );

        return { id: contract.id, organizationId: contract.organizationId, occurredAt: currentTime };
      });

      if (expired) {
        expiredCount += 1;
        await eventBus.emit({
          type: "contract.expired",
          organizationId: expired.organizationId,
          contractId: expired.id,
          occurredAt: expired.occurredAt,
        });
      }
    }

    return { expired: expiredCount };
  }
}
