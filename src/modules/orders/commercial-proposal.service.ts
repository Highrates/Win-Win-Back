import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CommercialProposalStatus,
  OrderStatus,
  PricingIncoterm,
  Prisma,
} from '@prisma/client';
import {
  orderLinePriceCurrencyFromSnapshot,
  withOrderLinePriceMeta,
  type OrderLinePriceCurrency,
} from '@win-win/order-item-snapshot';
import {
  KP_PUBLISH_ALLOWED_ORDER_STATUSES,
  KP_PUBLISH_NEXT_STATUSES,
} from '@win-win/order-status';
import {
  PRICING_MARKETS,
  PRICING_MARKET_META,
  type PricingMarketCode,
} from '@win-win/pricing-markets';
import { fetchAllowedMediaBuffer } from '../../common/media-fetch-allowlist';
import { PrismaService } from '../../prisma/prisma.service';
import { PricingAdminService } from '../catalog/pricing-admin.service';
import { forwardRetailFromProfileCalc } from '../catalog/sourcing-kp-pricing-calc';
import {
  calcCnyFromRetailRub,
  type PricingProfileCalcInput,
} from '../catalog/pricing-calculation';
import { OrderSettingsService } from '../order-settings/order-settings.service';
import {
  formatDisplayId,
  formatDimsMm,
  mergePatchIntoOrderSnapshot,
  orderItemToExportLine,
  orderKpLineToExportLine,
  pushFieldChange,
  snapshotAsRecord,
  volumeM3FromOrderSnapshot,
  weightFromSnapshot,
} from '../pi-excel/pi-excel-map';
import {
  matchOrderPatches,
  type OrderDraftLineForMerge,
} from '../pi-excel/pi-excel-merge';
import { PiExcelService } from '../pi-excel/pi-excel.service';
import type { PiExcelLineChange } from '../pi-excel/pi-excel.types';
import type { CommercialProposalLineInputDto, PublishCommercialProposalDto } from './dto/commercial-proposal.dto';
import { OrdersService } from './orders.service';

const KP_PUBLISH_ALLOWED = new Set<string>(KP_PUBLISH_ALLOWED_ORDER_STATUSES);
const KP_PUBLISH_NEXT = new Set<string>(KP_PUBLISH_NEXT_STATUSES);

function dec(n: number): Prisma.Decimal {
  return new Prisma.Decimal(Number.isFinite(n) ? n.toFixed(2) : '0');
}

function numFromDecimal(v: Prisma.Decimal | null | undefined): number {
  if (v == null) return 0;
  return Number(v);
}

@Injectable()
export class CommercialProposalService {
  private readonly logger = new Logger(CommercialProposalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly orderSettings: OrderSettingsService,
    private readonly piExcel: PiExcelService,
    private readonly config: ConfigService,
    private readonly pricingAdmin: PricingAdminService,
  ) {}

  /** DDP-валюта строки → рынок профиля (не путать UZS/KZT/BYN с RU/DDP). */
  private marketFromLineCurrency(currency: OrderLinePriceCurrency): PricingMarketCode {
    for (const code of PRICING_MARKETS) {
      if (PRICING_MARKET_META[code].currency === currency) return code;
    }
    return 'RU';
  }

  private async requireDdpProfileCalc(
    market: PricingMarketCode = 'RU',
  ): Promise<PricingProfileCalcInput> {
    const profile = await this.pricingAdmin.findDefaultProfile(market, 'DDP');
    if (!profile) {
      throw new BadRequestException(
        market === 'RU'
          ? 'Основной профиль ценообразования недоступен (проверьте настройки каталога)'
          : `Нет основного DDP-профиля для рынка ${market}`,
      );
    }
    return this.pricingAdmin.profileToCalcInput(profile);
  }

  /**
   * Retail (валюта рынка) → CNY for import diff at **exact** weight/volume.
   * Returns null when dims missing or reverse fails — never blocks Excel export.
   */
  private retailToCnyForExcel(
    calcIn: PricingProfileCalcInput,
    retailLocal: number,
    weightKg: number | null,
    volumeM3: number | null,
  ): number | null {
    if (!(retailLocal > 0)) return null;
    if (
      weightKg == null ||
      !Number.isFinite(weightKg) ||
      weightKg <= 0 ||
      volumeM3 == null ||
      !Number.isFinite(volumeM3) ||
      volumeM3 <= 0
    ) {
      return null;
    }
    const rev = calcCnyFromRetailRub(calcIn, retailLocal, {
      costPriceCny: 1,
      exwMarkupPct: 0,
      grossWeightKg: weightKg,
      volumeM3,
    });
    return rev.ok ? rev.costPriceCny : null;
  }

