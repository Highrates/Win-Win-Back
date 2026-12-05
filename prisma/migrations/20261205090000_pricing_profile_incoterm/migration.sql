CREATE TYPE "PricingIncoterm" AS ENUM ('EXW', 'FCA', 'DDP');

ALTER TABLE "PricingProfile"
  ADD COLUMN "incoterm" "PricingIncoterm" NOT NULL DEFAULT 'DDP';

DROP INDEX IF EXISTS "PricingProfile_market_default_idx";

CREATE UNIQUE INDEX "PricingProfile_market_incoterm_default_idx"
  ON "PricingProfile" ("market", "incoterm")
  WHERE "isDefault" = true;
