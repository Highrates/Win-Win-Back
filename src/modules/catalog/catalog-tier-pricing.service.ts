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
import {
  exwYuan,
  parsePricingMarket,
  PRICING_MARKET_META,
  type PricingMarketCode,
} from './pricing-markets';
import type { OrderLinePriceCurrency } from '@win-win/order-item-snapshot';

type VariantForTier = {
  price: Prisma.Decimal;
  priceMode: ProductPriceMode;
  costPriceCny: Prisma.Decimal | null;
  weightKg: Prisma.Decimal | null;
  volumeLiters: Prisma.Decimal | null;
};

function calcFormulaRetailRub(
  variant: VariantForTier,
  calcIn: PricingProfileCalcInput,
  exwMarkupPct = 0,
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
    exwMarkupPct,
    grossWeightKg: wkg,
    volumeM3: vm3,
  });
  return retailRub > 0 ? retailRub : null;
}

function variantDisplayPriceRub(
  variant: VariantForTier,
  tierApplies: boolean,
  tierCalcIn: PricingProfileCalcInput | null,
  exwMarkupPct = 0,
): number {
  if (tierApplies && tierCalcIn) {
    const tier = calcFormulaRetailRub(variant, tierCalcIn, exwMarkupPct);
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
    exwMarkupPct = 0,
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
    return variants.map((v) => variantDisplayPriceRub(v, tierApplies, tierCalc, exwMarkupPct));
  }

  async resolveVariantDisplayPricesForUser(
    userId: string | undefined,
    categoryId: string,
    productCategories: { categoryId: string }[],
    variants: VariantForTier[],
  ): Promise<number[]> {
    const tierContext = await this.loadTierContext(userId);
    const categoryIds = collectProductCategoryIds(categoryId, productCategories);
    const exwProfile = await this.pricingAdmin.findProfileForCategoryIds(
      categoryIds,
      'RU',
      'EXW',
    );
    const exwMarkupPct = exwProfile?.markupPct?.toNumber() ?? 0;
    return this.resolveVariantDisplayPrices(
      tierContext,
      categoryId,
      productCategories,
      variants,
      exwMarkupPct,
    );
  }

  /**
   * Цена строки черновика заказа.
   * DDP РФ → ₽; DDP вне РФ → валюта рынка (живой quote, не колонка ₽);
   * EXW → ¥ (себес × наценка EXW-профиля), как PDP.
   */
  async resolveOrderLineUnitAmount(
    userId: string,
    productId: string,
    productVariantId: string | null,
    snapshot: Record<string, unknown> | null,
    marketRaw?: string | null,
    incoterm: 'EXW' | 'DDP' = 'DDP',
  ): Promise<{ amount: number; incoterm: 'EXW' | 'DDP'; currency: OrderLinePriceCurrency }> {
    const market = parsePricingMarket(marketRaw);
    if (incoterm === 'EXW') {
      const amount = await this.resolveOrderLineUnitPriceCny(
        productId,
        productVariantId,
        snapshot,
        marketRaw,
      );
      return { amount, incoterm: 'EXW', currency: 'CNY' };
    }
    const amount = await this.resolveOrderLineUnitPriceRub(
      userId,
      productId,
      productVariantId,
      snapshot,
      marketRaw,
    );
    const currency: OrderLinePriceCurrency =
      market === 'RU' ? 'RUB' : PRICING_MARKET_META[market].currency;
    return { amount, incoterm: 'DDP', currency };
  }

  /** EXW ¥ за единицу — тот же путь, что PDP `quoteVariantsForMarket`. */
  async resolveOrderLineUnitPriceCny(
    productId: string,
    productVariantId: string | null,
    snapshot: Record<string, unknown> | null,
    marketRaw?: string | null,
  ): Promise<number> {
    const variantSelect = {
      price: true,
      priceMode: true,
      costPriceCny: true,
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
    const exwForVariant = async (
      variant: VariantForTier & {
        product: { categoryId: string; productCategories: { categoryId: string }[] };
      },
    ): Promise<number> => {
      const [quote] = await this.quoteVariantsForMarket(
        market,
        variant.product.categoryId,
        variant.product.productCategories,
        [variant],
      );
      const exw = quote?.exwCny;
      return exw != null && exw > 0 ? exw : 0;
    };

    if (productVariantId) {
      const v = await this.prisma.productVariant.findFirst({
        where: { id: productVariantId, productId, isActive: true },
        select: variantSelect,
      });
      if (v) {
        const unit = await exwForVariant(v);
        if (unit > 0) return unit;
      }
    }

    const snapExw = snapshot?.exwCny;
    if (typeof snapExw === 'number' && Number.isFinite(snapExw) && snapExw > 0) {
      return snapExw;
    }

    const def = await this.prisma.productVariant.findFirst({
      where: { productId, isActive: true },
      orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }],
      select: variantSelect,
    });
    if (def) {
      const unit = await exwForVariant(def);
      if (unit > 0) return unit;
    }
    return 0;
  }

  /**
   * DDP ₽ строки черновика: tier для FORMULA, фиксируется в `OrderItem.price`.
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
      const [quote] = await this.quoteVariantsForMarket(
        market,
        variant.product.categoryId,
        variant.product.productCategories,
        [variant],
      );
      // Вне РФ: только живой DDP рынка (валюта профиля), не колонка ₽ РФ.
      if (market !== 'RU') {
        const ddp = quote?.ddpAmount;
        return ddp != null && ddp > 0 ? ddp : 0;
      }
      const [displayPrice] = await this.resolveVariantDisplayPricesForUser(
        userId,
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

  /**
   * Минимальный EXW ¥ по productId.
   * Наценка — из EXW-профиля рынка (как PDP); нет профиля страны — fallback RU.
   */
  async minExwCnyByProductIds(
    productIdsInput: string[],
    marketRaw?: string | null,
  ): Promise<Map<string, number | null>> {
    const market = parsePricingMarket(marketRaw);
    const productIds = [
      ...new Set(productIdsInput.map((id) => id.trim()).filter(Boolean)),
    ];
    const out = new Map<string, number | null>();
    if (!productIds.length) return out;

    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        categoryId: true,
        productCategories: { select: { categoryId: true } },
        variants: {
          where: { isActive: true },
          select: { costPriceCny: true },
        },
      },
    });
    const markupByKey = new Map<string, number>();
    for (const product of products) {
      const categoryIds = collectProductCategoryIds(
        product.categoryId,
        product.productCategories,
      );
      const key = `${market}|${categoryIds.slice().sort().join('|')}`;
      let markup = markupByKey.get(key);
      if (markup == null) {
        const exwProfileMarket = await this.pricingAdmin.findProfileForCategoryIds(
          categoryIds,
          market,
          'EXW',
        );
        const exwProfile =
          exwProfileMarket ??
          (market !== 'RU'
            ? await this.pricingAdmin.findProfileForCategoryIds(categoryIds, 'RU', 'EXW')
            : null);
        markup = exwProfile?.markupPct?.toNumber() ?? 0;
        markupByKey.set(key, markup);
      }
      let min: number | null = null;
      for (const variant of product.variants) {
        const cost = variant.costPriceCny?.toNumber();
        if (cost == null || !Number.isFinite(cost) || cost <= 0) continue;
        const exw = exwYuan(cost, markup);
        if (!(exw > 0)) continue;
        min = min == null ? exw : Math.min(min, exw);
      }
      out.set(product.id, min);
    }
    for (const id of productIds) {
      if (!out.has(id)) out.set(id, null);
    }
    return out;
  }

  /** Минимальный EXW ¥ по активным вариантам. Карточка конвертирует его в валюту страны. */
  async attachExwCnyMin<T extends Record<string, unknown>>(
    hits: T[],
    marketRaw?: string | null,
  ): Promise<T[]> {
    if (!hits.length) return hits;
    const productIds = [
      ...new Set(
        hits
          .map((h) => h.id)
          .filter((id): id is string => typeof id === 'string' && !!id.trim()),
      ),
    ];
    if (!productIds.length) return hits;
    const minByProduct = await this.minExwCnyByProductIds(productIds, marketRaw);
    return hits.map((hit) => {
      const id = hit.id;
      if (typeof id !== 'string') return hit;
      return { ...hit, exwCnyMin: minByProduct.get(id) ?? null };
    });
  }

  /**
   * EXW и DDP выбранной страны для вариантов PDP.
   * EXW-наценка — из EXW-профиля рынка. DDP — из DDP-профиля.
   * Ручная цена в рублях — DDP только для РФ.
   */
  async quoteVariantsForMarket(
    marketRaw: string | undefined,
    categoryId: string,
    productCategories: { categoryId: string }[],
    variants: VariantForTier[],
  ): Promise<{ exwCny: number | null; ddpAmount: number | null }[]> {
    const market: PricingMarketCode = parsePricingMarket(marketRaw);
    const categoryIds = collectProductCategoryIds(categoryId, productCategories);
    const [ddpProfile, exwProfileMarket] = await Promise.all([
      this.pricingAdmin.findProfileForCategoryIds(categoryIds, market, 'DDP'),
      this.pricingAdmin.findProfileForCategoryIds(categoryIds, market, 'EXW'),
    ]);
    const exwProfile =
      exwProfileMarket ??
      (market !== 'RU'
        ? await this.pricingAdmin.findProfileForCategoryIds(categoryIds, 'RU', 'EXW')
        : null);
    const calcIn = ddpProfile ? this.pricingAdmin.profileToCalcInput(ddpProfile) : null;
    const exwMarkupPct = exwProfile?.markupPct?.toNumber() ?? 0;
    return variants.map((variant) => {
      const cost = variant.costPriceCny?.toNumber();
      const exwCny =
        cost != null && Number.isFinite(cost) && cost > 0
          ? exwYuan(cost, exwMarkupPct)
          : null;
      if (variant.priceMode === ProductPriceMode.FORMULA && calcIn) {
        const ddp = calcFormulaRetailRub(variant, calcIn, exwMarkupPct);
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
    marketRaw?: string | null,
  ): Promise<T[]> {
    const withExw = await this.attachExwCnyMin(hits, marketRaw);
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
            weightKg: true,
            volumeLiters: true,
          },
        },
      },
    });

    const rangeByProductId = new Map<string, { min: number; max: number }>();
    const markupByKey = new Map<string, number>();
    for (const product of products) {
      const categoryIds = collectProductCategoryIds(
        product.categoryId,
        product.productCategories,
      );
      const key = categoryIds.slice().sort().join('|');
      let exwMarkupPct = markupByKey.get(key);
      if (exwMarkupPct == null) {
        const exwProfile = await this.pricingAdmin.findProfileForCategoryIds(
          categoryIds,
          'RU',
          'EXW',
        );
        exwMarkupPct = exwProfile?.markupPct?.toNumber() ?? 0;
        markupByKey.set(key, exwMarkupPct);
      }
      const prices = this.resolveVariantDisplayPrices(
        tierContext,
        product.categoryId,
        product.productCategories,
        product.variants,
        exwMarkupPct,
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
