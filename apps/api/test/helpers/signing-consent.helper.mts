import type { SigningService } from "../../src/modules/signing/signing.service.js";

/**
 * Shared test helper for AXS-020: records electronic signature consent
 * for a signing session before calling `SigningService.sign()`.
 */
export async function acceptSigningConsent(
  signing: SigningService,
  token: string,
  ipAddress = "127.0.0.1",
  userAgent = "test-agent/1.0"
) {
  return signing.recordConsent(token, ipAddress, userAgent);
}
