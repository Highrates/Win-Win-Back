import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, PricingIncoterm } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  calcMskAndRetailRub,
  type PricingProfileCalcInput,
} from './pricing-calculation';
import {
  PRICING_MARKETS,
  PRICING_MARKET_META,
  parsePricingMarket,
  type PricingMarketCode,
} from './pricing-markets';
import {
  batchForwardRetailFromProfileCalc,
  forwardRetailFromProfileCalc,
  reverseRetailToCnyFromProfileCalc,
  type SourcingKpForwardLineInput,
} from './sourcing-kp-pricing-calc';

export type PricingIncotermCode = 'EXW' | 'FCA' | 'DDP';

const PRICING_INCOTERMS: PricingIncotermCode[] = ['EXW', 'FCA', 'DDP'];

/** Дефолты DDP-полей при создании короткого профиля EXW/FCA. */
const SHORT_INCOTERM_DEFAULTS = {
  containerType: '40',
  transferCommissionPct: 4,
  customsAdValoremPct: 10,
  customsWeightPct: 8,
  vatPct: 22,
  agentRub: 50000,
  warehousePortUsd: 950,
  fobUsd: 4000,
  portMskRub: 280000,
  extraLogisticsRub: 141000,
} as const;

export function parsePricingIncoterm(raw: string | null | undefined): PricingIncotermCode {
  const s = String(raw ?? '')
    .trim()
    .toUpperCase();
  if ((PRICING_INCOTERMS as string[]).includes(s)) return s as PricingIncotermCode;
  return 'DDP';
}

export function isShortIncoterm(incoterm: PricingIncotermCode): boolean {
  return incoterm === 'EXW' || incoterm === 'FCA';
}

export type PricingProfileAdminRow = {
  id: string;
  market: PricingMarketCode;
  incoterm: PricingIncotermCode;
  name: string;
  sortOrder: number;
  isDefault: boolean;
  containerType: string;
  cnyRate: string;
  usdRate: string;
  eurRate: string;
  transferCommissionPct: string;
  customsAdValoremPct: string;
  customsWeightPct: string;
  vatPct: string;
  markupPct: string;
  agentRub: string;
  warehousePortUsd: string;
  fobUsd: string;
  portMskRub: string;
  extraLogisticsRub: string;
  containerMaxWeightKg: string | null;
  containerMaxVolumeM3: string | null;
  categoryIds: string[];
  updatedAt: string;
};

export type UpsertPricingProfileDto = {
  name?: string;
  market?: string;
  incoterm?: string;
  containerType?: string;
  cnyRate: number;
  usdRate: number;
  eurRate: number;
  transferCommissionPct?: number;
  customsAdValoremPct?: number;
  customsWeightPct?: number;
  vatPct?: number;
  markupPct: number;
  agentRub?: number;
  warehousePortUsd?: number;
  fobUsd?: number;
  portMskRub?: number;
  extraLogisticsRub?: number;
  containerMaxWeightKg?: number | null;
  containerMaxVolumeM3?: number | null;
  categoryIds: string[];
};

export type PatchPricingProfileDto = Partial<UpsertPricingProfileDto> & {
  setAsPrimary?: boolean;
};

function d(n: number): Prisma.Decimal {
  return new Prisma.Decimal(n);
}

