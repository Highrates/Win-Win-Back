import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import { PricingAdminService } from './pricing-admin.service';
import { TYPICAL_SOURCING_WEIGHT_KG, TYPICAL_SOURCING_VOLUME_M3 } from './pricing-calculation';

const profileEntity = {
  id: 'pp-1',
  market: 'RU' as const,
  incoterm: 'DDP' as const,
  name: 'Розница',
  sortOrder: 0,
  isDefault: true,
  containerType: '40',
  containerMaxWeightKg: null,
  containerMaxVolumeM3: null,
  cnyRate: new Prisma.Decimal(11.5),
  usdRate: new Prisma.Decimal(79),
  eurRate: new Prisma.Decimal(91),
  transferCommissionPct: new Prisma.Decimal(4),
  customsAdValoremPct: new Prisma.Decimal(10),
  customsWeightPct: new Prisma.Decimal(8),
  vatPct: new Prisma.Decimal(22),
  markupPct: new Prisma.Decimal(25),
  agentRub: new Prisma.Decimal(50000),
  warehousePortUsd: new Prisma.Decimal(950),
  fobUsd: new Prisma.Decimal(4000),
  portMskRub: new Prisma.Decimal(280000),
  extraLogisticsRub: new Prisma.Decimal(141000),
  createdAt: new Date(),
  updatedAt: new Date('2026-07-01T12:00:00.000Z'),
  categories: [{ categoryId: 'cat-a' }],
};

