import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, ProductPriceMode } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ProductSearchIndexService } from '../../meilisearch/product-search-index.service';
import { PricingAdminService } from './pricing-admin.service';
import { calcMskAndRetailRub } from './pricing-calculation';

export type VariantPricingInput = {
  price?: number | null;
  priceMode?: 'manual' | 'formula';
  costPriceCny?: number | null;
  weightKg?: number | null;
  volumeLiters?: number | null;
};

@Injectable()
export class CatalogVariantPricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricingAdmin: PricingAdminService,
    private readonly productSearchIndex: ProductSearchIndexService,
  ) {}

  /** Объём в м³ из поля формы (вручную). Пишется в ProductVariant.volumeLiters (misnamed). */
  normalizeOptionalVolumeM3(raw: number | null | undefined): Prisma.Decimal | null {
    if (raw == null || !Number.isFinite(raw) || raw < 0) return null;
    return new Prisma.Decimal(raw);
  }

  async resolveVariantPriceForWrite(
    dto: VariantPricingInput,
    categoryIdsForMatch: string[],
  ): Promise<{
    price: Prisma.Decimal;
    priceMode: ProductPriceMode;
    costPriceCny: Prisma.Decimal | null;
  }> {
    const mode =
      dto.priceMode === 'formula' ? ProductPriceMode.FORMULA : ProductPriceMode.MANUAL;

    const costRaw = dto.costPriceCny;
    const costDec =
      costRaw != null && Number.isFinite(costRaw) && costRaw > 0
        ? new Prisma.Decimal(costRaw)
        : null;

    if (mode === ProductPriceMode.MANUAL) {
      const p = dto.price ?? 0;
      return {
        price: new Prisma.Decimal(p),
        priceMode: mode,
        costPriceCny: costDec,
      };
    }

    const cny = costRaw;
    const wkg = dto.weightKg;
    const vm3 = dto.volumeLiters;
    if (cny == null || !Number.isFinite(cny) || cny <= 0) {
      throw new BadRequestException('Укажите закупочную цену в юанях (CNY) для расчёта по формуле');
    }
    if (wkg == null || !Number.isFinite(wkg) || wkg <= 0) {
      throw new BadRequestException('Укажите вес брутто (кг) для расчёта по формуле');
    }
    if (vm3 == null || !Number.isFinite(vm3) || vm3 <= 0) {
      throw new BadRequestException('Укажите объём брутто (м³) для расчёта по формуле');
    }

    const profile = await this.pricingAdmin.findProfileForCategoryIds(
      categoryIdsForMatch,
      'RU',
      'DDP',
    );
    if (!profile) {
      throw new BadRequestException(
        'Нет профиля ценообразования для категорий этого товара. Создайте профиль в Настройки → Ценообразование.',
      );
    }

    // DDP не зависит от EXW/бренда: в формулу идёт голый себес ¥ с карточки.
    const { retailRub } = calcMskAndRetailRub(this.pricingAdmin.profileToCalcInput(profile), {
      costPriceCny: cny,
      exwMarkupPct: 0,
      grossWeightKg: wkg,
      volumeM3: vm3,
    });

    return {
      price: new Prisma.Decimal(retailRub),
      priceMode: ProductPriceMode.FORMULA,
      costPriceCny: new Prisma.Decimal(cny),
    };
  }

  async recalculateAllFormulaProductPrices(): Promise<void> {
    const variants = await this.prisma.productVariant.findMany({
      where: { priceMode: ProductPriceMode.FORMULA },
      select: {
        id: true,
        productId: true,
        costPriceCny: true,
        weightKg: true,
        volumeLiters: true,
        product: {
          select: {
            categoryId: true,
            productCategories: { select: { categoryId: true } },
          },
        },
      },
    });

    type ProfileRow = NonNullable<
      Awaited<ReturnType<PricingAdminService['findProfileForCategoryIds']>>
    >;
    const profileByCatKey = new Map<string, ProfileRow | null>();
    const updates: { id: string; productId: string; retailRub: number }[] = [];

    for (const v of variants) {
      const cny = v.costPriceCny?.toNumber();
      const wkg = v.weightKg?.toNumber();
      const vm3 = v.volumeLiters?.toNumber();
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
        continue;
      }
      const categoryIds = [
        v.product.categoryId,
        ...v.product.productCategories.map((c) => c.categoryId),
      ];
      const catKey = [...new Set(categoryIds)].sort().join(',');
      let profile = profileByCatKey.get(catKey);
      if (profile === undefined) {
        profile =
          (await this.pricingAdmin.findProfileForCategoryIds(categoryIds, 'RU', 'DDP')) ?? null;
        profileByCatKey.set(catKey, profile);
      }
      if (!profile) continue;
      const { retailRub } = calcMskAndRetailRub(this.pricingAdmin.profileToCalcInput(profile), {
        costPriceCny: cny,
        exwMarkupPct: 0,
        grossWeightKg: wkg,
        volumeM3: vm3,
      });
      updates.push({ id: v.id, productId: v.productId, retailRub });
    }

    const CHUNK = 50;
    for (let i = 0; i < updates.length; i += CHUNK) {
      const chunk = updates.slice(i, i + CHUNK);
      await Promise.all(
        chunk.map((u) =>
          this.prisma.productVariant.update({
            where: { id: u.id },
            data: { price: new Prisma.Decimal(u.retailRub) },
          }),
        ),
      );
    }

    const touchedProducts = new Set(updates.map((u) => u.productId));
    for (const pid of touchedProducts) {
      void this.productSearchIndex.syncProduct(pid);
    }
  }
}