  /** CNY from Excel → DDP offer в **валюте рынка** профиля (не всегда ₽). */
  private cnyToLocalRetailForImport(
    calcIn: PricingProfileCalcInput,
    costPriceCny: number,
    weightKg: number | null,
    volumeM3: number | null,
    lineLabel?: string,
  ): number {
    if (!(costPriceCny > 0)) return 0;
    const where = lineLabel ? ` (${lineLabel})` : '';
    if (
      weightKg == null ||
      !Number.isFinite(weightKg) ||
      weightKg <= 0 ||
      volumeM3 == null ||
      !Number.isFinite(volumeM3) ||
      volumeM3 <= 0
    ) {
      throw new BadRequestException(
        `Некорректные ¥ / вес / объём для расчёта DDP-цены${where}`,
      );
    }
    const fwd = forwardRetailFromProfileCalc(calcIn, {
      costPriceCny,
      weightKg,
      volumeM3,
      exwMarkupPct: 0,
    });
    if (!fwd.ok) {
      throw new BadRequestException(
        `Некорректные ¥ / вес / объём для расчёта DDP-цены${where}`,
      );
    }
    return fwd.retailRub;
  }

  /** EXW-строка: `offerUnitPrice` / `OrderItem.price` уже в ¥. */
  private isExwCnyLine(snapshot: unknown, incoterm?: PricingIncoterm | null): boolean {
    if (incoterm === PricingIncoterm.EXW) return true;
    return orderLinePriceCurrencyFromSnapshot(snapshot) === 'CNY';
  }