describe('PricingAdminService.reverseRetailToCny', () => {
  let prisma: {
    pricingProfile: { findFirst: ReturnType<typeof vi.fn> };
  };
  let svc: PricingAdminService;

  beforeEach(() => {
    prisma = {
      pricingProfile: {
        findFirst: vi.fn().mockResolvedValue(profileEntity),
      },
    };
    svc = new PricingAdminService(prisma as never);
  });

  it('гибрид: ¥ по типовым габаритам, fitsBudget при лёгком товаре', async () => {
    const r = await svc.reverseRetailToCny({ retailRub: 50_000 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.typicalWeightKg).toBe(TYPICAL_SOURCING_WEIGHT_KG);
    expect(r.typicalVolumeM3).toBe(TYPICAL_SOURCING_VOLUME_M3);
    expect(r.costPriceCny).toBeGreaterThan(0);
    expect(r.retailAtDims).toBeCloseTo(50_000, -2);
  });

  it('fitsBudget=false при тяжёлом товаре при том же ¥', async () => {
    const r = await svc.reverseRetailToCny({
      retailRub: 50_000,
      weightKg: 100,
      volumeM3: TYPICAL_SOURCING_VOLUME_M3,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.fitsBudget).toBe(false);
    expect(r.retailAtDims).toBeGreaterThan(50_000);
  });

  it('NO_PROFILE без основного профиля', async () => {
    prisma.pricingProfile.findFirst.mockResolvedValue(null);
    const r = await svc.reverseRetailToCny({ retailRub: 50_000 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('NO_PROFILE');
  });
});

describe('PricingAdminService.batchForwardRetailFromDefaultProfile', () => {
  let prisma: {
    pricingProfile: { findFirst: ReturnType<typeof vi.fn> };
  };
  let svc: PricingAdminService;

  beforeEach(() => {
    prisma = {
      pricingProfile: {
        findFirst: vi.fn().mockResolvedValue(profileEntity),
      },
    };
    svc = new PricingAdminService(prisma as never);
  });

  it('один findFirst на пакет строк', async () => {
    const r = await svc.batchForwardRetailFromDefaultProfile([
      { costPriceCny: 5000, weightKg: 30, volumeM3: 0.15 },
      { costPriceCny: 8000, weightKg: 30, volumeM3: 0.15 },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.results).toHaveLength(2);
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledOnce();
  });
});

describe('PricingAdminService profiles CRUD', () => {
  let prisma: {
    pricingProfile: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
    pricingProfileCategory: { deleteMany: ReturnType<typeof vi.fn> };
    category: { findMany: ReturnType<typeof vi.fn> };
    $transaction: ReturnType<typeof vi.fn>;
  };
  let svc: PricingAdminService;

  beforeEach(() => {
    prisma = {
      pricingProfile: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        count: vi.fn().mockResolvedValue(1),
        create: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        delete: vi.fn(),
      },
      pricingProfileCategory: {
        deleteMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
      },
      category: {
        findMany: vi.fn().mockResolvedValue([{ id: 'cat-a' }, { id: 'cat-b' }]),
      },
      $transaction: vi.fn(async (arg: unknown) => {
        if (typeof arg === 'function') {
          return (arg as (tx: typeof prisma) => Promise<unknown>)(prisma);
        }
        return Promise.all(arg as Promise<unknown>[]);
      }),
    };
    svc = new PricingAdminService(prisma as never);
  });

  it('createProfile: отклоняет категории, уже занятые в том же market+incoterm', async () => {
    prisma.pricingProfileCategory.findMany.mockResolvedValue([
      {
        categoryId: 'cat-a',
        category: { name: 'Мебель' },
        profile: { name: 'Другой' },
      },
    ]);

    await expect(
      svc.createProfile({
        name: 'Партнёры',
        containerType: '40',
        cnyRate: 11.5,
        usdRate: 79,
        eurRate: 91,
        transferCommissionPct: 4,
        customsAdValoremPct: 10,
        customsWeightPct: 8,
        vatPct: 22,
        markupPct: 5,
        agentRub: 50000,
        warehousePortUsd: 950,
        fobUsd: 4000,
        portMskRub: 280000,
        extraLogisticsRub: 141000,
        categoryIds: ['cat-a', 'cat-b'],
      }),
    ).rejects.toThrow(/уже привязаны/);
    expect(prisma.pricingProfile.create).not.toHaveBeenCalled();
  });

  it('createProfile: отклоняет cnyRate=0', async () => {
    await expect(
      svc.createProfile({
        name: 'Плохой курс',
        containerType: '40',
        cnyRate: 0,
        usdRate: 79,
        eurRate: 91,
        transferCommissionPct: 4,
        customsAdValoremPct: 10,
        customsWeightPct: 8,
        vatPct: 22,
        markupPct: 5,
        agentRub: 0,
        warehousePortUsd: 0,
        fobUsd: 0,
        portMskRub: 0,
        extraLogisticsRub: 0,
        categoryIds: ['cat-a'],
      }),
    ).rejects.toThrow(/положительный курс CNY/);
    expect(prisma.pricingProfile.create).not.toHaveBeenCalled();
  });

  it('createProfile: создаёт профиль при свободных категориях', async () => {
    prisma.pricingProfile.create.mockResolvedValue({
      ...profileEntity,
      isDefault: false,
      categories: [{ categoryId: 'cat-a' }, { categoryId: 'cat-b' }],
    });

    await svc.createProfile({
      name: 'Партнёры',
      containerType: '40',
      cnyRate: 11.5,
      usdRate: 79,
      eurRate: 91,
      transferCommissionPct: 4,
      customsAdValoremPct: 10,
      customsWeightPct: 8,
      vatPct: 22,
      markupPct: 5,
      agentRub: 50000,
      warehousePortUsd: 950,
      fobUsd: 4000,
      portMskRub: 280000,
      extraLogisticsRub: 141000,
      categoryIds: ['cat-a', 'cat-b'],
    });

    expect(prisma.pricingProfileCategory.findMany).toHaveBeenCalled();
    expect(prisma.pricingProfile.create).toHaveBeenCalledOnce();
  });

  it('createProfile: EXW допускает пустые категории', async () => {
    prisma.pricingProfile.count.mockResolvedValue(0);
    prisma.pricingProfile.create.mockResolvedValue({
      ...profileEntity,
      incoterm: 'EXW',
      isDefault: true,
      markupPct: new Prisma.Decimal(0),
      categories: [],
    });

    await svc.createProfile({
      name: 'EXW РФ',
      incoterm: 'EXW',
      market: 'RU',
      cnyRate: 11.5,
      usdRate: 79,
      eurRate: 91,
      categoryIds: [],
    });

    expect(prisma.pricingProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          incoterm: 'EXW',
          categories: { create: [] },
        }),
      }),
    );
  });

  it('createProfile: EXW пишет короткую форму и дефолты логистики', async () => {
    prisma.pricingProfile.count.mockResolvedValue(0);
    prisma.pricingProfile.create.mockResolvedValue({
      ...profileEntity,
      incoterm: 'EXW',
      isDefault: true,
      markupPct: new Prisma.Decimal(15),
    });

    await svc.createProfile({
      name: 'EXW РФ',
      incoterm: 'EXW',
      market: 'RU',
      cnyRate: 11.5,
      usdRate: 79,
      eurRate: 91,
      markupPct: 15,
      categoryIds: ['cat-a', 'cat-b'],
    });

    expect(prisma.pricingProfile.count).toHaveBeenCalledWith({
      where: { market: 'RU', incoterm: 'EXW' },
    });
    expect(prisma.pricingProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          incoterm: 'EXW',
          isDefault: true,
          markupPct: expect.anything(),
          containerType: '40',
          transferCommissionPct: expect.anything(),
        }),
      }),
    );
  });

  it('findProfileForCategoryIds: любой профиль с пересечением категорий', async () => {
    prisma.pricingProfile.findFirst.mockResolvedValue(profileEntity);
    await svc.findProfileForCategoryIds(['cat-a']);
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          market: 'RU',
          incoterm: 'DDP',
          categories: { some: { categoryId: { in: ['cat-a'] } } },
        },
        orderBy: [{ isDefault: 'asc' }, { sortOrder: 'asc' }],
      }),
    );
  });

  it('findProfileForCategoryIds: находит дополнительный профиль (isDefault=false)', async () => {
    const secondaryProfile = {
      ...profileEntity,
      id: 'pp-2',
      name: 'Освещение и отделочные',
      isDefault: false,
      categories: [{ categoryId: 'cat-light' }],
    };
    prisma.pricingProfile.findFirst.mockResolvedValue(secondaryProfile);
    const result = await svc.findProfileForCategoryIds(['cat-light']);
    expect(result).toEqual(secondaryProfile);
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          market: 'RU',
          incoterm: 'DDP',
          categories: { some: { categoryId: { in: ['cat-light'] } } },
        },
      }),
    );
  });

  it('findProfileForCategoryIds: при miss категорий — основной профиль market+incoterm', async () => {
    const defaultExw = {
      ...profileEntity,
      id: 'pp-exw',
      incoterm: 'EXW' as const,
      isDefault: true,
      markupPct: new Prisma.Decimal(20),
      categories: [{ categoryId: 'other' }],
    };
    prisma.pricingProfile.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(defaultExw);
    const result = await svc.findProfileForCategoryIds(['orphan-cat'], 'RU', 'EXW');
    expect(result).toEqual(defaultExw);
    expect(prisma.pricingProfile.findFirst).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          market: 'RU',
          incoterm: 'EXW',
          categories: { some: { categoryId: { in: ['orphan-cat'] } } },
        },
      }),
    );
    expect(prisma.pricingProfile.findFirst).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { isDefault: true, market: 'RU', incoterm: 'EXW' },
      }),
    );
  });

  it('findProfileForCategoryIds: пустые категории — сразу основной', async () => {
    prisma.pricingProfile.findFirst.mockResolvedValue(profileEntity);
    const result = await svc.findProfileForCategoryIds([], 'RU', 'DDP');
    expect(result).toEqual(profileEntity);
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isDefault: true, market: 'RU', incoterm: 'DDP' },
      }),
    );
  });

  it('deleteProfile: нельзя удалить основной', async () => {
    prisma.pricingProfile.findUnique.mockResolvedValue(profileEntity);
    await expect(svc.deleteProfile('pp-1')).rejects.toThrow('Нельзя удалить основной профиль');
    expect(prisma.pricingProfile.delete).not.toHaveBeenCalled();
  });
});

