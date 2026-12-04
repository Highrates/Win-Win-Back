CREATE TYPE "SourcingRequestKind" AS ENUM ('SELECTION', 'DDP_QUOTE');

ALTER TABLE "SourcingRequest"
  ADD COLUMN "kind" "SourcingRequestKind" NOT NULL DEFAULT 'SELECTION',
  ADD COLUMN "market" "PricingMarket",
  ADD COLUMN "productId" TEXT,
  ADD COLUMN "variantId" TEXT;

ALTER TABLE "SourcingRequest"
  ADD CONSTRAINT "SourcingRequest_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SourcingRequest"
  ADD CONSTRAINT "SourcingRequest_variantId_fkey"
  FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "SourcingRequest_productId_idx" ON "SourcingRequest"("productId");
CREATE INDEX "SourcingRequest_kind_createdAt_idx" ON "SourcingRequest"("kind", "createdAt");

-- Один основной профиль на страну, а не один на всю таблицу.
DROP INDEX "PricingProfile_single_default_idx";
CREATE UNIQUE INDEX "PricingProfile_market_default_idx"
  ON "PricingProfile" ("market")
  WHERE "isDefault" = true;

-- Стартовые профили DDP для УЗ, КЗ и РБ: формула Москвы в местной валюте.
-- Курс юаня — ориентир, проценты и контейнер копируются с основного профиля РФ,
-- фиксированные суммы в местной валюте масштабируются тем же отношением курсов.
-- Логистика в долларах остаётся в долларах: её умножает уже пересчитанный курс доллара.
INSERT INTO "PricingProfile" (
  "id", "market", "name", "sortOrder", "isDefault", "containerType",
  "containerMaxWeightKg", "containerMaxVolumeM3",
  "cnyRate", "usdRate", "eurRate",
  "transferCommissionPct", "customsAdValoremPct", "customsWeightPct", "vatPct", "markupPct",
  "agentRub", "warehousePortUsd", "fobUsd", "portMskRub", "extraLogisticsRub",
  "createdAt", "updatedAt"
)
SELECT
  v.id,
  v.market::"PricingMarket",
  v.name,
  0,
  true,
  src."containerType",
  src."containerMaxWeightKg",
  src."containerMaxVolumeM3",
  v.cny,
  src."usdRate" * (v.cny / src."cnyRate"),
  src."eurRate" * (v.cny / src."cnyRate"),
  src."transferCommissionPct",
  src."customsAdValoremPct",
  src."customsWeightPct",
  src."vatPct",
  src."markupPct",
  src."agentRub" * (v.cny / src."cnyRate"),
  src."warehousePortUsd",
  src."fobUsd",
  src."portMskRub" * (v.cny / src."cnyRate"),
  src."extraLogisticsRub" * (v.cny / src."cnyRate"),
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "PricingProfile" src
CROSS JOIN (
  VALUES
    ('ddpuzdefaultprofile00001', 'UZ', 'DDP Ташкент', 1600::numeric),
    ('ddpkzdefaultprofile00001', 'KZ', 'DDP Алматы', 70::numeric),
    ('ddpbydefaultprofile00001', 'BY', 'DDP Минск', 0.45::numeric)
) AS v(id, market, name, cny)
WHERE src."market" = 'RU'
  AND src."isDefault" = true
  AND src."cnyRate" > 0
  AND NOT EXISTS (
    SELECT 1 FROM "PricingProfile" existing
    WHERE existing."market" = v.market::"PricingMarket" AND existing."isDefault" = true
  );

INSERT INTO "PricingProfileCategory" ("profileId", "categoryId")
SELECT v.id, c."categoryId"
FROM "PricingProfileCategory" c
JOIN "PricingProfile" src ON src."id" = c."profileId"
CROSS JOIN (
  VALUES
    ('ddpuzdefaultprofile00001', 'UZ'),
    ('ddpkzdefaultprofile00001', 'KZ'),
    ('ddpbydefaultprofile00001', 'BY')
) AS v(id, market)
WHERE src."market" = 'RU'
  AND src."isDefault" = true
  AND EXISTS (SELECT 1 FROM "PricingProfile" p WHERE p."id" = v.id);