  /** Для PI Excel: EXW → ¥ из цены строки; DDP → пусто (поставщику без ₽→¥). */
  private unitPriceCnyForExcelExport(
    amount: unknown,
    snapshot: unknown,
    incoterm?: PricingIncoterm | null,
  ): number | null {
    if (!this.isExwCnyLine(snapshot, incoterm)) return null;
    const n =
      typeof amount === 'number'
        ? amount
        : amount != null && typeof (amount as { toNumber?: () => number }).toNumber === 'function'
          ? (amount as { toNumber: () => number }).toNumber()
          : Number(amount);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * Excel import contract (orders):
   * - **merge-only**: if a DRAFT already exists → reuse it, never delete/recreate lines wholesale via init.
   * - if no draft + apply → create once from order items, then merge.
   * - if no draft + **dryRun** → virtual lines from order (no `initDraft` side-effect).
   * - Destructive re-init from published is **not** part of Excel import (use KP editor «копия vN»).
   */
  private async loadDraftLinesForExcelImport(
    orderId: string,
    opts: { dryRun: boolean },
  ): Promise<{
    lines: OrderDraftLineForMerge[];
    created: boolean;
    mode: 'merged' | 'created';
    draftUpdatedAt: string | null;
  }> {
    try {
      const draft = await this.getDraft(orderId);
      return {
        lines: draft.lines.map((l) => ({
          id: l.id,
          sourceOrderItemId: l.sourceOrderItemId,
          sortOrder: l.sortOrder,
          productId: l.productId,
          productVariantId: l.productVariantId,
          quantity: l.quantity,
          unit: l.unit,
          snapshot: snapshotAsRecord(l.snapshot),
          offerUnitPrice: l.offerUnitPrice,
          discountPercent: l.discountPercent,
          deliveryEta: l.deliveryEta,
          lineNote: l.lineNote,
        })),
        created: false,
        mode: 'merged',
        draftUpdatedAt: draft.updatedAt,
      };
    } catch (e) {
      if (!(e instanceof NotFoundException)) throw e;
    }

    if (opts.dryRun) {
      const order = await this.assertOrderForKp(orderId);
      if (order.items.length === 0) {
        throw new BadRequestException('В заказе нет позиций для КП');
      }
      const lineData = await this.enrichLinesWithVariantGross(
        this.buildLinesFromOrderItems(order.items),
      );
      return {
        lines: lineData.map((l, i) => ({
          id: `virtual:${l.sourceOrderItemId ?? `idx-${i}`}`,
          sourceOrderItemId: l.sourceOrderItemId,
          sortOrder: l.sortOrder,
          productId: l.productId,
          productVariantId: l.productVariantId,
          quantity: l.quantity,
          unit: l.unit,
          snapshot: snapshotAsRecord(l.snapshot as unknown),
          offerUnitPrice: numFromDecimal(l.offerUnitPrice),
          discountPercent:
            l.discountPercent != null ? numFromDecimal(l.discountPercent) : null,
          deliveryEta: l.deliveryEta,
          lineNote: l.lineNote,
        })),
        created: false,
        mode: 'created',
        draftUpdatedAt: null,
      };
    }

    const draft = await this.initDraft(orderId);
    return {
      lines: draft.lines.map((l) => ({
        id: l.id,
        sourceOrderItemId: l.sourceOrderItemId,
        sortOrder: l.sortOrder,
        productId: l.productId,
        productVariantId: l.productVariantId,
        quantity: l.quantity,
        unit: l.unit,
        snapshot: snapshotAsRecord(l.snapshot),
        offerUnitPrice: l.offerUnitPrice,
        discountPercent: l.discountPercent,
        deliveryEta: l.deliveryEta,
        lineNote: l.lineNote,
      })),
      created: true,
      mode: 'created',
      draftUpdatedAt: draft.updatedAt,
    };
  }

  private assertDraftNotStale(draftUpdatedAt: Date, expectedUpdatedAt: string) {
    const expectedMs = Date.parse(expectedUpdatedAt);
    if (!Number.isFinite(expectedMs)) {
      throw new BadRequestException('Некорректный expectedUpdatedAt');
    }
    if (draftUpdatedAt.getTime() !== expectedMs) {
      throw new ConflictException(
        'Черновик КП уже изменён. Обновите превью Excel и примените снова.',
      );
    }
  }

  private async assertOrderForKp(orderId: string) {
    const o = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          include: { product: { select: { id: true, name: true } } },
        },
      },
    });
    if (!o) throw new NotFoundException('Заказ не найден');
    if (o.status === OrderStatus.DRAFT) {
      throw new BadRequestException('КП недоступно для черновика заказа');
    }
    return o;
  }

  private async validateProductLine(productId: string, productVariantId: string | null | undefined) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, isActive: true },
      select: { id: true },
    });
    if (!product) throw new BadRequestException('Товар не найден или отключён');
    const vid = productVariantId?.trim();
    if (vid) {
      const v = await this.prisma.productVariant.findFirst({
        where: { id: vid, isActive: true, productId },
        select: { id: true },
      });
      if (!v) throw new BadRequestException('Несогласованный вариант SKU для товара');
    }
  }

  private serializeLine(row: {
    id: string;
    sourceOrderItemId: string | null;
    sortOrder: number;
    productId: string;
    productVariantId: string | null;
    quantity: number;
    unit: string;
    snapshot: Prisma.JsonValue | null;
    offerUnitPrice: Prisma.Decimal;
    discountPercent: Prisma.Decimal | null;
    deliveryEta: string | null;
    lineNote: string | null;
  }) {
    return {
      id: row.id,
      sourceOrderItemId: row.sourceOrderItemId,
      sortOrder: row.sortOrder,
      productId: row.productId,
      productVariantId: row.productVariantId,
      quantity: row.quantity,
      unit: row.unit,
      snapshot: row.snapshot,
      offerUnitPrice: numFromDecimal(row.offerUnitPrice),
      discountPercent:
        row.discountPercent != null ? numFromDecimal(row.discountPercent) : null,
      deliveryEta: row.deliveryEta,
      lineNote: row.lineNote,
    };
  }

  private serializeProposal(p: {
    id: string;
    orderId: string;
    versionNumber: number;
    status: CommercialProposalStatus;
    publishedAt: Date | null;
    publishedByUserId: string | null;
    createdAt: Date;
    updatedAt: Date;
    lines: Array<Parameters<CommercialProposalService['serializeLine']>[0]>;
  }) {
    return {
      id: p.id,
      orderId: p.orderId,
      versionNumber: p.versionNumber,
      status: p.status,
      publishedAt: p.publishedAt?.toISOString() ?? null,
      publishedByUserId: p.publishedByUserId,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      lines: p.lines.map((l) => this.serializeLine(l)),
    };
  }

  async getSummary(orderId: string) {
    await this.assertOrderForKp(orderId);
    const [draft, published] = await Promise.all([
      this.prisma.commercialProposal.findFirst({
        where: { orderId, versionNumber: 0, status: CommercialProposalStatus.DRAFT },
        select: {
          id: true,
          updatedAt: true,
          _count: { select: { lines: true } },
        },
      }),
      this.prisma.commercialProposal.findMany({
        where: { orderId, status: CommercialProposalStatus.PUBLISHED },
        orderBy: { versionNumber: 'desc' },
        select: {
          id: true,
          versionNumber: true,
          publishedAt: true,
          _count: { select: { lines: true } },
        },
      }),
    ]);
    return {
      draft: draft
        ? {
            id: draft.id,
            lineCount: draft._count.lines,
            updatedAt: draft.updatedAt.toISOString(),
          }
        : null,
      published: published.map((p) => ({
        id: p.id,
        versionNumber: p.versionNumber,
        publishedAt: p.publishedAt?.toISOString() ?? null,
        lineCount: p._count.lines,
      })),
    };
  }

  async getDraft(orderId: string) {
    await this.assertOrderForKp(orderId);
    const draft = await this.prisma.commercialProposal.findFirst({
      where: { orderId, versionNumber: 0, status: CommercialProposalStatus.DRAFT },
      include: {
        lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!draft) throw new NotFoundException('Черновик КП не найден');
    return this.serializeProposal(draft);
  }

  async getPublished(orderId: string, versionNumber: number) {
    await this.assertOrderForKp(orderId);
    if (versionNumber < 1) throw new BadRequestException('Некорректная версия');
    const p = await this.prisma.commercialProposal.findFirst({
      where: {
        orderId,
        versionNumber,
        status: CommercialProposalStatus.PUBLISHED,
      },
      include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
    if (!p) throw new NotFoundException('Версия КП не найдена');
    return this.serializeProposal(p);
  }

  private async deleteDraftTx(tx: Prisma.TransactionClient, orderId: string) {
    await tx.commercialProposal.deleteMany({
      where: { orderId, versionNumber: 0, status: CommercialProposalStatus.DRAFT },
    });
  }

  private async createDraftWithLines(
    orderId: string,
    lines: {
      sourceOrderItemId: string | null;
      sortOrder: number;
      productId: string;
      productVariantId: string | null;
      quantity: number;
      unit: string;
      snapshot: Prisma.InputJsonValue | typeof Prisma.JsonNull;
      offerUnitPrice: Prisma.Decimal;
      discountPercent: Prisma.Decimal | null;
      deliveryEta: string | null;
      lineNote: string | null;
    }[],
  ) {
    return this.prisma.commercialProposal.create({
      data: {
        orderId,
        versionNumber: 0,
        status: CommercialProposalStatus.DRAFT,
        lines: {
          create: lines.map((l) => ({
            sourceOrderItemId: l.sourceOrderItemId,
            sortOrder: l.sortOrder,
            productId: l.productId,
            productVariantId: l.productVariantId,
            quantity: l.quantity,
            unit: l.unit.slice(0, 32),
            snapshot: l.snapshot,
            offerUnitPrice: l.offerUnitPrice,
            discountPercent: l.discountPercent,
            deliveryEta: l.deliveryEta,
            lineNote: l.lineNote,
          })),
        },
      },
      include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
  }

  private snapshotRecord(snapshot: Prisma.JsonValue | null): Record<string, unknown> {
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
      return { ...(snapshot as Record<string, unknown>) };
    }
    return {};
  }

  private mergeVariantGrossIntoSnapshot(
    snapshot: Prisma.JsonValue | null,
    variant: {
      lengthMm: number | null;
      widthMm: number | null;
      heightMm: number | null;
      volumeLiters: Prisma.Decimal | null;
      weightKg: Prisma.Decimal | null;
    },
  ): Prisma.InputJsonValue {
    const out = this.snapshotRecord(snapshot);
    const num = (v: Prisma.Decimal | null) => (v != null ? Number(v) : null);
    const vol = num(variant.volumeLiters);
    const w = num(variant.weightKg);
    if (out.lengthMm == null && variant.lengthMm != null) out.lengthMm = variant.lengthMm;
    if (out.widthMm == null && variant.widthMm != null) out.widthMm = variant.widthMm;
    if (out.heightMm == null && variant.heightMm != null) out.heightMm = variant.heightMm;
    if (out.volumeLiters == null && vol != null && Number.isFinite(vol)) out.volumeLiters = vol;
    if (out.weightKg == null && w != null && Number.isFinite(w)) out.weightKg = w;
    return out as Prisma.InputJsonValue;
  }

  private async enrichLinesWithVariantGross<
    T extends { productVariantId: string | null; snapshot: Prisma.InputJsonValue | typeof Prisma.JsonNull },
  >(lines: T[]): Promise<T[]> {
    const variantIds = [
      ...new Set(
        lines.map((l) => l.productVariantId?.trim()).filter((id): id is string => Boolean(id)),
      ),
    ];
    if (variantIds.length === 0) return lines;
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      select: {
        id: true,
        lengthMm: true,
        widthMm: true,
        heightMm: true,
        volumeLiters: true,
        weightKg: true,
      },
    });
    const byId = new Map(variants.map((v) => [v.id, v]));
    return lines.map((line) => {
      const vid = line.productVariantId?.trim();
      if (!vid) return line;
      const v = byId.get(vid);
      if (!v) return line;
      return {
        ...line,
        snapshot: this.mergeVariantGrossIntoSnapshot(
          line.snapshot === Prisma.JsonNull ? null : (line.snapshot as Prisma.JsonValue),
          v,
        ),
      };
    });
  }

  /** Черновик из строк заказа (после удаления старого черновика, если был). */
  private buildLinesFromOrderItems(
    items: {
      id: string;
      productId: string;
      productVariantId: string | null;
      quantity: number;
      unit: string;
      snapshot: Prisma.JsonValue | null;
      price: Prisma.Decimal;
      sortOrder: number;
      incoterm?: PricingIncoterm;
    }[],
  ) {
    return items.map((it, idx) => {
      const incoterm: 'EXW' | 'DDP' = it.incoterm === PricingIncoterm.EXW ? 'EXW' : 'DDP';
      const baseSnap =
        it.snapshot && typeof it.snapshot === 'object' && !Array.isArray(it.snapshot)
          ? (it.snapshot as Record<string, unknown>)
          : null;
      const currency: OrderLinePriceCurrency =
        incoterm === 'EXW' ? 'CNY' : orderLinePriceCurrencyFromSnapshot(baseSnap);
      const snapshot = withOrderLinePriceMeta(baseSnap, incoterm, currency);
      return {
        sourceOrderItemId: it.id,
        sortOrder: it.sortOrder ?? idx,
        productId: it.productId,
        productVariantId: it.productVariantId,
        quantity: it.quantity,
        unit: it.unit || 'шт',
        snapshot: snapshot as Prisma.InputJsonValue,
        offerUnitPrice: it.price,
        discountPercent: null as Prisma.Decimal | null,
        deliveryEta: null as string | null,
        lineNote: null as string | null,
      };
    });
  }

  async initDraft(orderId: string, fromPublishedProposalId?: string) {
    const order = await this.assertOrderForKp(orderId);

    if (fromPublishedProposalId?.trim()) {
      const pub = await this.prisma.commercialProposal.findFirst({
        where: {
          id: fromPublishedProposalId.trim(),
          orderId,
          status: CommercialProposalStatus.PUBLISHED,
        },
        include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
      });
      if (!pub) throw new NotFoundException('Опубликованное КП не найдено');

      const kpCfg = await this.orderSettings.getResolved();
      const kpCap = Math.min(100, Math.max(0, kpCfg.kpMaxLineDiscountPercent));

      return this.prisma.$transaction(async (tx) => {
        await this.deleteDraftTx(tx, orderId);
        const lines = pub.lines.map((l) => ({
          sourceOrderItemId: l.sourceOrderItemId,
          sortOrder: l.sortOrder,
          productId: l.productId,
          productVariantId: l.productVariantId,
          quantity: l.quantity,
          unit: l.unit,
          snapshot: (l.snapshot ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          offerUnitPrice: l.offerUnitPrice,
          discountPercent:
            l.discountPercent != null
              ? dec(Math.min(kpCap, Math.max(0, numFromDecimal(l.discountPercent))))
              : null,
          deliveryEta: l.deliveryEta,
          lineNote: l.lineNote,
        }));
        const created = await tx.commercialProposal.create({
          data: {
            orderId,
            versionNumber: 0,
            status: CommercialProposalStatus.DRAFT,
            lines: {
              create: lines.map((l) => ({
                sourceOrderItemId: l.sourceOrderItemId,
                sortOrder: l.sortOrder,
                productId: l.productId,
                productVariantId: l.productVariantId,
                quantity: l.quantity,
                unit: l.unit.slice(0, 32),
                snapshot: l.snapshot,
                offerUnitPrice: l.offerUnitPrice,
                discountPercent: l.discountPercent,
                deliveryEta: l.deliveryEta,
                lineNote: l.lineNote,
              })),
            },
          },
          include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
        });
        return this.serializeProposal(created);
      });
    }

    const existing = await this.prisma.commercialProposal.findFirst({
      where: { orderId, versionNumber: 0, status: CommercialProposalStatus.DRAFT },
      include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
    if (existing) return this.serializeProposal(existing);

    if (order.items.length === 0) {
      throw new BadRequestException('В заказе нет позиций для КП');
    }

    const lineData = await this.enrichLinesWithVariantGross(this.buildLinesFromOrderItems(order.items));
    const created = await this.createDraftWithLines(orderId, lineData);
    return this.serializeProposal(created);
  }

  async putDraft(
    orderId: string,
    lines: CommercialProposalLineInputDto[],
    opts?: { expectedUpdatedAt?: string | null },
  ) {
    await this.assertOrderForKp(orderId);
    const draft = await this.prisma.commercialProposal.findFirst({
      where: { orderId, versionNumber: 0, status: CommercialProposalStatus.DRAFT },
    });
    if (!draft) throw new NotFoundException('Сначала создайте черновик КП');
    if (opts?.expectedUpdatedAt) {
      this.assertDraftNotStale(draft.updatedAt, opts.expectedUpdatedAt);
    }

    for (const l of lines) {
      await this.validateProductLine(l.productId, l.productVariantId ?? null);
    }

    const kpCfg = await this.orderSettings.getResolved();
    const kpCap = Math.min(100, Math.max(0, kpCfg.kpMaxLineDiscountPercent));

    const sorted = [...lines].sort((a, b) => a.sortOrder - b.sortOrder);

    for (const l of sorted) {
      if (
        l.discountPercent != null &&
        Number.isFinite(l.discountPercent) &&
        l.discountPercent > kpCap + 1e-9
      ) {
        throw new BadRequestException(
          `Черновик КП не сохранён: есть строки со скидкой выше допустимого лимита ${kpCap}% (задаётся в «Настройки сайта» → вкладка «Заказы» → «Макс. скидка по строке…»). Уменьшите скидки в таблице или повысьте лимит.`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.commercialProposalLine.deleteMany({ where: { proposalId: draft.id } });
      for (const l of sorted) {
        const disc =
          l.discountPercent != null && Number.isFinite(l.discountPercent)
            ? dec(Math.min(kpCap, Math.max(0, l.discountPercent)))
            : null;
        await tx.commercialProposalLine.create({
          data: {
            proposalId: draft.id,
            sourceOrderItemId: l.sourceOrderItemId?.trim() || null,
            sortOrder: l.sortOrder,
            productId: l.productId.trim(),
            productVariantId: l.productVariantId?.trim() || null,
            quantity: Math.floor(l.quantity),
            unit: (l.unit?.trim() || 'шт').slice(0, 32),
            snapshot: (l.snapshot ?? Prisma.JsonNull) as Prisma.InputJsonValue,
            offerUnitPrice: dec(l.offerUnitPrice),
            discountPercent: disc,
            deliveryEta: l.deliveryEta?.trim() || null,
            lineNote: l.lineNote?.trim() || null,
          },
        });
      }
      await tx.commercialProposal.update({
        where: { id: draft.id },
        data: { updatedAt: new Date() },
      });
    });

    const full = await this.prisma.commercialProposal.findUniqueOrThrow({
      where: { id: draft.id },
      include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
    return this.serializeProposal(full);
  }

  async publish(
    orderId: string,
    staffUserId: string,
    dto?: PublishCommercialProposalDto,
  ) {
    await this.assertOrderForKp(orderId);
    const draft = await this.prisma.commercialProposal.findFirst({
      where: { orderId, versionNumber: 0, status: CommercialProposalStatus.DRAFT },
      include: { lines: true },
    });
    if (!draft) throw new BadRequestException('Нет черновика КП');
    if (draft.lines.length === 0) throw new BadRequestException('Добавьте хотя бы одну позицию в КП');

    const orderBefore = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true },
    });
    if (!orderBefore) throw new NotFoundException('Заказ не найден');
    if (!KP_PUBLISH_ALLOWED.has(orderBefore.status)) {
      throw new BadRequestException(
        'Публикация КП доступна только на согласовании / сформированном предложении / после принятия (до оплаты и отгрузки)',
      );
    }

    /** Новое КП снова ждёт ответа клиента — возвращаем на согласование предложения. */
    let statusAfter: OrderStatus = orderBefore.status;
    if (orderBefore.status === OrderStatus.PENDING_APPROVAL) {
      const next = (dto?.nextOrderStatus as OrderStatus | undefined) ?? OrderStatus.PROPOSAL_FORMED;
      if (!KP_PUBLISH_NEXT.has(next)) {
        throw new BadRequestException(
          'После публикации КП статус может быть только «Предложение сформировано» или «Согласован»',
        );
      }
      statusAfter = next;
    } else if (orderBefore.status === OrderStatus.APPROVED) {
      statusAfter = OrderStatus.PROPOSAL_FORMED;
    }

    const maxRow = await this.prisma.commercialProposal.aggregate({
      where: { orderId, versionNumber: { gt: 0 } },
      _max: { versionNumber: true },
    });
    const nextVersion = (maxRow._max.versionNumber ?? 0) + 1;

    await this.prisma.$transaction(async (tx) => {
      await tx.commercialProposal.update({
        where: { id: draft.id },
        data: {
          versionNumber: nextVersion,
          status: CommercialProposalStatus.PUBLISHED,
          publishedAt: new Date(),
          publishedByUserId: staffUserId,
        },
      });

      const lineCopies = await tx.commercialProposalLine.findMany({
        where: { proposalId: draft.id },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });

      await tx.commercialProposal.create({
        data: {
          orderId,
          versionNumber: 0,
          status: CommercialProposalStatus.DRAFT,
          lines: {
            create: lineCopies.map((l) => ({
              sourceOrderItemId: l.sourceOrderItemId,
              sortOrder: l.sortOrder,
              productId: l.productId,
              productVariantId: l.productVariantId,
              quantity: l.quantity,
              unit: l.unit,
              snapshot: (l.snapshot ?? Prisma.JsonNull) as Prisma.InputJsonValue,
              offerUnitPrice: l.offerUnitPrice,
              discountPercent: l.discountPercent,
              deliveryEta: l.deliveryEta,
              lineNote: l.lineNote,
            })),
          },
        },
      });

      await tx.order.update({
        where: { id: orderId },
        data: {
          customerKpDecision: null,
          customerKpDecisionAt: null,
          customerKpDecisionVersion: null,
          customerKpRequisites: Prisma.JsonNull,
          status: statusAfter,
        },
      });
    });

    if (orderBefore.status !== statusAfter) {
      await this.orders.emitOrderStatusChangedSideEffects(orderId, orderBefore.status, statusAfter, {
        path: `/api/v1/orders/admin/${orderId}/commercial-proposals/publish`,
        httpMethod: 'POST',
      });
    }

    const summary = await this.getSummary(orderId);
    return { versionNumber: nextVersion, summary };
  }

  /** Для клиента: последняя опубликованная версия с строками. */
  async getLatestPublishedForOrder(orderId: string) {
    const p = await this.prisma.commercialProposal.findFirst({
      where: { orderId, status: CommercialProposalStatus.PUBLISHED },
      orderBy: { versionNumber: 'desc' },
      include: { lines: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
    if (!p) return null;
    return this.serializeProposal(p);
  }

  /** Проверка владельца заказа для пользовательского API. */
  async getLatestPublishedForUserOrder(userId: string, orderId: string) {
    const o = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { id: true, status: true },
    });
    if (!o) return null;
    if (o.status === OrderStatus.DRAFT) return null;
    return this.getLatestPublishedForOrder(orderId);
  }

  async exportExcel(
    orderId: string,
    source: 'order' | 'draft' | 'published',
    versionNumber?: number,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const order = await this.assertOrderForKp(orderId);
    const display = formatDisplayId(orderId);
    // PI для поставщиков: DDP без ₽→¥ (цена пустая); EXW — ¥ из цены строки.
    // Missing weight/volume/dims stay empty cells — never block download.
    let lines;

    if (source === 'order') {
      lines = order.items.map((it, idx) =>
        orderItemToExportLine({
          no: idx + 1,
          itemId: it.id,
          productId: it.productId,
          quantity: it.quantity,
          unitPriceCny: this.unitPriceCnyForExcelExport(it.price, it.snapshot, it.incoterm),
          snapshot: it.snapshot,
          productName: it.product?.name,
        }),
      );
    } else if (source === 'draft') {
      const draft = await this.getDraft(orderId);
      lines = draft.lines.map((l, idx) =>
        orderKpLineToExportLine({
          no: idx + 1,
          sourceOrderItemId: l.sourceOrderItemId,
          productId: l.productId,
          quantity: l.quantity,
          unitPriceCny: this.unitPriceCnyForExcelExport(l.offerUnitPrice, l.snapshot),
          snapshot: snapshotAsRecord(l.snapshot),
        }),
      );
    } else {
      const ver = versionNumber ?? 0;
      if (ver < 1) throw new BadRequestException('Укажите version для published');
      const pub = await this.getPublished(orderId, ver);
      lines = pub.lines.map((l, idx) =>
        orderKpLineToExportLine({
          no: idx + 1,
          sourceOrderItemId: l.sourceOrderItemId,
          productId: l.productId,
          quantity: l.quantity,
          unitPriceCny: this.unitPriceCnyForExcelExport(l.offerUnitPrice, l.snapshot),
          snapshot: snapshotAsRecord(l.snapshot),
        }),
      );
    }

    if (lines.length === 0) {
      throw new BadRequestException('Нет позиций для выгрузки в Excel');
    }

    const buffer = await this.piExcel.buildWorkbook({
      lines,
      invoiceNo: display,
      entityLabel: 'ORDER',
      currencyLabel: 'CNY (¥)',
      fetchImage: (url) => fetchAllowedMediaBuffer(this.config, url),
    });
    const suffix = source === 'published' ? `v${versionNumber}` : source;
    return { buffer, filename: `PI-CNY-order-${display}-${suffix}.xlsx` };
  }

  async importExcelToDraft(
    orderId: string,
    file: Express.Multer.File | undefined,
    opts?: { dryRun?: boolean; expectedUpdatedAt?: string | null },
  ) {
    const dryRun = Boolean(opts?.dryRun);
    const buf = this.piExcel.assertXlsxUpload(file);
    const parsed = await this.piExcel.parseWorkbook(buf);
    if (parsed.invoiceNoHint) {
      this.logger.log(
        `PI excel import order=${orderId} invoiceNoHint=${parsed.invoiceNoHint.slice(0, 120)}`,
      );
    }
    const {
      lines: draftLines,
      created,
      mode,
      draftUpdatedAt,
    } = await this.loadDraftLinesForExcelImport(orderId, { dryRun });

    const { pairs, unmatched } = matchOrderPatches(draftLines, parsed.lines);
    if (pairs.length === 0) {
      throw new BadRequestException(
        `Не удалось сопоставить ни одной строки Excel с позициями КП${
          unmatched.length ? `: ${unmatched.join('; ')}` : ''
        }`,
      );
    }
    const patchedIds = new Set(pairs.map((p) => p.line.id));
    const changes: PiExcelLineChange[] = [];
    /** Кэш DDP-профилей по рынку строки (не всегда RU). */
    const calcByMarket = new Map<PricingMarketCode, PricingProfileCalcInput>();
    const calcForMarket = async (market: PricingMarketCode) => {
      let calc = calcByMarket.get(market);
      if (!calc) {
        calc = await this.requireDdpProfileCalc(market);
        calcByMarket.set(market, calc);
      }
      return calc;
    };

    const nextLines: CommercialProposalLineInputDto[] = [];
    for (const l of draftLines) {
      const pair = pairs.find((p) => p.line.id === l.id);
      if (!pair) {
        nextLines.push({
          sourceOrderItemId: l.sourceOrderItemId,
          sortOrder: l.sortOrder,
          productId: l.productId,
          productVariantId: l.productVariantId,
          quantity: l.quantity,
          unit: l.unit,
          snapshot: l.snapshot ?? undefined,
          offerUnitPrice: l.offerUnitPrice,
          discountPercent: l.discountPercent,
          deliveryEta: l.deliveryEta,
          lineNote: l.lineNote,
        });
        continue;
      }
      const { patch } = pair;
      const label =
        (typeof l.snapshot?.productName === 'string' && l.snapshot.productName) ||
        patch.modelName ||
        l.productId;
      const qty =
        patch.quantity != null && patch.quantity >= 1 ? Math.floor(patch.quantity) : l.quantity;
      const mergedSnap = mergePatchIntoOrderSnapshot(l.snapshot, patch);
      const weightBefore = weightFromSnapshot(l.snapshot);
      const volumeBefore = volumeM3FromOrderSnapshot(l.snapshot);
      const weight = patch.weightKg ?? weightFromSnapshot(mergedSnap);
      const volume = patch.volumeM3 ?? volumeM3FromOrderSnapshot(mergedSnap);
      const lineCurrency = orderLinePriceCurrencyFromSnapshot(l.snapshot);
      const lineIsExwCny = lineCurrency === 'CNY';
      let price = l.offerUnitPrice;
      if (patch.unitPrice != null && Number.isFinite(patch.unitPrice) && patch.unitPrice >= 0) {
        if (lineIsExwCny) {
          price = patch.unitPrice;
        } else {
          const market = this.marketFromLineCurrency(lineCurrency);
          const calcIn = await calcForMarket(market);
          price = this.cnyToLocalRetailForImport(
            calcIn,
            patch.unitPrice,
            weight,
            volume,
            label,
          );
        }
      }

      const fields: PiExcelLineChange['fields'] = [];
      pushFieldChange(fields, 'quantity', l.quantity, qty);
      // Excel col F is CNY. EXW: offer уже ¥. DDP: ¥ → retail валюты рынка строки.
      if (patch.unitPrice != null && Number.isFinite(patch.unitPrice)) {
        let beforeCny: number | null = lineIsExwCny ? l.offerUnitPrice : null;
        if (!lineIsExwCny) {
          const market = this.marketFromLineCurrency(lineCurrency);
          const calcIn = await calcForMarket(market);
          beforeCny = this.retailToCnyForExcel(
            calcIn,
            l.offerUnitPrice,
            weightBefore,
            volumeBefore,
          );
        }
        pushFieldChange(fields, 'unitPriceCny', beforeCny, patch.unitPrice);
        if (!lineIsExwCny && price !== l.offerUnitPrice) {
          pushFieldChange(
            fields,
            lineCurrency === 'RUB' ? 'offerUnitPriceRub' : 'offerUnitPriceLocal',
            null,
            price,
          );
        }
      }
      pushFieldChange(fields, 'weightKg', weightBefore, weightFromSnapshot(mergedSnap));
      pushFieldChange(
        fields,
        'volumeM3',
        volumeBefore,
        volumeM3FromOrderSnapshot(mergedSnap),
      );
      const beforeDims = formatDimsMm(
        l.snapshot?.lengthMm,
        l.snapshot?.widthMm,
        l.snapshot?.heightMm,
      );
      const afterDims = formatDimsMm(
        mergedSnap.lengthMm,
        mergedSnap.widthMm,
        mergedSnap.heightMm,
      );
      pushFieldChange(fields, 'dimsMm', beforeDims, afterDims);
      if (fields.length) {
        changes.push({ lineId: l.id, label, excelRow: patch.excelRow, fields });
      }

      nextLines.push({
        sourceOrderItemId: l.sourceOrderItemId,
        sortOrder: l.sortOrder,
        productId: l.productId,
        productVariantId: l.productVariantId,
        quantity: qty,
        unit: l.unit,
        snapshot: mergedSnap,
        offerUnitPrice: price,
        discountPercent: l.discountPercent,
        deliveryEta: l.deliveryEta,
        lineNote: l.lineNote,
      });
    }

    const base = {
      dryRun,
      mode,
      draftCreated: created,
      draftUpdatedAt,
      invoiceNoHint: parsed.invoiceNoHint,
      updatedCount: pairs.length,
      changedLineCount: changes.length,
      unchangedCount: draftLines.length - patchedIds.size,
      unmatchedCount: unmatched.length,
      unmatched,
      emptyMatchKeyRows: parsed.emptyMatchKeyRows,
      changes,
    };

    if (dryRun) {
      return { ...base, draft: null };
    }

    const updated = await this.putDraft(orderId, nextLines, {
      expectedUpdatedAt: opts?.expectedUpdatedAt,
    });
    return { ...base, draft: updated, draftUpdatedAt: updated.updatedAt };
  }

}
