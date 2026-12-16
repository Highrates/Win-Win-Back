import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { isOrderLineRub } from '@win-win/order-item-snapshot';
import { PrismaService } from '../../prisma/prisma.service';
import { OrderSettingsService } from '../order-settings/order-settings.service';
import { ProgramConfigSyncService } from '../user-group-profiles/program-config-sync.service';
import {
  UserGroupProfileResolverService,
  type ResolvedReferralProgram,
} from '../user-group-profiles/user-group-profile-resolver.service';
import type { UpdateReferralProgramAdminDto } from './dto/referral-program-admin.dto';
import {
  referralProgramRewardsInputsChanged,
  type ReferralProgramRewardsInputs,
} from './referral-program-rewards.util';

const LOG = new Logger('ReferralsService');

const ORDER_ITEM_CATALOG_SELECT = {
  price: true,
  quantity: true,
  incoterm: true,
  snapshot: true,
} as const;

export type PartnerProgramBonusLineDto = {
  orderId: string;
  orderUpdatedAt: string;
  catalogTotalRub: string;
  purchaserUserId: string;
  /** Имя покупателя (профиль / карточка дизайнера); null если не удалось резолвить. */
  purchaserName: string | null;
  tier: 1 | 2;
  percentApplied: number;
  bonusRub: string;
  orderStatus: OrderStatus;
  pipeline: boolean;
  /** Собственные завершённые заказы партнёра (бонус «со своего заказа»), не реферальные L1/L2. */
  source?: 'REFERRAL' | 'OWN_ORDER';
};

/** Лимит выборки заказов для сводки в ЛК (без полной пагинации). */
export const PARTNER_PROGRAM_SUMMARY_ORDERS_TAKE = 120;

export type PartnerProgramSummaryDto = {
  isWinWinPartner: boolean;
  /** Текущий профиль бонуса дизайнера (группа или основной). */
  designerBonus: {
    bonusPercent: number;
    minCatalogSiteTotalRub: number;
  };
  program: {
    enabled: boolean;
    level1Percent: number;
    level2Percent: number;
    minimumOrderSiteTotalRub: number;
    basisNote: 'SITE_CATALOG_LINE_PRICES';
  };
  totals: {
    personalPipelineRub: string;
    personalCompletedRub: string;
    teamPipelineRub: string;
    teamCompletedRub: string;
    payableFromCompletedRub: string;
    pipelineOutlookRub: string;
  };
  personalLines: PartnerProgramBonusLineDto[];
  teamLines: PartnerProgramBonusLineDto[];
  /**
   * true, если выборка заказов упёрлась в PARTNER_PROGRAM_SUMMARY_ORDERS_TAKE —
   * в таблицах/суммах могут быть не все начисления.
   */
  linesMayBeIncomplete: boolean;
};

/** Сумма строк заказа для начислений: только DDP в ₽ (EXW ¥ и DDP UZS/KZT/BYN не входят). */
export function catalogTotalFromItems(
  items: {
    price: Prisma.Decimal;
    quantity: number;
    incoterm?: string | null;
    snapshot?: unknown;
  }[],
): Prisma.Decimal {
  let sum = new Prisma.Decimal(0);
  for (const it of items) {
    if (it.incoterm === 'EXW') continue;
    if (!isOrderLineRub(it.snapshot ?? null)) continue;
    sum = sum.add(new Prisma.Decimal(it.price).mul(Math.max(1, it.quantity)));
  }
  return sum;
}

@Injectable()
export class ReferralsService {
  constructor(
    private prisma: PrismaService,
    private orderSettings: OrderSettingsService,
    private profileResolver: UserGroupProfileResolverService,
    private configSync: ProgramConfigSyncService,
  ) {}

