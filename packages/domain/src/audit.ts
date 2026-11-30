import { sha256 } from "@axa-sign/shared";

export interface AuditEventInput {
  type: string;
  data?: Record<string, unknown>;
  organizationId: string;
  contractId?: string;
  userId?: string;
  ipAddress?: string;
  userAgent?: string;
}

function canonicalize(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalize(source[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function buildAuditEventData(event: AuditEventInput) {
  return {
    type: event.type,
    data: JSON.parse(JSON.stringify(event.data || {})),
    organizationId: event.organizationId,
    contractId: event.contractId,
    userId: event.userId,
    ipAddress: event.ipAddress,
    userAgent: event.userAgent,
  };
}

export function computeAuditEventHash(
  event: AuditEventInput,
  previousHash?: string | null
): string {
  return sha256(canonicalJsonStringify(buildAuditEventData(event)) + (previousHash || ""));
}

export interface AuditEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
  hash: string;
  previousHash?: string;
  ipAddress?: string;
  userAgent?: string;
  organizationId: string;
  contractId?: string;
  userId?: string;
  createdAt: Date;
}

export interface AuditTrail {
  events: AuditEvent[];
  isValid: boolean;
  brokenAt?: number;
}

export function verifyAuditChain(events: AuditEvent[]): AuditTrail {
  for (let i = 0; i < events.length; i++) {
    const expectedHash = computeAuditEventHash(events[i], events[i].previousHash);
    if (events[i].hash !== expectedHash) {
      return {
        events,
        isValid: false,
        brokenAt: i,
      };
    }
    if (i > 0 && events[i].previousHash !== events[i - 1].hash) {
      return {
        events,
        isValid: false,
        brokenAt: i,
      };
    }
  }
  return { events, isValid: true };
}
