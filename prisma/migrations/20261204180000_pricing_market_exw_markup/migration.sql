-- CreateEnum
CREATE TYPE "PricingMarket" AS ENUM ('RU', 'UZ', 'KZ', 'BY');

-- AlterTable
ALTER TABLE "PricingProfile" ADD COLUMN "market" "PricingMarket" NOT NULL DEFAULT 'RU';

-- AlterTable
ALTER TABLE "ProductVariant" ADD COLUMN "exwMarkupPct" DECIMAL(10,4) NOT NULL DEFAULT 0;