  async getConfig() {
    const rows = await this.prisma.referralConfig.findMany();
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  async getAdminProgramConfig(): Promise<{
    enabled: boolean;
    level1Percent: number;
    level2Percent: number;
    minimumOrderSiteTotalRub: number;
  }> {
    const cfg = await this.profileResolver.resolveReferralProgramForUser();
    return {
      enabled: cfg.enabled,
      level1Percent: cfg.level1Percent,
      level2Percent: cfg.level2Percent,
      minimumOrderSiteTotalRub: cfg.minimumOrderSiteTotalRub,
    };
  }

  async updateAdminProgramConfig(dto: UpdateReferralProgramAdminDto): Promise<void> {
    const before = await this.profileResolver.resolveReferralProgramForUser();
    const primary = await this.prisma.referralProgramProfile.findFirst({ where: { isDefault: true } });
    if (primary) {
      await this.prisma.referralProgramProfile.update({
        where: { id: primary.id },
        data: {
          level1Percent: new Prisma.Decimal(dto.level1Percent),
          level2Percent: new Prisma.Decimal(dto.level2Percent),
          minimumOrderSiteTotalRub: dto.minimumOrderSiteTotalRub,
        },
      });
    }
    await this.configSync.mirrorReferralProgram({
      level1Percent: dto.level1Percent,
      level2Percent: dto.level2Percent,
      minimumOrderSiteTotalRub: dto.minimumOrderSiteTotalRub,
    });
    const after: ReferralProgramRewardsInputs = {
      enabled: before.enabled,
      level1Percent: dto.level1Percent,
      level2Percent: dto.level2Percent,
      minimumOrderSiteTotalRub: dto.minimumOrderSiteTotalRub,
    };
    await this.recalculateRewardsIfProgramChanged(before, after);
  }

  /** Полный пересчёт только если изменились поля, влияющие на ReferralReward. */
  async recalculateRewardsIfProgramChanged(
    before: ReferralProgramRewardsInputs,
    after: ReferralProgramRewardsInputs,
  ): Promise<void> {
    if (!referralProgramRewardsInputsChanged(before, after)) {
      LOG.log('referral rewards recalc skipped: program inputs unchanged');
      return;
    }
    await this.recalculateRewardsForAllCompletedOrders();
  }

  private async buildBuyerTierMap(partnerId: string): Promise<Map<string, 1 | 2>> {
    const l1Rows = await this.prisma.referral.findMany({
      where: { referrerId: partnerId },
      select: { referredId: true },
    });
    const l1Ids = l1Rows.map((r) => r.referredId);
    const tierByBuyer = new Map<string, 1 | 2>();
    for (const id of l1Ids) tierByBuyer.set(id, 1);
    if (l1Ids.length === 0) return tierByBuyer;
    const l2Rows = await this.prisma.referral.findMany({
      where: { referrerId: { in: l1Ids } },
      select: { referredId: true },
    });
    for (const r of l2Rows) {
      if (!tierByBuyer.has(r.referredId)) tierByBuyer.set(r.referredId, 2);
    }
    return tierByBuyer;
  }

  private sumBonusRub(lines: PartnerProgramBonusLineDto[]): Prisma.Decimal {
    let sum = new Prisma.Decimal(0);
    for (const line of lines) {
      sum = sum.add(new Prisma.Decimal(line.bonusRub));
    }
    return sum;
  }

  /** Завершённые собственные заказы: % и сумма из профиля бонуса дизайнера (группа / снимок). */
  private async buildOwnOrderBonusLines(userId: string): Promise<PartnerProgramBonusLineDto[]> {
    const ownOrderCfg = await this.orderSettings.getResolved(userId);
    const ownOrders = await this.prisma.order.findMany({
      where: { userId, status: OrderStatus.COMPLETED },
      include: { items: { select: ORDER_ITEM_CATALOG_SELECT } },
      orderBy: { updatedAt: 'desc' },
      take: PARTNER_PROGRAM_SUMMARY_ORDERS_TAKE,
    });
    const lines: PartnerProgramBonusLineDto[] = [];
    for (const o of ownOrders) {
      const catalog = catalogTotalFromItems(o.items);
      const orderBonus = await this.profileResolver.resolveDesignerBonusForOrder({
        userId,
        buyerDesignerBonusProfileIdSnapshot: o.buyerDesignerBonusProfileIdSnapshot,
      });
      const bonusCfg = {
        ...ownOrderCfg,
        designerOwnCatalogBonusPercent: orderBonus.designerOwnCatalogBonusPercent,
        designerOwnMinimumCatalogSiteTotalRub: orderBonus.designerOwnMinimumCatalogSiteTotalRub,
      };
      const bonus = this.orderSettings.computeDesignerOwnCatalogBonusRub(bonusCfg, catalog);
      const pct = orderBonus.designerOwnCatalogBonusPercent;
      lines.push({
        orderId: o.id,
        orderUpdatedAt: o.updatedAt.toISOString(),
        catalogTotalRub: catalog.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2),
        purchaserUserId: userId,
        purchaserName: null,
        tier: 1,
        percentApplied: pct,
        bonusRub: bonus.toFixed(2),
        orderStatus: o.status,
        pipeline: false,
        source: 'OWN_ORDER',
      });
    }
    lines.sort((a, b) => Date.parse(b.orderUpdatedAt) - Date.parse(a.orderUpdatedAt));
    await this.attachPurchaserNames(lines);
    return lines;
  }

