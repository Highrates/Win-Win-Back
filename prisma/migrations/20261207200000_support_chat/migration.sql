-- Support site chat (ChatConversationKind.SUPPORT) + guest author fields

CREATE TYPE "ChatConversationStatus" AS ENUM ('OPEN', 'CLOSED');

ALTER TYPE "ChatConversationKind" ADD VALUE IF NOT EXISTS 'SUPPORT';

ALTER TABLE "ChatConversation"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "visitorId" TEXT,
  ADD COLUMN IF NOT EXISTS "contactName" TEXT,
  ADD COLUMN IF NOT EXISTS "contactEmail" TEXT,
  ADD COLUMN IF NOT EXISTS "contactPhone" TEXT,
  ADD COLUMN IF NOT EXISTS "status" "ChatConversationStatus" NOT NULL DEFAULT 'OPEN',
  ADD COLUMN IF NOT EXISTS "assigneeStaffUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "lastMessageAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastCustomerMessageAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "visitorLastReadAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "pageUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "pageTitle" TEXT;

ALTER TABLE "ChatMessage"
  ALTER COLUMN "authorUserId" DROP NOT NULL;

ALTER TABLE "ChatMessage"
  ADD COLUMN IF NOT EXISTS "authorVisitorId" TEXT;

CREATE INDEX IF NOT EXISTS "ChatConversation_kind_status_lastMessageAt_idx"
  ON "ChatConversation"("kind", "status", "lastMessageAt" DESC);

CREATE INDEX IF NOT EXISTS "ChatConversation_visitorId_kind_status_idx"
  ON "ChatConversation"("visitorId", "kind", "status");

CREATE INDEX IF NOT EXISTS "ChatConversation_userId_kind_status_idx"
  ON "ChatConversation"("userId", "kind", "status");

CREATE INDEX IF NOT EXISTS "ChatConversation_assigneeStaffUserId_kind_status_idx"
  ON "ChatConversation"("assigneeStaffUserId", "kind", "status");

CREATE INDEX IF NOT EXISTS "ChatMessage_authorVisitorId_idx"
  ON "ChatMessage"("authorVisitorId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ChatConversation_userId_fkey'
  ) THEN
    ALTER TABLE "ChatConversation"
      ADD CONSTRAINT "ChatConversation_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ChatConversation_assigneeStaffUserId_fkey'
  ) THEN
    ALTER TABLE "ChatConversation"
      ADD CONSTRAINT "ChatConversation_assigneeStaffUserId_fkey"
      FOREIGN KEY ("assigneeStaffUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
