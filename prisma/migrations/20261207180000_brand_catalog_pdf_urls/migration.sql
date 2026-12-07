-- Несколько PDF-каталогов бренда (JSON-массив URL).
ALTER TABLE "Brand" ADD COLUMN IF NOT EXISTS "catalogPdfUrls" JSONB;

-- Перенос одиночного catalogPdfUrl в массив.
UPDATE "Brand"
SET "catalogPdfUrls" = jsonb_build_array("catalogPdfUrl")
WHERE "catalogPdfUrl" IS NOT NULL
  AND btrim("catalogPdfUrl") <> ''
  AND ("catalogPdfUrls" IS NULL OR "catalogPdfUrls" = 'null'::jsonb OR "catalogPdfUrls" = '[]'::jsonb);
