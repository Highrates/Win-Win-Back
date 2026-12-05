import { describe, expect, it, vi } from 'vitest';
import { Prisma, ProductPriceMode } from '@prisma/client';
import { CatalogVariantPricingService } from './catalog-variant-pricing.service';

function dec(n: number) {
  return new Prisma.Decimal(n);
}

const ddpProfile = {
  containerType: '40',
  containerMaxWeightKg: null,
  containerMaxVolumeM3: null,
  cnyRate: dec(12),
  usdRate: dec(90),
  eurRate: dec(100),
  transferCommissionPct: dec(0),
  customsAdValoremPct: dec(0),
  customsWeightPct: dec(0),
  vatPct: dec(0),
  markupPct: dec(10),
  agentRub: dec(0),
  warehousePortUsd: dec(0),
  fobUsd: dec(0),
  portMskRub: dec(0),
  extraLogisticsRub: dec(0),
};

const exwProfile = { ...ddpProfile, markupPct: dec(20) };

describe('CatalogVariantPricingService', () => {
  const pricingAdmin = {
    findProfileForCategoryIds: vi.fn().mockImplementation(async (_ids, _m, incoterm = 'DDP') => {
      if (incoterm === 'EXW') return exwProfile;
      return ddpProfile;
    }),
  };
  const productSearchIndex = { syncProduct: vi.fn() };
  const prisma = {
    productVariant: {
      findMany: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  const svc = new CatalogVariantPricingService(
    prisma as never,
    pricingAdmin as never,
    productSearchIndex as never,
  );

  const dims = { costPriceCny: 1000, weightKg: 10, volumeLiters: 1 };

  it('resolveVariantPriceForWrite берёт наценку себес из EXW-профиля', async () => {
    const priced = await svc.resolveVariantPriceForWrite(
      { priceMode: 'formula', ...dims },
      ['cat-1'],
    );
    expect(priced.priceMode).toBe(ProductPriceMode.FORMULA);
    expect(priced.price.toNumber()).toBe(15_840);
    expect(pricingAdmin.findProfileForCategoryIds).toHaveBeenCalledWith(['cat-1'], 'RU', 'EXW');
  });

  it('recalculateAllFormulaProductPrices переписывает сохранённую ₽-цену', async () => {
    prisma.productVariant.findMany.mockResolvedValue([
      {
        id: 'var-1',
        productId: 'p1',
        costPriceCny: dec(1000),
        weightKg: dec(10),
        volumeLiters: dec(1),
        product: { categoryId: 'cat-1', productCategories: [] },
      },
    ]);

    await svc.recalculateAllFormulaProductPrices();

    expect(prisma.productVariant.update).toHaveBeenCalledWith({
      where: { id: 'var-1' },
      data: { price: new Prisma.Decimal(15_840) },
    });
    expect(productSearchIndex.syncProduct).toHaveBeenCalledWith('p1');
  });
});
