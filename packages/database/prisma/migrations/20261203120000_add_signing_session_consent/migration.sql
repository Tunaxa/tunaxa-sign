-- AlterTable
ALTER TABLE "signing_sessions" ADD COLUMN "consentAcceptedAt" TIMESTAMP(3),
ADD COLUMN "consentIp" TEXT,
ADD COLUMN "consentUserAgent" TEXT;