function rowToAdmin(p: {
  id: string;
  market: PricingMarketCode | string;
  incoterm: PricingIncoterm | string;
  name: string;
  sortOrder: number;
  isDefault: boolean;
  containerType: string;
  cnyRate: Prisma.Decimal;
  usdRate: Prisma.Decimal;
  eurRate: Prisma.Decimal;
  transferCommissionPct: Prisma.Decimal;
  customsAdValoremPct: Prisma.Decimal;
  customsWeightPct: Prisma.Decimal;
  vatPct: Prisma.Decimal;
  markupPct: Prisma.Decimal;
  agentRub: Prisma.Decimal;
  warehousePortUsd: Prisma.Decimal;
  fobUsd: Prisma.Decimal;
  portMskRub: Prisma.Decimal;
  extraLogisticsRub: Prisma.Decimal;
  containerMaxWeightKg: Prisma.Decimal | null;
  containerMaxVolumeM3: Prisma.Decimal | null;
  updatedAt: Date;
  categories: { categoryId: string }[];
}): PricingProfileAdminRow {
  return {
    id: p.id,
    market: parsePricingMarket(String(p.market)),
    incoterm: parsePricingIncoterm(String(p.incoterm)),
    name: p.name,
    sortOrder: p.sortOrder,
    isDefault: p.isDefault,
    containerType: p.containerType,
    cnyRate: p.cnyRate.toString(),
    usdRate: p.usdRate.toString(),
    eurRate: p.eurRate.toString(),
    transferCommissionPct: p.transferCommissionPct.toString(),
    customsAdValoremPct: p.customsAdValoremPct.toString(),
    customsWeightPct: p.customsWeightPct.toString(),
    vatPct: p.vatPct.toString(),
    markupPct: p.markupPct.toString(),
    agentRub: p.agentRub.toString(),
    warehousePortUsd: p.warehousePortUsd.toString(),
    fobUsd: p.fobUsd.toString(),
    portMskRub: p.portMskRub.toString(),
    extraLogisticsRub: p.extraLogisticsRub.toString(),
    containerMaxWeightKg: p.containerMaxWeightKg?.toString() ?? null,
    containerMaxVolumeM3: p.containerMaxVolumeM3?.toString() ?? null,
    categoryIds: p.categories.map((c) => c.categoryId),
    updatedAt: p.updatedAt.toISOString(),
  };
}

@Injectable()
export class PricingAdminService {
  constructor(private readonly prisma: PrismaService) {}

