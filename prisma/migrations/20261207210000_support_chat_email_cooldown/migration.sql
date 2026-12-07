-- Durable email notify cooldown for SUPPORT (multi-instance safe)

ALTER TABLE "ChatConversation"
  ADD COLUMN IF NOT EXISTS "supportEmailStaffNotifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "supportEmailCustomerNotifiedAt" TIMESTAMP(3);
