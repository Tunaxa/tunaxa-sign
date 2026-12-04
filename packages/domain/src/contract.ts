import { z } from "zod";
import { CONTRACT_MESSAGE_MAX_LENGTH } from "@axa-sign/shared";

export const ContractStatus = z.enum([
  "DRAFT",
  "PREPARING",
  "SENT",
  "VIEWED",
  "IN_PROGRESS",
  "COMPLETED",
  "DECLINED",
  "EXPIRED",
  "CANCELLED",
]);
export type ContractStatus = z.infer<typeof ContractStatus>;

export const ContractSource = z.enum(["MANUAL", "TEMPLATE", "CRM", "API", "IMPORT"]);
export type ContractSource = z.infer<typeof ContractSource>;

export interface Contract {
  id: string;
  organizationId: string;
  title: string;
  status: ContractStatus;
  source: ContractSource;
  templateId?: string;
  currentVersionId?: string;
  createdBy: string;
  expiresAt?: Date;
  createdAt: Date;
  sentAt?: Date;
  viewedAt?: Date;
  completedAt?: Date;
  cancelledAt?: Date;
}

export interface ContractVersion {
  id: string;
  contractId: string;
  version: number;
  documentId: string;
  sha256: string;
  isCurrent: boolean;
  createdAt: Date;
  createdBy: string;
}

// ─── State Machine ────────────────────────────────────

const TRANSITIONS: Record<ContractStatus, ContractStatus[]> = {
  DRAFT: ["PREPARING", "SENT", "CANCELLED"],
  PREPARING: ["SENT", "CANCELLED"],
  SENT: ["VIEWED", "IN_PROGRESS", "DECLINED", "EXPIRED", "CANCELLED"],
  VIEWED: ["IN_PROGRESS", "DECLINED", "EXPIRED", "CANCELLED"],
  IN_PROGRESS: ["COMPLETED", "DECLINED", "EXPIRED", "CANCELLED"],
  COMPLETED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELLED: [],
};

export function canTransition(from: ContractStatus, to: ContractStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalContractStatus(status: ContractStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export function transitionContract(
  current: ContractStatus,
  next: ContractStatus
): { valid: boolean; error?: string } {
  if (!canTransition(current, next)) {
    return {
      valid: false,
      error: `Cannot transition from '${current}' to '${next}'`,
    };
  }
  return { valid: true };
}

// ─── Zod Schemas ──────────────────────────────────────

const futureDateSchema = z.coerce
  .date()
  .refine((date) => date.getTime() > Date.now(), {
    message: "expiresAt must be in the future",
  });

export const CreateContractSchema = z.object({
  title: z.string().min(1).max(255),
  templateId: z.string().optional(),
  source: ContractSource.default("MANUAL"),
  expiresAt: futureDateSchema.optional(),
  message: z.string().max(CONTRACT_MESSAGE_MAX_LENGTH).optional(),
});

export const UpdateContractSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  expiresAt: futureDateSchema.optional(),
  message: z.string().max(CONTRACT_MESSAGE_MAX_LENGTH).nullable().optional(),
});

export type CreateContractInput = z.infer<typeof CreateContractSchema>;
export type UpdateContractInput = z.infer<typeof UpdateContractSchema>;
