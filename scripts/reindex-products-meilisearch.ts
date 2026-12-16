/**
 * Полная переиндексация карточек товаров в Meilisearch (индекс `products`).
 * Запуск из каталога backend:
 *   npx ts-node --compiler-options '{"module":"CommonJS"}' scripts/reindex-products-meilisearch.ts
 */
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { PrismaClient } from '@prisma/client';
import { MeiliSearch } from 'meilisearch';
import {
  buildProductSearchDocument,
  collectBrandMaterialIdsFromElements,
  collectProductCategoryIds,
  collectSizeLabelsFromModifications,
  minExwCnyFromVariantCosts,
  priceToNumber,
  type ProductVariantSearchIndexRow,
} from '../src/meilisearch/product-search-doc';
import { applyProductIndexSearchSettings } from '../src/meilisearch/product-index-settings';

const PRODUCTS_INDEX = 'products';
const BATCH = 400;

function tryLoadEnvFile(file: string) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

tryLoadEnvFile(resolve(__dirname, '../.env'));
tryLoadEnvFile(resolve(process.cwd(), '.env'));
tryLoadEnvFile(resolve(process.cwd(), 'backend/.env'));

function meiliEnabled(): boolean {
  const v = process.env.MEILISEARCH_ENABLED?.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

async function main() {
  if (!meiliEnabled()) {
    console.error('Задайте MEILISEARCH_ENABLED=true и перезапустите скрипт.');
    process.exit(1);
  }
  const host = process.env.MEILISEARCH_HOST?.trim() || 'http://localhost:7700';
  const apiKey = process.env.MEILISEARCH_API_KEY;
  const client = new MeiliSearch({
    host,
    ...(apiKey ? { apiKey } : {}),
  });
  const index = client.index(PRODUCTS_INDEX);
  const prisma = new PrismaClient();

  try {
    await applyProductIndexSearchSettings(index);
    await index.deleteAllDocuments();

    const rows = await prisma.product.findMany({
      select: {
        id: true,
        slug: true,
        name: true,
        shortDescription: true,
        categoryId: true,
        brandId: true,
        isActive: true,
        updatedAt: true,
        category: { select: { name: true } },
        productCategories: { select: { categoryId: true } },
        brand: { select: { name: true, exwMarkupPct: true } },
        images: {
          take: 6,
          orderBy: { sortOrder: 'asc' },
          select: { url: true },
        },
        variants: {
          where: { isActive: true },
          select: { price: true, costPriceCny: true, model3dUrl: true, drawingUrl: true },
        },
        modifications: { select: { name: true } },
        elements: {
          select: {
            availabilities: {
              select: {
                brandMaterialColor: { select: { brandMaterialId: true } },
              },
            },
          },
        },
        casesLinkedCount: true,
        qaMessageCountPublic: true,
        likesUserCount: true,
        likesAdminBoost: true,
        catalogTags: { select: { tagId: true } },
      },
    });

    const flat: Record<string, unknown>[] = [];
    for (const row of rows) {
      const categoryIds = collectProductCategoryIds(row.categoryId, row.productCategories);
      const shared = row.images.map((i) => ({ url: i.url }));
      const prices = row.variants.map((v) => priceToNumber(v.price)).filter((n) => n > 0);
      const priceMin = prices.length ? Math.min(...prices) : 0;
      const priceMax = prices.length ? Math.max(...prices) : 0;
      const brandMarkup = priceToNumber(row.brand?.exwMarkupPct);
      const exwCnyMin = minExwCnyFromVariantCosts(row.variants, brandMarkup);
      const r: ProductVariantSearchIndexRow = {
        id: row.id,
        productId: row.id,
        slug: row.slug,
        name: row.name,
        shortDescription: row.shortDescription,
        categoryId: row.categoryId,
        categoryIds,
        brandId: row.brandId,
        isActive: row.isActive,
        updatedAt: row.updatedAt,
        category: row.category,
        brand: row.brand ? { name: row.brand.name } : null,
        sortPrice: priceMin,
        priceMin,
        priceMax,
        exwCnyMin,
        images: shared,
        casesLinkedCount: row.casesLinkedCount,
        qaMessageCountPublic: row.qaMessageCountPublic,
        likesUserCount: row.likesUserCount,
        likesAdminBoost: row.likesAdminBoost,
        catalogTagIds: row.catalogTags.map((t) => t.tagId),
        sizeLabels: collectSizeLabelsFromModifications(row.modifications),
        brandMaterialIds: collectBrandMaterialIdsFromElements(row.elements),
        hasModel3d: row.variants.some((v) => Boolean(v.model3dUrl?.trim())),
        hasDrawing: row.variants.some((v) => Boolean(v.drawingUrl?.trim())),
      };
      flat.push(buildProductSearchDocument(r));
    }

    let indexed = 0;
    for (let i = 0; i < flat.length; i += BATCH) {
      const chunk = flat.slice(i, i + BATCH);
      await index.addDocuments(chunk, { primaryKey: 'id' });
      indexed += chunk.length;
    }
    console.log(`Готово: в индекс загружено ${indexed} документов (товаров).`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
