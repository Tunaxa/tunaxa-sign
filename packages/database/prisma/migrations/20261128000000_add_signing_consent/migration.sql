-- AXS-020: Add legal consent fields to signing_sessions
ALTER TABLE "signing_sessions"
  ADD COLUMN IF NOT EXISTS "consentAcceptedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "consentIp" TEXT,
  ADD COLUMN IF NOT EXISTS "consentUserAgent" TEXT;