  async listProfiles(): Promise<PricingProfileAdminRow[]> {
    const rows = await this.prisma.pricingProfile.findMany({
      orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }, { name: 'asc' }, { id: 'asc' }],
      include: { categories: { select: { categoryId: true } } },
    });
    return rows.map(rowToAdmin);
  }

  async createProfile(dto: UpsertPricingProfileDto): Promise<PricingProfileAdminRow> {
    await this.assertCategoriesExist(dto.categoryIds);
    const incoterm = parsePricingIncoterm(dto.incoterm);
    const normalized = this.normalizeUpsertFields(incoterm, dto);
    this.assertContainer(normalized.containerType);

    const cmw = this.normOptionalContainerMax(normalized.containerMaxWeightKg);
    const cmv = this.normOptionalContainerMax(normalized.containerMaxVolumeM3);
    this.assertContainerPair(cmw, cmv);

    const market = parsePricingMarket(dto.market);
    const existingCount = await this.prisma.pricingProfile.count({
      where: { market, incoterm },
    });
    const created = await this.prisma.pricingProfile.create({
      data: {
        market,
        incoterm,
        name: (dto.name ?? '').trim(),
        sortOrder: 0,
        isDefault: existingCount === 0,
        containerType: normalized.containerType.trim(),
        containerMaxWeightKg: cmw,
        containerMaxVolumeM3: cmv,
        cnyRate: d(normalized.cnyRate),
        usdRate: d(normalized.usdRate),
        eurRate: d(normalized.eurRate),
        transferCommissionPct: d(normalized.transferCommissionPct),
        customsAdValoremPct: d(normalized.customsAdValoremPct),
        customsWeightPct: d(normalized.customsWeightPct),
        vatPct: d(normalized.vatPct),
        markupPct: d(normalized.markupPct),
        agentRub: d(normalized.agentRub),
        warehousePortUsd: d(normalized.warehousePortUsd),
        fobUsd: d(normalized.fobUsd),
        portMskRub: d(normalized.portMskRub),
        extraLogisticsRub: d(normalized.extraLogisticsRub),
        categories: {
          create: dto.categoryIds.map((categoryId) => ({ categoryId })),
        },
      },
      include: { categories: { select: { categoryId: true } } },
    });
    return rowToAdmin(created);
  }

  async updateProfile(id: string, dto: PatchPricingProfileDto): Promise<PricingProfileAdminRow> {
    const existing = await this.prisma.pricingProfile.findUnique({
      where: { id },
      include: { categories: { select: { categoryId: true } } },
    });
    if (!existing) throw new NotFoundException('Профиль не найден');

    if (dto.setAsPrimary) {
      await this.setPrimaryProfile(id);
    }

    const incoterm = parsePricingIncoterm(String(existing.incoterm));
    const short = isShortIncoterm(incoterm);
    const categoryIds = dto.categoryIds ?? existing.categories.map((c) => c.categoryId);
    const containerType = short
      ? existing.containerType
      : (dto.containerType ?? existing.containerType);
    const hasFieldPatch =
      dto.categoryIds !== undefined ||
      (!short && dto.containerType !== undefined) ||
      dto.name !== undefined ||
      dto.cnyRate !== undefined ||
      dto.usdRate !== undefined ||
      dto.eurRate !== undefined ||
      (!short && dto.transferCommissionPct !== undefined) ||
      (!short && dto.customsAdValoremPct !== undefined) ||
      (!short && dto.customsWeightPct !== undefined) ||
      (!short && dto.vatPct !== undefined) ||
      dto.markupPct !== undefined ||
      (!short && dto.agentRub !== undefined) ||
      (!short && dto.warehousePortUsd !== undefined) ||
      (!short && dto.fobUsd !== undefined) ||
      (!short && dto.portMskRub !== undefined) ||
      (!short && dto.extraLogisticsRub !== undefined) ||
      (!short && dto.containerMaxWeightKg !== undefined) ||
      (!short && dto.containerMaxVolumeM3 !== undefined);

    if (!hasFieldPatch) {
      const refreshed = await this.prisma.pricingProfile.findUnique({
        where: { id },
        include: { categories: { select: { categoryId: true } } },
      });
      return rowToAdmin(refreshed!);
    }

    await this.assertCategoriesExist(categoryIds);
    this.assertContainer(containerType);

    const cmw = short
      ? existing.containerMaxWeightKg
      : dto.containerMaxWeightKg !== undefined
        ? this.normOptionalContainerMax(dto.containerMaxWeightKg)
        : existing.containerMaxWeightKg;
    const cmv = short
      ? existing.containerMaxVolumeM3
      : dto.containerMaxVolumeM3 !== undefined
        ? this.normOptionalContainerMax(dto.containerMaxVolumeM3)
        : existing.containerMaxVolumeM3;
    this.assertContainerPair(cmw, cmv);

    if (dto.categoryIds !== undefined) {
      await this.prisma.pricingProfileCategory.deleteMany({ where: { profileId: id } });
    }

    const updated = await this.prisma.pricingProfile.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        containerType: containerType.trim(),
        containerMaxWeightKg: cmw,
        containerMaxVolumeM3: cmv,
        ...(dto.cnyRate !== undefined ? { cnyRate: d(dto.cnyRate) } : {}),
        ...(dto.usdRate !== undefined ? { usdRate: d(dto.usdRate) } : {}),
        ...(dto.eurRate !== undefined ? { eurRate: d(dto.eurRate) } : {}),
        ...(!short && dto.transferCommissionPct !== undefined
          ? { transferCommissionPct: d(dto.transferCommissionPct) }
          : {}),
        ...(!short && dto.customsAdValoremPct !== undefined
          ? { customsAdValoremPct: d(dto.customsAdValoremPct) }
          : {}),
        ...(!short && dto.customsWeightPct !== undefined
          ? { customsWeightPct: d(dto.customsWeightPct) }
          : {}),
        ...(!short && dto.vatPct !== undefined ? { vatPct: d(dto.vatPct) } : {}),
        ...(dto.markupPct !== undefined ? { markupPct: d(dto.markupPct) } : {}),
        ...(!short && dto.agentRub !== undefined ? { agentRub: d(dto.agentRub) } : {}),
        ...(!short && dto.warehousePortUsd !== undefined
          ? { warehousePortUsd: d(dto.warehousePortUsd) }
          : {}),
        ...(!short && dto.fobUsd !== undefined ? { fobUsd: d(dto.fobUsd) } : {}),
        ...(!short && dto.portMskRub !== undefined ? { portMskRub: d(dto.portMskRub) } : {}),
        ...(!short && dto.extraLogisticsRub !== undefined
          ? { extraLogisticsRub: d(dto.extraLogisticsRub) }
          : {}),
        ...(dto.categoryIds !== undefined
          ? {
              categories: {
                create: categoryIds.map((categoryId) => ({ categoryId })),
              },
            }
          : {}),
      },
      include: { categories: { select: { categoryId: true } } },
    });
    return rowToAdmin(updated);
  }

  async deleteProfile(id: string): Promise<{
    id: string;
    name: string;
    market: PricingMarketCode;
    incoterm: PricingIncotermCode;
  }> {
    const existing = await this.prisma.pricingProfile.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Профиль не найден');
    if (existing.isDefault) {
      throw new BadRequestException('Нельзя удалить основной профиль');
    }
    await this.prisma.pricingProfile.delete({ where: { id } });
    return {
      id: existing.id,
      name: existing.name,
      market: parsePricingMarket(String(existing.market)),
      incoterm: parsePricingIncoterm(String(existing.incoterm)),
    };
  }

  private async setPrimaryProfile(id: string): Promise<void> {
    const existing = await this.prisma.pricingProfile.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Профиль не найден');
    await this.prisma.$transaction([
      this.prisma.pricingProfile.updateMany({
        where: {
          isDefault: true,
          market: existing.market,
          incoterm: existing.incoterm,
        },
        data: { isDefault: false },
      }),
      this.prisma.pricingProfile.update({
        where: { id },
        data: { isDefault: true },
      }),
    ]);
  }

  async findProfileById(id: string) {
    const trimmed = id.trim();
    if (!trimmed) return null;
    return this.prisma.pricingProfile.findUnique({
      where: { id: trimmed },
      include: { categories: { select: { categoryId: true } } },
    });
  }

  /** Профиль группы применим к товару, если пересекаются categoryIds. */
  profileAppliesToCategoryIds(
    profile: { categories: { categoryId: string }[] },
    categoryIds: string[],
  ): boolean {
    const productCats = new Set(categoryIds.filter(Boolean));
    if (!productCats.size) return false;
    return profile.categories.some((c) => productCats.has(c.categoryId));
  }

  profileToCalcInput(row: {
    containerType: string;
    containerMaxWeightKg: Prisma.Decimal | null;
    containerMaxVolumeM3: Prisma.Decimal | null;
    cnyRate: Prisma.Decimal;
    usdRate: Prisma.Decimal;
    eurRate: Prisma.Decimal;
    transferCommissionPct: Prisma.Decimal;
    customsAdValoremPct: Prisma.Decimal;
    customsWeightPct: Prisma.Decimal;
    vatPct: Prisma.Decimal;
    markupPct: Prisma.Decimal;
    agentRub: Prisma.Decimal;
    warehousePortUsd: Prisma.Decimal;
    fobUsd: Prisma.Decimal;
    portMskRub: Prisma.Decimal;
    extraLogisticsRub: Prisma.Decimal;
  }): PricingProfileCalcInput {
    return this.profileEntityToCalc(row);
  }

  /**
   * Курсы EXW и подписи стран для витрины.
   * Курс — из основного EXW-профиля страны, иначе FCA, иначе DDP.
   * hasFca — есть основной FCA-профиль (подпись под стрелкой на витрине).
   */
  async listPublicMarkets() {
    const defaults = await this.prisma.pricingProfile.findMany({
      where: { isDefault: true },
      select: { market: true, incoterm: true, cnyRate: true },
    });
    return PRICING_MARKETS.map((code) => {
      const meta = PRICING_MARKET_META[code];
      const exw = defaults.find((p) => p.market === code && p.incoterm === 'EXW');
      const fca = defaults.find((p) => p.market === code && p.incoterm === 'FCA');
      const ddp = defaults.find((p) => p.market === code && p.incoterm === 'DDP');
      const row = exw ?? fca ?? ddp;
      return {
        code,
        label: meta.label,
        shortLabel: meta.shortLabel,
        currency: meta.currency,
        destination: meta.destination,
        cnyRate: row ? row.cnyRate.toNumber() : null,
        hasFca: Boolean(fca),
      };
    });
  }

  /**
   * Основной профиль страны и Incoterm.
   * Подбор и сохранённая цена в ₽ остаются на РФ/DDP, если аргументы не переданы.
   */
  async findDefaultProfile(
    market: PricingMarketCode = 'RU',
    incoterm: PricingIncotermCode = 'DDP',
  ) {
    return this.prisma.pricingProfile.findFirst({
      where: { isDefault: true, market, incoterm },
      orderBy: { updatedAt: 'desc' },
    });
  }

  /** Загрузить основной профиль один раз для пакетного расчёта КП. */
  async loadDefaultProfileCalcContext(): Promise<
    | { ok: true; calcIn: PricingProfileCalcInput; profileUpdatedAt: Date }
    | { ok: false; error: 'NO_PROFILE' }
  > {
    const profile = await this.findDefaultProfile();
    if (!profile) return { ok: false, error: 'NO_PROFILE' };
    return {
      ok: true,
      calcIn: this.profileEntityToCalc(profile),
      profileUpdatedAt: profile.updatedAt,
    };
  }

  batchForwardRetailFromProfileCalc(
    calcIn: PricingProfileCalcInput,
    lines: SourcingKpForwardLineInput[],
  ) {
    return batchForwardRetailFromProfileCalc(calcIn, lines);
  }

  forwardRetailFromProfileCalc(
    calcIn: PricingProfileCalcInput,
    dto: SourcingKpForwardLineInput,
  ) {
    return forwardRetailFromProfileCalc(calcIn, dto);
  }

  reverseRetailToCnyFromProfileCalc(
    calcIn: PricingProfileCalcInput,
    dto: { retailRub: number; weightKg?: number; volumeM3?: number },
  ) {
    return reverseRetailToCnyFromProfileCalc(calcIn, dto);
  }

  /**
   * Профиль по пересечению категорий товара и Incoterm;
   * при нескольких совпадениях — не основной (специфичный) первым.
   * Нет пересечения (или категорий нет) — основной профиль `(market, incoterm)`.
   */
  async findProfileForCategoryIds(
    categoryIds: string[],
    market: PricingMarketCode = 'RU',
    incoterm: PricingIncotermCode = 'DDP',
  ) {
    const uniq = [...new Set(categoryIds.filter(Boolean))];
    const include = { categories: { select: { categoryId: true } } } as const;
    if (uniq.length) {
      const matched = await this.prisma.pricingProfile.findFirst({
        where: {
          market,
          incoterm,
          categories: { some: { categoryId: { in: uniq } } },
        },
        orderBy: [{ isDefault: 'asc' }, { sortOrder: 'asc' }],
        include,
      });
      if (matched) return matched;
    }
    return this.prisma.pricingProfile.findFirst({
      where: { isDefault: true, market, incoterm },
      orderBy: { updatedAt: 'desc' },
      include,
    });
  }

  /** Онлайн-расчёт цены для админки товара. */
  async previewRetailPrice(dto: {
    categoryIds: string[];
    costPriceCny: number;
    weightKg: number;
    volumeM3: number;
    exwMarkupPct?: number | null;
    market?: PricingMarketCode;
  }): Promise<
    | { ok: true; retailRub: number; mskRub: number }
    | { ok: false; error: 'NO_PROFILE' | 'INVALID_INPUT' }
  > {
    const { categoryIds, costPriceCny, weightKg, volumeM3, exwMarkupPct, market } = dto;
    if (
      !Number.isFinite(costPriceCny) ||
      costPriceCny <= 0 ||
      !Number.isFinite(weightKg) ||
      weightKg <= 0 ||
      !Number.isFinite(volumeM3) ||
      volumeM3 <= 0
    ) {
      return { ok: false, error: 'INVALID_INPUT' };
    }
    const mkt = market ?? 'RU';
    const profile = await this.findProfileForCategoryIds(categoryIds, mkt, 'DDP');
    if (!profile) return { ok: false, error: 'NO_PROFILE' };

    let markup = exwMarkupPct;
    if (markup == null || !Number.isFinite(markup)) {
      const exwProfile = await this.findProfileForCategoryIds(categoryIds, mkt, 'EXW');
      markup = exwProfile?.markupPct?.toNumber() ?? 0;
    }

    const calcIn = this.profileEntityToCalc(profile);
    const { retailRub, mskRub } = calcMskAndRetailRub(calcIn, {
      costPriceCny,
      grossWeightKg: weightKg,
      volumeM3,
      exwMarkupPct: markup,
    });
    return { ok: true, retailRub, mskRub };
  }

  /** Прямой расчёт розницы ₽ из ¥ по основному профилю (КП заявки на подбор). */
  async forwardRetailFromDefaultProfile(dto: {
    costPriceCny: number;
    weightKg: number;
    volumeM3: number;
    exwMarkupPct?: number | null;
  }): Promise<
    | { ok: true; retailRub: number; mskRub: number; shareS: number }
    | { ok: false; error: 'NO_PROFILE' | 'INVALID_INPUT' }
  > {
    const ctx = await this.loadDefaultProfileCalcContext();
    if (!ctx.ok) return { ok: false, error: 'NO_PROFILE' };
    const forward = forwardRetailFromProfileCalc(ctx.calcIn, dto);
    if (!forward.ok) return { ok: false, error: 'INVALID_INPUT' };
    return forward;
  }

  /** Пакетный прямой расчёт ₽ по основному профилю (превью КП). */
  async batchForwardRetailFromDefaultProfile(lines: SourcingKpForwardLineInput[]): Promise<
    | {
        ok: true;
        results: Array<
          | { ok: true; retailRub: number; mskRub: number; shareS: number }
          | { ok: false; error: 'INVALID_INPUT' }
        >;
      }
    | { ok: false; error: 'NO_PROFILE' }
  > {
    const ctx = await this.loadDefaultProfileCalcContext();
    if (!ctx.ok) return { ok: false, error: 'NO_PROFILE' };
    return { ok: true, results: this.batchForwardRetailFromProfileCalc(ctx.calcIn, lines) };
  }

  /** Обратный расчёт ¥ из розничного бюджета (заявка на подбор, админка).
   *  ¥ считается по типовым габаритам (30 кг / 0,15 м³); вес и объём из запроса
   *  используются для прямой проверки — укладывается ли бюджет при этих габаритах. */
  async reverseRetailToCny(dto: {
    retailRub: number;
    weightKg?: number;
    volumeM3?: number;
    exwMarkupPct?: number | null;
  }): Promise<
    | {
        ok: true;
        costPriceCny: number;
        mskRub: number;
        retailRub: number;
        retailAtDims: number;
        fitsBudget: boolean;
        shareS: number;
        weightKg: number;
        volumeM3: number;
        typicalWeightKg: number;
        typicalVolumeM3: number;
      }
    | { ok: false; error: 'NO_PROFILE' | 'INVALID_INPUT' | 'NEGATIVE_CNY' }
  > {
    const ctx = await this.loadDefaultProfileCalcContext();
    if (!ctx.ok) return { ok: false, error: 'NO_PROFILE' };
    const reverse = reverseRetailToCnyFromProfileCalc(ctx.calcIn, dto);
    if (!reverse.ok) return reverse;
    return reverse;
  }

  private profileEntityToCalc(row: {
    containerType: string;
    containerMaxWeightKg: Prisma.Decimal | null;
    containerMaxVolumeM3: Prisma.Decimal | null;
    cnyRate: Prisma.Decimal;
    usdRate: Prisma.Decimal;
    eurRate: Prisma.Decimal;
    transferCommissionPct: Prisma.Decimal;
    customsAdValoremPct: Prisma.Decimal;
    customsWeightPct: Prisma.Decimal;
    vatPct: Prisma.Decimal;
    markupPct: Prisma.Decimal;
    agentRub: Prisma.Decimal;
    warehousePortUsd: Prisma.Decimal;
    fobUsd: Prisma.Decimal;
    portMskRub: Prisma.Decimal;
    extraLogisticsRub: Prisma.Decimal;
  }): PricingProfileCalcInput {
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
  }

  private normalizeUpsertFields(
    incoterm: PricingIncotermCode,
    dto: UpsertPricingProfileDto,
  ): {
    containerType: string;
    containerMaxWeightKg?: number | null;
    containerMaxVolumeM3?: number | null;
    cnyRate: number;
    usdRate: number;
    eurRate: number;
    transferCommissionPct: number;
    customsAdValoremPct: number;
    customsWeightPct: number;
    vatPct: number;
    markupPct: number;
    agentRub: number;
    warehousePortUsd: number;
    fobUsd: number;
    portMskRub: number;
    extraLogisticsRub: number;
  } {
    const requireNum = (value: number | undefined, label: string): number => {
      if (value == null || !Number.isFinite(value) || value < 0) {
        throw new BadRequestException(`Укажите ${label}`);
      }
      return value;
    };

    if (isShortIncoterm(incoterm)) {
      return {
        containerType: SHORT_INCOTERM_DEFAULTS.containerType,
        containerMaxWeightKg: null,
        containerMaxVolumeM3: null,
        cnyRate: requireNum(dto.cnyRate, 'курс CNY'),
        usdRate: requireNum(dto.usdRate, 'курс USD'),
        eurRate: requireNum(dto.eurRate, 'курс EUR'),
        transferCommissionPct: SHORT_INCOTERM_DEFAULTS.transferCommissionPct,
        customsAdValoremPct: SHORT_INCOTERM_DEFAULTS.customsAdValoremPct,
        customsWeightPct: SHORT_INCOTERM_DEFAULTS.customsWeightPct,
        vatPct: SHORT_INCOTERM_DEFAULTS.vatPct,
        markupPct: requireNum(dto.markupPct, 'наценку'),
        agentRub: SHORT_INCOTERM_DEFAULTS.agentRub,
        warehousePortUsd: SHORT_INCOTERM_DEFAULTS.warehousePortUsd,
        fobUsd: SHORT_INCOTERM_DEFAULTS.fobUsd,
        portMskRub: SHORT_INCOTERM_DEFAULTS.portMskRub,
        extraLogisticsRub: SHORT_INCOTERM_DEFAULTS.extraLogisticsRub,
      };
    }

    return {
      containerType: String(dto.containerType ?? '').trim() || '40',
      containerMaxWeightKg: dto.containerMaxWeightKg,
      containerMaxVolumeM3: dto.containerMaxVolumeM3,
      cnyRate: requireNum(dto.cnyRate, 'курс CNY'),
      usdRate: requireNum(dto.usdRate, 'курс USD'),
      eurRate: requireNum(dto.eurRate, 'курс EUR'),
      transferCommissionPct: requireNum(dto.transferCommissionPct, 'комиссию перевода'),
      customsAdValoremPct: requireNum(dto.customsAdValoremPct, 'адвалорную пошлину'),
      customsWeightPct: requireNum(dto.customsWeightPct, 'пошлину по весу'),
      vatPct: requireNum(dto.vatPct, 'НДС'),
      markupPct: requireNum(dto.markupPct, 'наценку'),
      agentRub: requireNum(dto.agentRub, 'агентские'),
      warehousePortUsd: requireNum(dto.warehousePortUsd, 'склад у порта'),
      fobUsd: requireNum(dto.fobUsd, 'FOB'),
      portMskRub: requireNum(dto.portMskRub, 'порт → склад'),
      extraLogisticsRub: requireNum(dto.extraLogisticsRub, 'доп. логистику'),
    };
  }

  private normOptionalContainerMax(raw: number | null | undefined): Prisma.Decimal | null {
    if (raw == null || !Number.isFinite(raw) || raw <= 0) return null;
    return new Prisma.Decimal(raw);
  }

  /** Оба заданы или оба пустые (тогда берутся стандартные 40'/20'). */
  private assertContainerPair(
    w: Prisma.Decimal | null,
    v: Prisma.Decimal | null,
  ): void {
    const hasW = w != null;
    const hasV = v != null;
    if (hasW !== hasV) {
      throw new BadRequestException(
        'Укажите оба параметра контейнера (max вес и max объём) или оставьте оба пустыми',
      );
    }
  }

  private assertContainer(t: string) {
    const s = String(t).trim();
    if (s !== '40' && s !== '20') {
      throw new BadRequestException('containerType должен быть "40" или "20"');
    }
  }

  private async assertCategoriesExist(ids: string[]) {
    if (!ids.length) {
      throw new BadRequestException('Выберите хотя бы одну категорию');
    }
    const rows = await this.prisma.category.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    if (rows.length !== ids.length) {
      throw new BadRequestException('Некоторые категории не найдены');
    }
  }
}
