import { Injectable } from '@nestjs/common';
import { Prisma, ProductPriceMode } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  collectProductCategoryIds,
  priceToNumber,
} from '../../meilisearch/product-search-doc';
import { UserGroupProfileResolverService } from '../user-group-profiles/user-group-profile-resolver.service';
import { calcMskAndRetailRub, type PricingProfileCalcInput } from './pricing-calculation';
import { PricingAdminService } from './pricing-admin.service';
import { exwYuan, parsePricingMarket, type PricingMarketCode } from './pricing-markets';

type VariantForTier = {
  price: Prisma.Decimal;
  priceMode: ProductPriceMode;
  costPriceCny: Prisma.Decimal | null;
  exwMarkupPct?: Prisma.Decimal | null;
  weightKg: Prisma.Decimal | null;
  volumeLiters: Prisma.Decimal | null;
};

function calcFormulaRetailRub(
  variant: VariantForTier,
  calcIn: PricingProfileCalcInput,
): number | null {
  if (variant.priceMode !== ProductPriceMode.FORMULA) return null;
  const cny = variant.costPriceCny?.toNumber();
  const wkg = variant.weightKg?.toNumber();
  const vm3 = variant.volumeLiters?.toNumber();
  if (
    cny == null ||
    !Number.isFinite(cny) ||
    cny <= 0 ||
    wkg == null ||
    !Number.isFinite(wkg) ||
    wkg <= 0 ||
    vm3 == null ||
    !Number.isFinite(vm3) ||
    vm3 <= 0
  ) {
    return null;
  }
  const { retailRub } = calcMskAndRetailRub(calcIn, {
    costPriceCny: cny,
    exwMarkupPct: variant.exwMarkupPct?.toNumber(),
    grossWeightKg: wkg,
    volumeM3: vm3,
  });
  return retailRub > 0 ? retailRub : null;
}

function variantDisplayPriceRub(
  variant: VariantForTier,
  tierApplies: boolean,
  tierCalcIn: PricingProfileCalcInput | null,
): number {
  if (tierApplies && tierCalcIn) {
    const tier = calcFormulaRetailRub(variant, tierCalcIn);
    if (tier != null) return tier;
  }
  return priceToNumber(variant.price);
}

/**
 * DDP витрины и новой строки заказа.
 * FORMULA без tier берёт живую формулу с наценкой себес, а не устаревшую колонку price.
 * Цена группы остаётся, если она отличается и от колонки, и от формулы профиля.
 */
export function publicDdpRub(
  variant: Pick<VariantForTier, 'price' | 'priceMode'>,
  tierOrStored: number,
  live: number | null,
): number | null {
  const stored = priceToNumber(variant.price);
  const saved = tierOrStored > 0 ? tierOrStored : stored > 0 ? stored : null;
  if (variant.priceMode !== ProductPriceMode.FORMULA || live == null || !(live > 0)) {
    return saved;
  }
  const tierAdjusted =
    saved != null && Math.abs(saved - stored) > 0.5 && Math.abs(saved - live) > 0.5;
  return tierAdjusted ? saved : live;
}

type TierPricingContext = {
  tierProfile: NonNullable<Awaited<ReturnType<PricingAdminService['findProfileById']>>>;
  tierCalcIn: PricingProfileCalcInput;
};

/**
 * Фаза 3: tier-цены для участников группы с `pricingProfileId`.
 * FORMULA — пересчёт на лету; MANUAL — цена из БД.
 */
