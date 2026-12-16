-- EXW-наценка переезжает на бренд; EXW-профили оставляют курсы/категории.
-- FCA-профили сводим к EXW (создание FCA в админке отключено).

ALTER TABLE "Brand"
  ADD COLUMN IF NOT EXISTS "exwMarkupPct" DECIMAL(10,4) NOT NULL DEFAULT 0;

-- Существующие EXW-наценки обнуляем — задаются вручную на бренде.
UPDATE "PricingProfile"
SET "markupPct" = 0
WHERE "incoterm" = 'EXW';

-- FCA → EXW: снимаем isDefault, чтобы не конфликтовать с уже существующим EXW-default.
UPDATE "PricingProfile"
SET "isDefault" = false
WHERE "incoterm" = 'FCA';

UPDATE "PricingProfile"
SET "incoterm" = 'EXW',
    "markupPct" = 0
WHERE "incoterm" = 'FCA';
