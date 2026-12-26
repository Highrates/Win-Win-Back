import { describe, expect, it, vi } from 'vitest';
import { CatalogService } from './catalog.service';

describe('CatalogService.listPublicCollectionsAndSets', () => {
  it('returns all published product collections, including homepage collections', async () => {
    const product = {
      id: 'p1',
      slug: 'product',
      name: 'Product',
      casesLinkedCount: 0,
      qaMessageCountPublic: 0,
      likesUserCount: 0,
      likesAdminBoost: 0,
      images: [],
      variants: [],
    };
    const collection = (
      slug: string,
      overrides: Partial<{ isActive: boolean; kind: string; showOnHome: boolean }> = {},
    ) => ({
      slug,
      name: slug,
      isActive: true,
      kind: 'PRODUCT',
      showOnHome: false,
      productItems: [{ product }],
      ...overrides,
    });
    const collections = [
      collection('home', { showOnHome: true }),
      collection('catalog'),
      collection('draft', { isActive: false }),
      collection('brands', { kind: 'BRAND' }),
    ];
    const prisma = {
      curatedCollection: {
        findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
          collections.filter((c) =>
            Object.entries(where).every(
              ([key, value]) => c[key as keyof typeof c] === value,
            ),
          ),
        ),
      },
      curatedProductSet: {
        findMany: vi.fn(async () => [
          { slug: 'set', name: 'Set', items: [{ product }] },
        ]),
      },
    };
    const service = Object.create(CatalogService.prototype) as CatalogService;
    Object.assign(service, {
      prisma,
      tierPricing: {
        attachExwCnyMin: async (items: unknown[]) => items,
        enrichSearchHits: async () => [],
      },
    });

    const result = await service.listPublicCollectionsAndSets();

    expect(result.items.map((item) => [item.kind, item.slug])).toEqual([
      ['collection', 'home'],
      ['collection', 'catalog'],
      ['set', 'set'],
    ]);
  });
});
