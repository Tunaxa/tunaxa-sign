import prisma, { type Prisma } from "@axa-sign/database";
import {
  ConflictError,
  ContractExpiredError,
  SIGNING_SESSION_EXPIRY_HOURS,
  generateToken,
  hashToken,
} from "@axa-sign/shared";

export function assertContractNotExpired(contract: {
  status: string;
  expiresAt: Date | null;
}) {
  if (
    contract.status === "EXPIRED" ||
    (contract.expiresAt !== null && contract.expiresAt <= new Date())
  ) {
    throw new ContractExpiredError();
  }
}

export const ACTION_PARTICIPANT_TYPES: Array<"SIGNER" | "APPROVER"> = [
  "SIGNER",
  "APPROVER",
];

export interface InvitationParticipant {
  id: string;
  name: string;
  email: string;
  type: string;
  signingOrder: number;
}

export interface Invitation {
  participant: InvitationParticipant;
  token: string;
  expiresAt: Date;
}

export function buildInvitations(
  participants: InvitationParticipant[]
): Invitation[] {
  const expiresAt = new Date(
    Date.now() + SIGNING_SESSION_EXPIRY_HOURS * 60 * 60 * 1000
  );
  return participants.map((participant) => ({
    participant,
    token: generateToken(32),
    expiresAt,
  }));
}

export async function createInvitationSession(
  tx: Prisma.TransactionClient,
  invitation: Invitation
) {
  return tx.signingSession.create({
    data: {
      participantId: invitation.participant.id,
      tokenHash: hashToken(invitation.token),
      expiresAt: invitation.expiresAt,
    },
  });
}

export async function assertSigningTurn(
  client: Prisma.TransactionClient | typeof prisma,
  contractId: string,
  signingOrder: number
) {
  const earlierSigner = await client.participant.findFirst({
    where: {
      contractId,
      type: { in: ACTION_PARTICIPANT_TYPES },
      signingOrder: { lt: signingOrder },
      status: { not: "SIGNED" },
    },
    select: { id: true },
  });

  if (earlierSigner) {
    throw new ConflictError("It is not your turn to sign yet");
  }
}

export async function revokeUnsignedParticipantSessions(
  client: Prisma.TransactionClient,
  contractId: string,
  participantId?: string
) {
  const now = new Date();
  await client.signingSession.updateMany({
    where: {
      completedAt: null,
      expiresAt: { gt: now },
      ...(participantId ? { participantId } : {}),
      participant: {
        contractId,
        status: { not: "SIGNED" },
      },
    },
    data: { expiresAt: now },
  });
}

export async function revokeAllSessions(
  client: Prisma.TransactionClient,
  contractId: string
) {
  const now = new Date();
  await client.signingSession.updateMany({
    where: {
      expiresAt: { gt: now },
      participant: { contractId },
    },
    data: { expiresAt: now },
  });
}
