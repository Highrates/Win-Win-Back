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
    profileToCalcInput(row: typeof ddpProfile) {
      return {
        containerType: row.containerType,
        containerMaxWeightKg: row.containerMaxWeightKg?.toNumber() ?? null,
        containerMaxVolumeM3: row.containerMaxVolumeM3?.toNumber() ?? null,
        cnyRate: row.cnyRate.toNumber(),
        usdRate: row.usdRate.toNumber(),
        eurRate: row.eurRate.toNumber(),
        transferCommissionPct: row.transferCommissionPct.toNumber(),
        customsAdValoremPct: row.customsAdValoremPct.toNumber(),
        customsWeightPct: row.customsWeightPct.toNumber(),
        vatPct: row.vatPct.toNumber(),
        markupPct: row.markupPct.toNumber(),
        agentRub: row.agentRub.toNumber(),
        warehousePortUsd: row.warehousePortUsd.toNumber(),
        fobUsd: row.fobUsd.toNumber(),
        portMskRub: row.portMskRub.toNumber(),
        extraLogisticsRub: row.extraLogisticsRub.toNumber(),
      };
    },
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

  it('resolveVariantPriceForWrite считает DDP без наценки бренда', async () => {
    const priced = await svc.resolveVariantPriceForWrite(
      { priceMode: 'formula', ...dims },
      ['cat-1'],
    );
    expect(priced.priceMode).toBe(ProductPriceMode.FORMULA);
    expect(priced.price.toNumber()).toBe(13_200);
    expect(pricingAdmin.findProfileForCategoryIds).toHaveBeenCalledWith(['cat-1'], 'RU', 'DDP');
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
      data: { price: new Prisma.Decimal(13_200) },
    });
    expect(productSearchIndex.syncProduct).toHaveBeenCalledWith('p1');
  });
});
