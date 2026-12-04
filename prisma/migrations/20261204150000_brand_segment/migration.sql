-- Существующие бренды помечаются премиумом; новые по умолчанию STANDARD.
CREATE TYPE "BrandSegment" AS ENUM ('PREMIUM', 'STANDARD');

ALTER TABLE "Brand" ADD COLUMN "segment" "BrandSegment" NOT NULL DEFAULT 'PREMIUM';

ALTER TABLE "Brand" ALTER COLUMN "segment" SET DEFAULT 'STANDARD';