@Injectable()
export class CatalogTierPricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricingAdmin: PricingAdminService,
    private readonly profileResolver: UserGroupProfileResolverService,
  ) {}

  private async loadTierContext(userId?: string): Promise<TierPricingContext | null> {
    if (!userId?.trim()) return null;
    const profileId = await this.profileResolver.resolveGroupPricingProfileIdForUser(userId);
    if (!profileId) return null;
    const tierProfile = await this.pricingAdmin.findProfileById(profileId);
    if (!tierProfile) return null;
    return {
      tierProfile,
      tierCalcIn: this.pricingAdmin.profileToCalcInput(tierProfile),
    };
  }

  /** Цены вариантов с учётом tier-профиля группы (порядок как у `variants`). */
  resolveVariantDisplayPrices(
    tierContext: TierPricingContext | null,
    categoryId: string,
    productCategories: { categoryId: string }[],
    variants: VariantForTier[],
  ): number[] {
    if (!tierContext) {
      return variants.map((v) => priceToNumber(v.price));
    }
    const categoryIds = collectProductCategoryIds(categoryId, productCategories);
    const tierApplies = this.pricingAdmin.profileAppliesToCategoryIds(
      tierContext.tierProfile,
      categoryIds,
    );
    const tierCalc = tierApplies ? tierContext.tierCalcIn : null;
    return variants.map((v) => variantDisplayPriceRub(v, tierApplies, tierCalc));
  }

  async resolveVariantDisplayPricesForUser(
    userId: string | undefined,
    categoryId: string,
    productCategories: { categoryId: string }[],
    variants: VariantForTier[],
  ): Promise<number[]> {
    const tierContext = await this.loadTierContext(userId);
    return this.resolveVariantDisplayPrices(tierContext, categoryId, productCategories, variants);
  }

  /**
   * Цена строки черновика заказа: tier для FORMULA, фиксируется в `OrderItem.price`.
   */
  async resolveOrderLineUnitPriceRub(
    userId: string,
    productId: string,
    productVariantId: string | null,
    snapshot: Record<string, unknown> | null,
    marketRaw?: string | null,
  ): Promise<number> {
    const variantSelect = {
      price: true,
      priceMode: true,
      costPriceCny: true,
      exwMarkupPct: true,
      weightKg: true,
      volumeLiters: true,
      product: {
        select: {
          categoryId: true,
          productCategories: { select: { categoryId: true } },
        },
      },
    } as const;

    const market = parsePricingMarket(marketRaw);
    const priceForVariant = async (
      variant: VariantForTier & {
        product: { categoryId: string; productCategories: { categoryId: string }[] };
      },
    ): Promise<number> => {
      const stored = priceToNumber(variant.price);
      if (market !== 'RU') return stored > 0 ? stored : 0;
      const [displayPrice] = await this.resolveVariantDisplayPricesForUser(
        userId,
        variant.product.categoryId,
        variant.product.productCategories,
        [variant],
      );
      const [quote] = await this.quoteVariantsForMarket(
        market,
        variant.product.categoryId,
        variant.product.productCategories,
        [variant],
      );
      const ddp = publicDdpRub(variant, displayPrice, quote?.ddpAmount ?? null);
      return ddp != null && ddp > 0 ? ddp : stored;
    };

    if (productVariantId) {
      const v = await this.prisma.productVariant.findFirst({
        where: { id: productVariantId, productId, isActive: true },
        select: variantSelect,
      });
      if (v) {
        const unit = await priceForVariant(v);
        if (unit > 0) return unit;
      }
    }

    const min = snapshot?.catalogPriceMinRub;
    const max = snapshot?.catalogPriceMaxRub;
    if (typeof min === 'number' && Number.isFinite(min) && min > 0) {
      return min;
    }
    if (typeof max === 'number' && Number.isFinite(max) && max > 0) {
      return max;
    }

    const def = await this.prisma.productVariant.findFirst({
      where: { productId, isActive: true },
      orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }],
      select: variantSelect,
    });
    if (def) {
      const unit = await priceForVariant(def);
      if (unit > 0) return unit;
    }
    return 0;
  }

  listPublicMarkets() {
    return this.pricingAdmin.listPublicMarkets();
  }

  /** Минимальный EXW ¥ по активным вариантам. Карточка конвертирует его в валюту страны. */
  async attachExwCnyMin<T extends Record<string, unknown>>(hits: T[]): Promise<T[]> {
    if (!hits.length) return hits;
    const productIds = [
      ...new Set(
        hits
          .map((h) => h.id)
          .filter((id): id is string => typeof id === 'string' && !!id.trim()),
      ),
    ];
    if (!productIds.length) return hits;
    const variants = await this.prisma.productVariant.findMany({
      where: { productId: { in: productIds }, isActive: true },
      select: { productId: true, costPriceCny: true, exwMarkupPct: true },
    });
    const minByProduct = new Map<string, number>();
    for (const variant of variants) {
      const cost = variant.costPriceCny?.toNumber();
      if (cost == null || !Number.isFinite(cost) || cost <= 0) continue;
      const exw = exwYuan(cost, variant.exwMarkupPct?.toNumber());
      const prev = minByProduct.get(variant.productId);
      if (prev == null || exw < prev) minByProduct.set(variant.productId, exw);
    }
    return hits.map((hit) => {
      const id = hit.id;
      if (typeof id !== 'string') return hit;
      const exwCnyMin = minByProduct.get(id) ?? null;
      return { ...hit, exwCnyMin };
    });
  }

  /**
   * EXW и DDP выбранной страны для вариантов PDP.
   * DDP есть, если для страны и категории есть профиль. Ручная цена в рублях — DDP только для РФ.
   */
  async quoteVariantsForMarket(
    marketRaw: string | undefined,
    categoryId: string,
    productCategories: { categoryId: string }[],
    variants: VariantForTier[],
  ): Promise<{ exwCny: number | null; ddpAmount: number | null }[]> {
    const market: PricingMarketCode = parsePricingMarket(marketRaw);
    const categoryIds = collectProductCategoryIds(categoryId, productCategories);
    const profile = await this.pricingAdmin.findProfileForCategoryIds(categoryIds, market);
    const calcIn = profile ? this.pricingAdmin.profileToCalcInput(profile) : null;
    return variants.map((variant) => {
      const cost = variant.costPriceCny?.toNumber();
      const exwCny =
        cost != null && Number.isFinite(cost) && cost > 0
          ? exwYuan(cost, variant.exwMarkupPct?.toNumber())
          : null;
      if (variant.priceMode === ProductPriceMode.FORMULA && calcIn) {
        const ddp = calcFormulaRetailRub(variant, calcIn);
        return { exwCny, ddpAmount: ddp };
      }
      if (market === 'RU' && variant.priceMode === ProductPriceMode.MANUAL) {
        const stored = priceToNumber(variant.price);
        return { exwCny, ddpAmount: stored > 0 ? stored : null };
      }
      return { exwCny, ddpAmount: null };
    });
  }

  /**
   * Обогащает hits поиска/листинга: `price`, `priceMin`, `priceMax`, `sortPrice`.
   * EXW в юанях добавляется всегда. Tier-цены — только для участника группы.
   */
  async enrichSearchHits<T extends Record<string, unknown>>(
    hits: T[],
    userId?: string,
  ): Promise<T[]> {
    const withExw = await this.attachExwCnyMin(hits);
    if (!userId?.trim() || withExw.length === 0) return withExw;

    const tierContext = await this.loadTierContext(userId);
    if (!tierContext) return withExw;

    const productIds = [
      ...new Set(
        withExw
          .map((h) => h.id)
          .filter((id): id is string => typeof id === 'string' && !!id.trim()),
      ),
    ];
    if (!productIds.length) return withExw;

    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, isActive: true },
      select: {
        id: true,
        categoryId: true,
        productCategories: { select: { categoryId: true } },
        variants: {
          where: { isActive: true },
          select: {
            price: true,
            priceMode: true,
            costPriceCny: true,
            exwMarkupPct: true,
            weightKg: true,
            volumeLiters: true,
          },
        },
      },
    });

    const rangeByProductId = new Map<string, { min: number; max: number }>();
    for (const product of products) {
      const prices = this.resolveVariantDisplayPrices(
        tierContext,
        product.categoryId,
        product.productCategories,
        product.variants,
      ).filter((n) => n > 0);
      if (!prices.length) continue;
      rangeByProductId.set(product.id, {
        min: Math.min(...prices),
        max: Math.max(...prices),
      });
    }

    return withExw.map((hit) => {
      const id = hit.id;
      if (typeof id !== 'string') return hit;
      const range = rangeByProductId.get(id);
      if (!range) return hit;
      return {
        ...hit,
        priceMin: range.min,
        priceMax: range.max,
        sortPrice: range.min,
        price: range.min,
      };
    });
  }
}