  private buildPurchaserDisplayName(input: {
    firstName: string | null | undefined;
    lastName: string | null | undefined;
    email: string | null | undefined;
    designerDisplayName: string | null | undefined;
  }): string | null {
    const fromDesigner = input.designerDisplayName?.trim();
    if (fromDesigner) return fromDesigner;
    const parts = [input.firstName, input.lastName]
      .filter((x) => x && String(x).trim())
      .map((x) => String(x).trim());
    if (parts.length) return parts.join(' ');
    const local = input.email?.trim() ? input.email.trim().split('@')[0] : '';
    return local || null;
  }

  private async attachPurchaserNames(lines: PartnerProgramBonusLineDto[]): Promise<void> {
    const ids = [...new Set(lines.map((l) => l.purchaserUserId).filter(Boolean))];
    if (ids.length === 0) return;
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        email: true,
        profile: { select: { firstName: true, lastName: true } },
        designer: { select: { displayName: true } },
      },
    });
    const byId = new Map(
      users.map((u) => [
        u.id,
        this.buildPurchaserDisplayName({
          firstName: u.profile?.firstName,
          lastName: u.profile?.lastName,
          email: u.email,
          designerDisplayName: u.designer?.displayName,
        }),
      ]),
    );
    for (const line of lines) {
      line.purchaserName = byId.get(line.purchaserUserId) ?? null;
    }
  }

  private makePartnerProgramSummary(
    isWinWinPartner: boolean,
    designerBonus: PartnerProgramSummaryDto['designerBonus'],
    partnerProgram: ResolvedReferralProgram,
    totals: PartnerProgramSummaryDto['totals'],
    personalLines: PartnerProgramBonusLineDto[],
    teamLines: PartnerProgramBonusLineDto[],
    linesMayBeIncomplete = false,
  ): PartnerProgramSummaryDto {
    return {
      isWinWinPartner,
      designerBonus,
      program: {
        enabled: partnerProgram.enabled,
        level1Percent: partnerProgram.level1Percent,
        level2Percent: partnerProgram.level2Percent,
        minimumOrderSiteTotalRub: partnerProgram.minimumOrderSiteTotalRub,
        basisNote: 'SITE_CATALOG_LINE_PRICES',
      },
      totals,
      personalLines,
      teamLines,
      linesMayBeIncomplete,
    };
  }

  private computeLineBonus(
    catalog: Prisma.Decimal,
    minRub: number,
    tier: 1 | 2,
    level1Percent: number,
    level2Percent: number,
  ): { bonus: Prisma.Decimal; percent: number } {
    const minD = new Prisma.Decimal(minRub);
    if (catalog.lt(minD)) {
      return { bonus: new Prisma.Decimal(0), percent: tier === 1 ? level1Percent : level2Percent };
    }
    const pct = tier === 1 ? level1Percent : level2Percent;
    const bonus = catalog.mul(new Prisma.Decimal(pct)).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    return { bonus, percent: pct };
  }

  async getPartnerProgramSummary(userId: string): Promise<PartnerProgramSummaryDto> {
    const p = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { winWinPartnerApproved: true },
    });
    const isWinWinPartner = Boolean(p?.winWinPartnerApproved);

    const partnerProgram = await this.profileResolver.resolveReferralProgramForUser(userId);
    const designerBonusResolved = await this.profileResolver.resolveDesignerBonusForUser(userId);
    const designerBonus = {
      bonusPercent: designerBonusResolved.designerOwnCatalogBonusPercent,
      minCatalogSiteTotalRub: designerBonusResolved.designerOwnMinimumCatalogSiteTotalRub,
    };

    const ownOrderLines = await this.buildOwnOrderBonusLines(userId);
    const ownCompleted = this.sumBonusRub(ownOrderLines);
    const ownOrdersCapped = ownOrderLines.length >= PARTNER_PROGRAM_SUMMARY_ORDERS_TAKE;

    if (!isWinWinPartner) {
      const completed = ownCompleted.toFixed(2);
      return this.makePartnerProgramSummary(
        false,
        designerBonus,
        partnerProgram,
        {
          personalPipelineRub: '0.00',
          personalCompletedRub: completed,
          teamPipelineRub: '0.00',
          teamCompletedRub: '0.00',
          payableFromCompletedRub: completed,
          pipelineOutlookRub: '0.00',
        },
        ownOrderLines,
        [],
        ownOrdersCapped,
      );
    }

    if (!partnerProgram.enabled) {
      const completed = ownCompleted.toFixed(2);
      return this.makePartnerProgramSummary(
        true,
        designerBonus,
        partnerProgram,
        {
          personalPipelineRub: '0.00',
          personalCompletedRub: completed,
          teamPipelineRub: '0.00',
          teamCompletedRub: '0.00',
          payableFromCompletedRub: completed,
          pipelineOutlookRub: '0.00',
        },
        ownOrderLines,
        [],
        ownOrdersCapped,
      );
    }

    const tierByBuyer = await this.buildBuyerTierMap(userId);
    const buyerIds = [...tierByBuyer.keys()];
    const buyerOrderContextCache = new Map<
      string,
      { enabled: boolean; minimumOrderSiteTotalRub: number }
    >();

    const orders =
      buyerIds.length > 0
        ? await this.prisma.order.findMany({
            where: {
              userId: { in: buyerIds },
              status: { not: OrderStatus.DRAFT },
            },
            include: { items: { select: ORDER_ITEM_CATALOG_SELECT } },
            orderBy: { updatedAt: 'desc' },
            take: PARTNER_PROGRAM_SUMMARY_ORDERS_TAKE,
          })
        : [];
    const referralOrdersCapped =
      buyerIds.length > 0 && orders.length >= PARTNER_PROGRAM_SUMMARY_ORDERS_TAKE;

    const personalLines: PartnerProgramBonusLineDto[] = [];
    const teamLines: PartnerProgramBonusLineDto[] = [];

    let personalPipeline = new Prisma.Decimal(0);
    let personalCompleted = new Prisma.Decimal(0);
    let teamPipeline = new Prisma.Decimal(0);
    let teamCompleted = new Prisma.Decimal(0);

    for (const o of orders) {
      const buyerId = o.userId;
      if (buyerId === userId) continue;
      const tier = tierByBuyer.get(buyerId);
      if (!tier) continue;

      let buyerCtx = buyerOrderContextCache.get(buyerId);
      if (!buyerCtx) {
        buyerCtx = await this.profileResolver.resolveBuyerReferralOrderContext({
          userId: buyerId,
          buyerReferralProgramProfileIdSnapshot: o.buyerReferralProgramProfileIdSnapshot,
        });
        buyerOrderContextCache.set(buyerId, buyerCtx);
      }
      if (!buyerCtx.enabled) continue;

      const catalog = catalogTotalFromItems(o.items);
      const { bonus, percent } = this.computeLineBonus(
        catalog,
        buyerCtx.minimumOrderSiteTotalRub,
        tier,
        partnerProgram.level1Percent,
        partnerProgram.level2Percent,
      );
      const pipeline = o.status !== OrderStatus.COMPLETED;

      const row: PartnerProgramBonusLineDto = {
        orderId: o.id,
        orderUpdatedAt: o.updatedAt.toISOString(),
        catalogTotalRub: catalog.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2),
        purchaserUserId: buyerId,
        purchaserName: null,
        tier,
        percentApplied: percent,
        bonusRub: bonus.toFixed(2),
        orderStatus: o.status,
        pipeline,
        source: 'REFERRAL',
      };
      if (tier === 1) {
        personalLines.push(row);
        if (pipeline) personalPipeline = personalPipeline.add(bonus);
        else personalCompleted = personalCompleted.add(bonus);
      } else {
        teamLines.push(row);
        if (pipeline) teamPipeline = teamPipeline.add(bonus);
        else teamCompleted = teamCompleted.add(bonus);
      }
    }

    personalLines.push(...ownOrderLines);
    personalCompleted = personalCompleted.add(ownCompleted);

    const cmpUpdated = (a: PartnerProgramBonusLineDto, b: PartnerProgramBonusLineDto) =>
      Date.parse(b.orderUpdatedAt) - Date.parse(a.orderUpdatedAt);
    personalLines.sort(cmpUpdated);
    teamLines.sort(cmpUpdated);
    await this.attachPurchaserNames([...personalLines, ...teamLines]);

    const payableFromCompleted = personalCompleted.add(teamCompleted);
    const pipelineOutlook = personalPipeline.add(teamPipeline);

    return this.makePartnerProgramSummary(
      true,
      designerBonus,
      partnerProgram,
      {
        personalPipelineRub: personalPipeline.toFixed(2),
        personalCompletedRub: personalCompleted.toFixed(2),
        teamPipelineRub: teamPipeline.toFixed(2),
        teamCompletedRub: teamCompleted.toFixed(2),
        payableFromCompletedRub: payableFromCompleted.toFixed(2),
        pipelineOutlookRub: pipelineOutlook.toFixed(2),
      },
      personalLines,
      teamLines,
      ownOrdersCapped || referralOrdersCapped,
    );
  }

  async ensureRewardsForCompletedOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { select: ORDER_ITEM_CATALOG_SELECT } },
    });
    if (!order || order.status !== OrderStatus.COMPLETED) return;

    const buyerCtx = await this.profileResolver.resolveBuyerReferralOrderContext({
      userId: order.userId,
      buyerReferralProgramProfileIdSnapshot: order.buyerReferralProgramProfileIdSnapshot,
    });
    if (!buyerCtx.enabled) {
      await this.prisma.referralReward.deleteMany({ where: { orderId } });
      return;
    }

    const catalog = catalogTotalFromItems(order.items);
    const buyerId = order.userId;

    const receivers = new Map<string, 1 | 2>();

    const up1 = await this.prisma.referral.findFirst({
      where: { referredId: buyerId },
      select: { referrerId: true },
    });
    if (up1?.referrerId && up1.referrerId !== buyerId) {
      receivers.set(up1.referrerId, 1);
      const up2 = await this.prisma.referral.findFirst({
        where: { referredId: up1.referrerId },
        select: { referrerId: true },
      });
      if (up2?.referrerId && up2.referrerId !== buyerId && up2.referrerId !== up1.referrerId) {
        receivers.set(up2.referrerId, 2);
      }
    }

    const receiverProgramCache = new Map<string, ResolvedReferralProgram>();

    await this.prisma.$transaction(async (tx) => {
      await tx.referralReward.deleteMany({ where: { orderId } });
      for (const [userId, lvl] of receivers) {
        let receiverProgram = receiverProgramCache.get(userId);
        if (!receiverProgram) {
          receiverProgram = await this.profileResolver.resolveReferralProgramForUser(userId);
          receiverProgramCache.set(userId, receiverProgram);
        }
        if (!receiverProgram.enabled) continue;

        const { bonus } = this.computeLineBonus(
          catalog,
          buyerCtx.minimumOrderSiteTotalRub,
          lvl,
          receiverProgram.level1Percent,
          receiverProgram.level2Percent,
        );
        if (bonus.lessThanOrEqualTo(0)) continue;
        const partner = await tx.userProfile.findUnique({
          where: { userId },
          select: { winWinPartnerApproved: true },
        });
        if (!partner?.winWinPartnerApproved) continue;
        await tx.referralReward.create({
          data: {
            userId,
            orderId,
            level: lvl,
            amount: bonus,
            status: 'PENDING',
          },
        });
      }
    });
  }

  async recalculateRewardsForAllCompletedOrders(): Promise<void> {
    const ids = await this.prisma.order.findMany({
      where: { status: OrderStatus.COMPLETED },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    LOG.log(`referral rewards recalc: ${ids.length} completed orders`);
    for (const { id } of ids) {
      try {
        await this.ensureRewardsForCompletedOrder(id);
      } catch (e) {
        LOG.warn(`recalc reward failed order=${id} ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  async getMyReferrals(userId: string) {
    return this.prisma.referral.findMany({
      where: { referrerId: userId },
      include: { referred: { select: { id: true, email: true, phone: true, createdAt: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getMyRewards(userId: string, page = 1, limit = 20) {
    const [items, total] = await Promise.all([
      this.prisma.referralReward.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.referralReward.count({ where: { userId } }),
    ]);
    return { items, total, page, limit };
  }

  async getReportForExport(userId: string) {
    const referrals = await this.getMyReferrals(userId);
    const rewards = await this.prisma.referralReward.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return { referrals, rewards };
  }

  async requestPartnerPayout(userId: string): Promise<{ ok: true }> {
    const s = await this.getPartnerProgramSummary(userId);
    const payable = Number(s.totals.payableFromCompletedRub);
    if (!Number.isFinite(payable) || payable <= 0) {
      throw new BadRequestException(
        'Запрос выплаты возможен только при начислениях по заказам в статусе «Завершён»; текущих сумм по завершённым нет.',
      );
    }
    return { ok: true as const };
  }

  /**
   * Сводка невыплаченных реферальных начислений (ReferralReward).
   * Это не очередь заявок из ЛК — requestPartnerPayout пока не сохраняет заявки.
   */
  async getAdminPartnerRewardsPendingSummary(): Promise<{
    partnersWithUnpaidRewards: number;
    pending: { partners: number; rows: number; amountRub: string };
    invoiced: { partners: number; rows: number; amountRub: string };
    note: string;
  }> {
    const [pendingAgg, invoicedAgg, pendingPartners, invoicedPartners] =
      await Promise.all([
        this.prisma.referralReward.aggregate({
          where: { status: 'PENDING' },
          _count: { _all: true },
          _sum: { amount: true },
        }),
        this.prisma.referralReward.aggregate({
          where: { status: 'INVOICED' },
          _count: { _all: true },
          _sum: { amount: true },
        }),
        this.prisma.referralReward.groupBy({
          by: ['userId'],
          where: { status: 'PENDING' },
        }),
        this.prisma.referralReward.groupBy({
          by: ['userId'],
          where: { status: 'INVOICED' },
        }),
      ]);

    const pendingPartnerIds = new Set(pendingPartners.map((r) => r.userId));
    const invoicedPartnerIds = new Set(invoicedPartners.map((r) => r.userId));
    const allUnpaid = new Set([...pendingPartnerIds, ...invoicedPartnerIds]);

    const pendingAmount = pendingAgg._sum.amount ?? new Prisma.Decimal(0);
    const invoicedAmount = invoicedAgg._sum.amount ?? new Prisma.Decimal(0);

    return {
      partnersWithUnpaidRewards: allUnpaid.size,
      pending: {
        partners: pendingPartnerIds.size,
        rows: pendingAgg._count._all,
        amountRub: pendingAmount.toFixed(2),
      },
      invoiced: {
        partners: invoicedPartnerIds.size,
        rows: invoicedAgg._count._all,
        amountRub: invoicedAmount.toFixed(2),
      },
      note:
        'Начисления ReferralReward (PENDING/INVOICED), не заявки на выплату из ЛК — очередь заявок пока не ведётся.',
    };
  }
}
