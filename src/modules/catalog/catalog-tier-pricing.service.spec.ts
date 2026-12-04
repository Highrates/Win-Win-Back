import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Prisma, ProductPriceMode } from '@prisma/client';
import { CatalogTierPricingService } from './catalog-tier-pricing.service';

const tierProfile = {
  id: 'pp-tier',
  name: 'Опт',
  containerType: '40',
  containerMaxWeightKg: null,
  containerMaxVolumeM3: null,
  cnyRate: new Prisma.Decimal(12),
  usdRate: new Prisma.Decimal(90),
  eurRate: new Prisma.Decimal(100),
  transferCommissionPct: new Prisma.Decimal(0),
  customsAdValoremPct: new Prisma.Decimal(0),
  customsWeightPct: new Prisma.Decimal(0),
  vatPct: new Prisma.Decimal(0),
  markupPct: new Prisma.Decimal(10),
  agentRub: new Prisma.Decimal(0),
  warehousePortUsd: new Prisma.Decimal(0),
  fobUsd: new Prisma.Decimal(0),
  portMskRub: new Prisma.Decimal(0),
  extraLogisticsRub: new Prisma.Decimal(0),
  categories: [{ categoryId: 'cat-1' }],
};

describe('CatalogTierPricingService', () => {
  let prisma: {
    product: { findMany: ReturnType<typeof vi.fn> };
    productVariant: { findMany: ReturnType<typeof vi.fn> };
  };
  let pricingAdmin: {
    findProfileById: ReturnType<typeof vi.fn>;
    findProfileForCategoryIds: ReturnType<typeof vi.fn>;
    profileAppliesToCategoryIds: ReturnType<typeof vi.fn>;
    profileToCalcInput: ReturnType<typeof vi.fn>;
  };
  let profileResolver: { resolveGroupPricingProfileIdForUser: ReturnType<typeof vi.fn> };
  let svc: CatalogTierPricingService;

  beforeEach(() => {
    prisma = {
      product: { findMany: vi.fn() },
      productVariant: { findMany: vi.fn().mockResolvedValue([]) },
    };
    pricingAdmin = {
      findProfileById: vi.fn().mockResolvedValue(tierProfile),
      findProfileForCategoryIds: vi.fn().mockResolvedValue(null),
      profileAppliesToCategoryIds: vi.fn().mockReturnValue(true),
      profileToCalcInput: vi.fn().mockReturnValue({
        containerType: '40',
        cnyRate: 12,
        usdRate: 90,
        eurRate: 100,
        transferCommissionPct: 0,
        customsAdValoremPct: 0,
        customsWeightPct: 0,
        vatPct: 0,
        markupPct: 10,
        agentRub: 0,
        warehousePortUsd: 0,
        fobUsd: 0,
        portMskRub: 0,
        extraLogisticsRub: 0,
      }),
    };
    profileResolver = {
      resolveGroupPricingProfileIdForUser: vi.fn().mockResolvedValue('pp-tier'),
    };
    svc = new CatalogTierPricingService(
      prisma as never,
      pricingAdmin as never,
      profileResolver as never,
    );
  });

  it('без userId — hits без изменений', async () => {
    const hits = [{ id: 'p1', priceMin: 100_000, priceMax: 100_000 }];
    await expect(svc.enrichSearchHits(hits)).resolves.toEqual([{ ...hits[0], exwCnyMin: null }]);
    expect(profileResolver.resolveGroupPricingProfileIdForUser).not.toHaveBeenCalled();
  });

  it('без pricingProfileId у группы — hits без изменений', async () => {
    profileResolver.resolveGroupPricingProfileIdForUser.mockResolvedValue(null);
    const hits = [{ id: 'p1', priceMin: 100_000 }];
    await expect(svc.enrichSearchHits(hits, 'user-1')).resolves.toEqual([
      { ...hits[0], exwCnyMin: null },
    ]);
  });

  it('FORMULA: пересчитывает priceMin/priceMax для tier-профиля группы', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'p1',
        categoryId: 'cat-1',
        productCategories: [],
        variants: [
          {
            price: new Prisma.Decimal(200_000),
            priceMode: ProductPriceMode.FORMULA,
            costPriceCny: new Prisma.Decimal(1000),
            weightKg: new Prisma.Decimal(10),
            volumeLiters: new Prisma.Decimal(1),
          },
        ],
      },
    ]);

    const hits = [{ id: 'p1', priceMin: 200_000, priceMax: 200_000, price: 200_000 }];
    const out = await svc.enrichSearchHits(hits, 'user-vip');
    expect(out[0].priceMin).toBe(13_200);
    expect(out[0].priceMax).toBe(13_200);
    expect(out[0].price).toBe(13_200);
  });

  it('resolveVariantDisplayPricesForUser: PDP-варианты', async () => {
    const prices = await svc.resolveVariantDisplayPricesForUser(
      'user-vip',
      'cat-1',
      [],
      [
        {
          price: new Prisma.Decimal(200_000),
          priceMode: ProductPriceMode.FORMULA,
          costPriceCny: new Prisma.Decimal(1000),
          weightKg: new Prisma.Decimal(10),
          volumeLiters: new Prisma.Decimal(1),
        },
      ],
    );
    expect(prices[0]).toBe(13_200);
  });

  it('resolveOrderLineUnitPriceRub: tier для SKU в черновике заказа', async () => {
    prisma.product.findMany = vi.fn();
    const findFirst = vi.fn().mockResolvedValue({
      price: new Prisma.Decimal(200_000),
      priceMode: ProductPriceMode.FORMULA,
      costPriceCny: new Prisma.Decimal(1000),
      exwMarkupPct: new Prisma.Decimal(20),
      weightKg: new Prisma.Decimal(10),
      volumeLiters: new Prisma.Decimal(1),
      product: { categoryId: 'cat-1', productCategories: [] },
    });
    prisma.productVariant = { findFirst } as never;

    const unit = await svc.resolveOrderLineUnitPriceRub('user-vip', 'p1', 'var-1', null);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ exwMarkupPct: true }),
      }),
    );
    expect(unit).toBe(15_840);
  });

  it('resolveOrderLineUnitPriceRub: устаревшая колонка ₽ уступает формуле с наценкой', async () => {
    profileResolver.resolveGroupPricingProfileIdForUser.mockResolvedValue(null);
    pricingAdmin.findProfileForCategoryIds.mockResolvedValue(tierProfile);
    prisma.productVariant = {
      findFirst: vi.fn().mockResolvedValue({
        price: new Prisma.Decimal(200_000),
        priceMode: ProductPriceMode.FORMULA,
        costPriceCny: new Prisma.Decimal(1000),
        exwMarkupPct: new Prisma.Decimal(20),
        weightKg: new Prisma.Decimal(10),
        volumeLiters: new Prisma.Decimal(1),
        product: { categoryId: 'cat-1', productCategories: [] },
      }),
    } as never;

    const unit = await svc.resolveOrderLineUnitPriceRub('user-1', 'p1', 'var-1', null);
    expect(unit).toBe(15_840);
  });

  it('resolveOrderLineUnitPriceRub: вне РФ берёт сохранённую цену ₽, не формулу рынка RU', async () => {
    profileResolver.resolveGroupPricingProfileIdForUser.mockResolvedValue(null);
    prisma.productVariant = {
      findFirst: vi.fn().mockResolvedValue({
        price: new Prisma.Decimal(200_000),
        priceMode: ProductPriceMode.FORMULA,
        costPriceCny: new Prisma.Decimal(1000),
        exwMarkupPct: new Prisma.Decimal(20),
        weightKg: new Prisma.Decimal(10),
        volumeLiters: new Prisma.Decimal(1),
        product: { categoryId: 'cat-1', productCategories: [] },
      }),
    } as never;

    const unit = await svc.resolveOrderLineUnitPriceRub('user-1', 'p1', 'var-1', null, 'KZ');
    expect(unit).toBe(200_000);
    expect(pricingAdmin.findProfileForCategoryIds).not.toHaveBeenCalled();
  });

  it('quoteVariantsForMarket: наценка себес и курс страны меняют EXW и DDP', async () => {
    pricingAdmin.findProfileForCategoryIds.mockImplementation(
      async (_ids: string[], market = 'RU') => ({ cnyRate: market === 'UZ' ? 1600 : 11.5 }),
    );
    pricingAdmin.profileToCalcInput.mockImplementation((profile: { cnyRate: number }) => ({
      containerType: '40',
      cnyRate: profile.cnyRate,
      usdRate: 1,
      eurRate: 1,
      transferCommissionPct: 0,
      customsAdValoremPct: 0,
      customsWeightPct: 0,
      vatPct: 0,
      markupPct: 10,
      agentRub: 0,
      warehousePortUsd: 0,
      fobUsd: 0,
      portMskRub: 0,
      extraLogisticsRub: 0,
    }));
    const marked = {
      price: new Prisma.Decimal(1),
      priceMode: ProductPriceMode.FORMULA,
      costPriceCny: new Prisma.Decimal(1000),
      exwMarkupPct: new Prisma.Decimal(20),
      weightKg: new Prisma.Decimal(30),
      volumeLiters: new Prisma.Decimal(0.15),
    };
    const plain = { ...marked, exwMarkupPct: new Prisma.Decimal(0) };

    const ru = await svc.quoteVariantsForMarket('RU', 'cat-1', [], [marked]);
    const uz = await svc.quoteVariantsForMarket('UZ', 'cat-1', [], [marked]);
    const ruPlain = await svc.quoteVariantsForMarket('RU', 'cat-1', [], [plain]);

    expect(pricingAdmin.findProfileForCategoryIds).toHaveBeenCalledWith(['cat-1'], 'RU');
    expect(pricingAdmin.findProfileForCategoryIds).toHaveBeenCalledWith(['cat-1'], 'UZ');
    expect(ru[0]?.exwCny).toBe(1200);
    expect(ruPlain[0]?.exwCny).toBe(1000);
    expect(ru[0]?.ddpAmount).toBe(15_180);
    expect(uz[0]?.ddpAmount).toBe(2_112_000);
    expect(ru[0]!.ddpAmount!).toBeGreaterThan(ruPlain[0]!.ddpAmount!);
  });

  it('quoteVariantsForMarket: без профиля DDP нет, ручная цена только у России', async () => {
    pricingAdmin.findProfileForCategoryIds.mockResolvedValue(null);
    const manual = {
      price: new Prisma.Decimal(55_000),
      priceMode: ProductPriceMode.MANUAL,
      costPriceCny: null,
      exwMarkupPct: null,
      weightKg: null,
      volumeLiters: null,
    };
    const ru = await svc.quoteVariantsForMarket('RU', 'cat-1', [], [manual]);
    const kz = await svc.quoteVariantsForMarket('KZ', 'cat-1', [], [manual]);
    expect(ru[0]).toEqual({ exwCny: null, ddpAmount: 55_000 });
    expect(kz[0]).toEqual({ exwCny: null, ddpAmount: null });
  });

  it('resolveOrderLineUnitPriceRub: наценка в формуле РФ, вне РФ сохранённые рубли', async () => {
    profileResolver.resolveGroupPricingProfileIdForUser.mockResolvedValue(null);
    pricingAdmin.findProfileForCategoryIds.mockImplementation(
      async (_ids: string[], market = 'RU') => ({ cnyRate: market === 'UZ' ? 1600 : 11.5 }),
    );
    pricingAdmin.profileToCalcInput.mockImplementation((profile: { cnyRate: number }) => ({
      containerType: '40',
      cnyRate: profile.cnyRate,
      usdRate: 1,
      eurRate: 1,
      transferCommissionPct: 0,
      customsAdValoremPct: 0,
      customsWeightPct: 0,
      vatPct: 0,
      markupPct: 10,
      agentRub: 0,
      warehousePortUsd: 0,
      fobUsd: 0,
      portMskRub: 0,
      extraLogisticsRub: 0,
    }));
    prisma.productVariant = {
      findFirst: vi.fn().mockResolvedValue({
        price: new Prisma.Decimal(200_000),
        priceMode: ProductPriceMode.FORMULA,
        costPriceCny: new Prisma.Decimal(1000),
        exwMarkupPct: new Prisma.Decimal(20),
        weightKg: new Prisma.Decimal(30),
        volumeLiters: new Prisma.Decimal(0.15),
        product: { categoryId: 'cat-1', productCategories: [] },
      }),
    } as never;

    const ru = await svc.resolveOrderLineUnitPriceRub('user-1', 'p1', 'var-1', null, 'RU');
    const uz = await svc.resolveOrderLineUnitPriceRub('user-1', 'p1', 'var-1', null, 'UZ');
    expect(ru).toBe(15_180);
    expect(uz).toBe(200_000);
  });

  it('MANUAL: оставляет цену из БД', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'p1',
        categoryId: 'cat-1',
        productCategories: [],
        variants: [
          {
            price: new Prisma.Decimal(55_000),
            priceMode: ProductPriceMode.MANUAL,
            costPriceCny: null,
            weightKg: null,
            volumeLiters: null,
          },
        ],
      },
    ]);

    const hits = [{ id: 'p1', priceMin: 99_000, priceMax: 99_000 }];
    const out = await svc.enrichSearchHits(hits, 'user-vip');
    expect(out[0].priceMin).toBe(55_000);
    expect(out[0].priceMax).toBe(55_000);
  });
});