describe('PricingAdminService preview and public markets', () => {
  const prisma = {
    pricingProfile: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
  };
  const svc = new PricingAdminService(prisma as never);

  it('findDefaultProfile берёт основной профиль переданной страны', async () => {
    prisma.pricingProfile.findFirst.mockResolvedValue({ ...profileEntity, market: 'KZ' });
    await svc.findDefaultProfile('KZ');
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isDefault: true, market: 'KZ', incoterm: 'DDP' },
      }),
    );
  });

  it('previewRetailPrice считает по профилю указанной страны', async () => {
    prisma.pricingProfile.findFirst.mockResolvedValue(profileEntity);
    const result = await svc.previewRetailPrice({
      categoryIds: ['cat-a'],
      costPriceCny: 1000,
      weightKg: 30,
      volumeM3: 0.15,
      market: 'KZ',
    });
    expect(prisma.pricingProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ market: 'KZ', incoterm: 'DDP' }),
      }),
    );
    expect(result.ok).toBe(true);
  });

  it('listPublicMarkets отдаёт курс основного EXW, иначе DDP', async () => {
    prisma.pricingProfile.findMany.mockResolvedValue([
      { market: 'RU', incoterm: 'EXW', cnyRate: new Prisma.Decimal(12) },
      { market: 'RU', incoterm: 'DDP', cnyRate: new Prisma.Decimal(11.5) },
      { market: 'UZ', incoterm: 'DDP', cnyRate: new Prisma.Decimal(1600) },
      { market: 'KZ', incoterm: 'DDP', cnyRate: new Prisma.Decimal(70) },
      { market: 'BY', incoterm: 'DDP', cnyRate: new Prisma.Decimal('0.45') },
    ]);
    const rows = await svc.listPublicMarkets();
    expect(rows.map((row) => [row.code, row.cnyRate])).toEqual([
      ['RU', 12],
      ['UZ', 1600],
      ['KZ', 70],
      ['BY', 0.45],
    ]);
  });
});
