-- Drop per-variant EXW markup; storefront/KP use PricingProfile EXW markupPct.
ALTER TABLE "ProductVariant" DROP COLUMN IF EXISTS "exwMarkupPct";
