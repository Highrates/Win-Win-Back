import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AuditAction,
  CommercialProposalStatus,
  CustomerKpDecision,
  LegalType,
  OrderStatus,
  PricingIncoterm,
  Prisma,
  UserRole,
} from '@prisma/client';
import {
  isOrderLineRub,
  orderItemSnapshotMetaRows,
  orderLinePriceCurrencyFromSnapshot,
  withOrderLinePriceMeta,
  type OrderLinePriceCurrency,
} from '@win-win/order-item-snapshot';
import { PrismaService } from '../../prisma/prisma.service';
import { priceToNumber } from '../../meilisearch/product-search-doc';
import { AuditService } from '../audit/audit.service';
import { MailService } from '../auth/mail.service';
import { OrderChatService } from '../order-chat/order-chat.service';
import { ReferralsService } from '../referrals/referrals.service';
import { OrderProgramSnapshotService } from '../user-groups/order-program-snapshot.service';
import { CatalogTierPricingService } from '../catalog/catalog-tier-pricing.service';
import type {
  AcceptCommercialProposalDto,
  CustomerKpRequisitesDto,
  RecordCommercialProposalDecisionDto,
} from './dto/customer-kp-decision.dto';
import type {
  AddOrderPreparationLineDto,
  PatchOrderPreparationDto,
  PatchOrderPreparationLineDto,
  SubmitPreparationDraftDto,
} from './dto/order-preparation.dto';
import {
  ADMIN_ACTIVE_STATUSES,
  ADMIN_COMPLETED_STATUSES,
  CUSTOMER_IN_WORK_STATUSES,
} from './order-status.constants';
import {
  createdAtInRange,
  parseDashboardDateRange,
} from '../../common/utils/dashboard-date-range';
import {
  digitsOnly,
  isValidRussianBankAccount,
  isValidRussianBic,
  isValidRussianInn,
  isValidRussianPhone,
} from '../../common/utils/russian-bank-requisites';

const USER_ORDER_LIST_WHERE: Prisma.OrderWhereInput = {
  status: { not: OrderStatus.DRAFT },
};

type CpLineForOfferAgg = {
  quantity: number;
  offerUnitPrice: unknown;
  discountPercent: unknown | null;
  snapshot?: unknown;
};

export type CommercialProposalOfferAgg = {
  oldTotalRub: number;
  newTotalRub: number;
  oldTotalCny: number;
  newTotalCny: number;
  /** null — смешанные валюты, % бессмысленен. */
  avgDiscountPercent: number | null;
};

/** Итоги последнего опубликованного КП для карточки списка заказов в ЛК. */
function commercialProposalOfferFromLines(
  lines: CpLineForOfferAgg[] | null | undefined,
): CommercialProposalOfferAgg | null {
  if (!lines?.length) return null;
  let oldRub = 0;
  let newRub = 0;
  let oldCny = 0;
  let newCny = 0;
  let weightedDisc = 0;
  let weightBase = 0;
  const currencies = new Set<string>();
  for (const l of lines) {
    const unit = priceToNumber(l.offerUnitPrice);
    const qty = l.quantity;
    const base = unit * qty;
    const discRaw = l.discountPercent;
    const disc =
      discRaw != null && discRaw !== ''
        ? typeof discRaw === 'number'
          ? discRaw
          : parseFloat(String(discRaw))
        : 0;
    const d = Number.isFinite(disc) ? disc : 0;
    const factor = 1 - Math.min(100, Math.max(0, d)) / 100;
    const after = Math.round(unit * factor * qty * 100) / 100;
    const currency = orderLinePriceCurrencyFromSnapshot(l.snapshot);
    if (base > 0) currencies.add(currency);
    if (currency === 'CNY') {
      oldCny += base;
      newCny += after;
    } else if (currency === 'RUB') {
      oldRub += base;
      newRub += after;
    }
    // UZS/KZT/BYN — не в *Rub/*Cny; карточка без КП берёт их из items.
    weightedDisc += base * d;
    weightBase += base;
  }
  oldRub = Math.round(oldRub * 100) / 100;
  newRub = Math.round(newRub * 100) / 100;
  oldCny = Math.round(oldCny * 100) / 100;
  newCny = Math.round(newCny * 100) / 100;
  const mixed = currencies.size > 1;
  return {
    oldTotalRub: oldRub,
    newTotalRub: newRub,
    oldTotalCny: oldCny,
    newTotalCny: newCny,
    avgDiscountPercent: mixed || !(weightBase > 0) ? null : weightedDisc / weightBase,
  };
}

function formatUnitMoneyLabel(amount: number, currency: OrderLinePriceCurrency): string {
  if (!(amount > 0)) return '—';
  return new Intl.NumberFormat('ru-RU', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(amount);
}

export type AdminOrdersListBucket = 'new' | 'active' | 'completed';

function adminListBucketWhere(bucketRaw?: string): Prisma.OrderWhereInput {
  const b = (bucketRaw?.trim() || 'all').toLowerCase();
  if (b === 'all' || b === '') return {};
  if (b === 'completed') return { status: { in: [...ADMIN_COMPLETED_STATUSES] } };
  if (b === 'active') return { status: { in: [...ADMIN_ACTIVE_STATUSES] } };
  if (b === 'new') return { status: OrderStatus.PENDING_APPROVAL };
  return {};
}

/** ЛК: `work` — не завершённые; `completed` — только «Завершен»; `archived` — soft-archive. */
function userOrdersScopeWhere(scopeRaw?: string): Prisma.OrderWhereInput | undefined {
  const s = (scopeRaw || '').trim().toLowerCase();
  if (s === 'work' || s === 'in_work') return { status: { in: [...CUSTOMER_IN_WORK_STATUSES] } };
  if (s === 'completed') return { status: OrderStatus.COMPLETED };
  if (s === 'archived') return {};
  return undefined;
}

function userOrdersArchiveClause(scopeRaw?: string): Prisma.OrderWhereInput {
  const s = (scopeRaw || '').trim().toLowerCase();
  if (s === 'archived') return { customerArchivedAt: { not: null } };
  return { customerArchivedAt: null };
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private readonly mail: MailService,
    private readonly orderChat: OrderChatService,
    private readonly config: ConfigService,
    private readonly referrals: ReferralsService,
    private readonly orderProgramSnapshots: OrderProgramSnapshotService,
    private readonly tierPricing: CatalogTierPricingService,
  ) {}

  async findByUser(userId: string, page = 1, limit = 20, scopeRaw?: string) {
    const scopeWhere = userOrdersScopeWhere(scopeRaw);
    const archiveClause = userOrdersArchiveClause(scopeRaw);
    const where: Prisma.OrderWhereInput = {
      AND: [
        { userId },
        USER_ORDER_LIST_WHERE,
        archiveClause,
        ...(scopeWhere ? [scopeWhere] : []),
      ],
    };
    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          status: true,
          totalAmount: true,
          currency: true,
          createdAt: true,
          updatedAt: true,
          customerKpDecision: true,
          customerKpDecisionVersion: true,
          customerLastSeenCommercialProposalVersion: true,
          items: {
            orderBy: { sortOrder: 'asc' },
            select: {
              quantity: true,
              price: true,
              incoterm: true,
              snapshot: true,
              product: {
                select: {
                  name: true,
                  slug: true,
                  images: { orderBy: { sortOrder: 'asc' }, select: { url: true } },
                },
              },
            },
          },
          commercialProposals: {
            where: { status: CommercialProposalStatus.PUBLISHED },
            orderBy: { versionNumber: 'desc' },
            take: 1,
            select: {
              versionNumber: true,
              publishedAt: true,
              lines: {
                orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                select: {
                  quantity: true,
                  offerUnitPrice: true,
                  discountPercent: true,
                  deliveryEta: true,
                  snapshot: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.order.count({ where }),
    ]);
    const unreadStaffByOrderId = await this.orderChat.unreadStaffCountsForCustomerOrders(
      userId,
      orders.map((o) => o.id),
    );
    return {
      items: orders.map((o) => {
        const {
          commercialProposals,
          customerLastSeenCommercialProposalVersion,
          customerKpDecisionVersion,
          ...rest
        } = o;
        const latest = commercialProposals[0];
        const commercialProposalOffer = latest?.lines?.length
          ? commercialProposalOfferFromLines(latest.lines)
          : null;
        const deliveryEtas = (latest?.lines ?? [])
          .map((l) => (typeof l.deliveryEta === 'string' ? l.deliveryEta.trim() : ''))
          .filter(Boolean);
        const commercialProposalDeliveryEta = deliveryEtas.length ? deliveryEtas.join(' · ') : null;
        const seen = customerLastSeenCommercialProposalVersion ?? 0;
        const hasUnseenCommercialProposal = latest != null && latest.versionNumber > seen;
        const decisionVersion = customerKpDecisionVersion ?? 0;
        const canRespondToCommercialProposal =
          latest != null &&
          o.status === OrderStatus.PROPOSAL_FORMED &&
          (o.customerKpDecision == null || decisionVersion < latest.versionNumber);
        return {
          ...rest,
          commercialProposalOffer,
          commercialProposalDeliveryEta,
          commercialProposalPublishedAt: latest?.publishedAt?.toISOString() ?? null,
          commercialProposalVersion: latest?.versionNumber ?? null,
          hasUnseenCommercialProposal,
          canRespondToCommercialProposal,
          customerKpDecision: o.customerKpDecision ?? null,
          unreadStaffChatCount: unreadStaffByOrderId[o.id] ?? 0,
        };
      }),
      total,
      page,
      limit,
    };
  }

  /** Клиент скрывает заказ из списков ЛК (soft archive). */
  async archiveOrderForCustomer(userId: string, orderId: string) {
    const row = await this.prisma.order.findFirst({
      where: { id: orderId, userId, customerArchivedAt: null },
      select: { id: true, status: true },
    });
    if (!row) throw new NotFoundException();
    if (row.status === OrderStatus.DRAFT) {
      throw new BadRequestException('Черновик нельзя архивировать — удалите его в подготовке заказа');
    }
    await this.prisma.order.update({
      where: { id: orderId },
      data: { customerArchivedAt: new Date() },
    });
    return { ok: true as const };
  }

  /** Не отдаём внутренние записки менеджера в клиентские API. */
  private omitAdminNotes<T extends { adminNotes?: string | null }>(order: T): Omit<T, 'adminNotes'> {
    const { adminNotes: _adminNotes, ...rest } = order;
    return rest;
  }

  async findOne(userId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        items: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          include: { product: { include: { images: true, brand: true } } },
        },
      },
    });
    return order ? this.omitAdminNotes(order) : null;
  }

  /** Детали заказа для ЛК: как `findOne`, плюс счётчик непрочитанных и телефон профиля. */
  async findOneDetailForUser(userId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        items: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          include: { product: { include: { images: true, brand: true } } },
        },
        user: { select: { phone: true } },
      },
    });
    if (!order) return null;
    const unreadMap = await this.orderChat.unreadStaffCountsForCustomerOrders(userId, [order.id]);
    const { user, ...rest } = this.omitAdminNotes(order);
    return {
      ...rest,
      customerPhone: user.phone ?? null,
      unreadStaffChatCount: unreadMap[order.id] ?? 0,
    };
  }

  /** Клиент открыл карточку заказа — фиксируем просмотр последнего опубликованного КП (сброс «новой версии» в ЛК). */
  async ackCommercialProposalSeenForCustomer(userId: string, orderId: string) {
    const row = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { id: true },
    });
    if (!row) throw new NotFoundException();
    const latest = await this.prisma.commercialProposal.findFirst({
      where: { orderId, status: CommercialProposalStatus.PUBLISHED },
      orderBy: { versionNumber: 'desc' },
      select: { versionNumber: true },
    });
    const v = latest?.versionNumber ?? 0;
    await this.prisma.order.update({
      where: { id: orderId },
      data: { customerLastSeenCommercialProposalVersion: v },
    });
    return { ok: true as const, customerLastSeenCommercialProposalVersion: v };
  }

  private async assertCustomerCanRespondToKp(
    userId: string,
    orderId: string,
    expectedVersion: number,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      select: {
        id: true,
        status: true,
        customerKpDecision: true,
        customerKpDecisionVersion: true,
      },
    });
    if (!order) throw new NotFoundException();
    if (order.status !== OrderStatus.PROPOSAL_FORMED) {
      throw new BadRequestException('Ответ на КП доступен только пока предложение на согласовании');
    }
    const latest = await this.prisma.commercialProposal.findFirst({
      where: { orderId, status: CommercialProposalStatus.PUBLISHED },
      orderBy: { versionNumber: 'desc' },
      select: { versionNumber: true },
    });
    if (!latest) throw new BadRequestException('Нет опубликованного коммерческого предложения');
    if (latest.versionNumber !== expectedVersion) {
      throw new ConflictException('КП обновлено');
    }
    const decidedFor =
      order.customerKpDecision != null &&
      (order.customerKpDecisionVersion ?? 0) >= latest.versionNumber;
    if (decidedFor) {
      throw new BadRequestException('Вы уже ответили на это коммерческое предложение');
    }
    return { order, latestVersion: latest.versionNumber };
  }

  /** Повторная проверка latest PUBLISHED внутри tx — защита от TOCTOU при параллельном publish. */
  private async assertLatestPublishedKpVersionInTx(
    tx: Prisma.TransactionClient,
    orderId: string,
    expectedVersion: number,
  ) {
    const latest = await tx.commercialProposal.findFirst({
      where: { orderId, status: CommercialProposalStatus.PUBLISHED },
      orderBy: { versionNumber: 'desc' },
      select: { versionNumber: true },
    });
    if (!latest || latest.versionNumber !== expectedVersion) {
      throw new ConflictException('КП обновлено');
    }
  }

  /** Клиент принял КП и передал реквизиты → APPROVED. */
  async acceptCommercialProposalForCustomer(
    userId: string,
    orderId: string,
    dto: AcceptCommercialProposalDto,
  ) {
    const expectedVersion = dto.expectedVersion;
    await this.assertCustomerCanRespondToKp(userId, orderId, expectedVersion);
    const req = dto.requisites;
    this.assertRequisites(req);

    const requisitesJson = {
      legalType: req.legalType,
      contactName: req.contactName.trim(),
      phone: req.phone?.trim() ? digitsOnly(req.phone) || req.phone.trim() : null,
      companyName: req.companyName?.trim() || null,
      inn: req.inn?.trim() ? digitsOnly(req.inn) : null,
      kpp: req.kpp?.trim() ? digitsOnly(req.kpp) : null,
      legalAddress: req.legalAddress?.trim() || null,
      bankName: req.bankName?.trim() || null,
      bankAccount: req.bankAccount?.trim() ? digitsOnly(req.bankAccount) : null,
      bic: req.bic?.trim() ? digitsOnly(req.bic) : null,
      correspondentAccount: req.correspondentAccount?.trim()
        ? digitsOnly(req.correspondentAccount)
        : null,
    } as const;

    const legalType = req.legalType as LegalType;
    const nameParts = req.contactName.trim().split(/\s+/).filter(Boolean);
    const firstName = nameParts[0] ?? null;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;

    await this.prisma.$transaction(async (tx) => {
      await this.assertLatestPublishedKpVersionInTx(tx, orderId, expectedVersion);

      const updated = await tx.order.updateMany({
        where: {
          id: orderId,
          userId,
          status: OrderStatus.PROPOSAL_FORMED,
          OR: [
            { customerKpDecision: null },
            { customerKpDecisionVersion: { lt: expectedVersion } },
          ],
        },
        data: {
          status: OrderStatus.APPROVED,
          customerKpDecision: CustomerKpDecision.ACCEPTED,
          customerKpDecisionAt: new Date(),
          customerKpDecisionVersion: expectedVersion,
          customerKpRequisites: requisitesJson,
          customerLastSeenCommercialProposalVersion: expectedVersion,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('КП обновлено');
      }

      /** Профиль: юр./банк поля. Телефон, БИК и корр. счёт — только снимок КП (см. копирайт модалки). */
      await tx.userProfile.upsert({
        where: { userId },
        create: {
          userId,
          firstName,
          lastName,
          legalType,
          companyName: requisitesJson.companyName,
          inn: requisitesJson.inn,
          kpp: requisitesJson.kpp,
          legalAddress: requisitesJson.legalAddress,
          bankName: requisitesJson.bankName,
          bankAccount: requisitesJson.bankAccount,
        },
        update: {
          ...(firstName ? { firstName } : {}),
          ...(lastName ? { lastName } : {}),
          legalType,
          companyName: requisitesJson.companyName,
          inn: requisitesJson.inn,
          kpp: requisitesJson.kpp,
          legalAddress: requisitesJson.legalAddress,
          bankName: requisitesJson.bankName,
          bankAccount: requisitesJson.bankAccount,
        },
      });
    });

    return {
      ok: true as const,
      status: OrderStatus.APPROVED,
      customerKpDecision: CustomerKpDecision.ACCEPTED,
      customerKpDecisionVersion: expectedVersion,
    };
  }

  /** Клиент запросил правки / отклонил КП (после сообщения в чате). */
  async recordCommercialProposalDecisionForCustomer(
    userId: string,
    orderId: string,
    dto: RecordCommercialProposalDecisionDto,
  ) {
    const expectedVersion = dto.expectedVersion;
    await this.assertCustomerCanRespondToKp(userId, orderId, expectedVersion);
    const decision =
      dto.decision === 'REJECTED' ? CustomerKpDecision.REJECTED : CustomerKpDecision.CHANGES_REQUESTED;

    await this.prisma.$transaction(async (tx) => {
      await this.assertLatestPublishedKpVersionInTx(tx, orderId, expectedVersion);

      const updated = await tx.order.updateMany({
        where: {
          id: orderId,
          userId,
          status: OrderStatus.PROPOSAL_FORMED,
          OR: [
            { customerKpDecision: null },
            { customerKpDecisionVersion: { lt: expectedVersion } },
          ],
        },
        data: {
          customerKpDecision: decision,
          customerKpDecisionAt: new Date(),
          customerKpDecisionVersion: expectedVersion,
          customerLastSeenCommercialProposalVersion: expectedVersion,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('КП обновлено');
      }
    });

    return {
      ok: true as const,
      customerKpDecision: decision,
      customerKpDecisionVersion: expectedVersion,
    };
  }

  private assertRequisites(req: CustomerKpRequisitesDto) {
    if (!req.contactName?.trim()) {
      throw new BadRequestException('Укажите контактное имя');
    }
    if (req.legalType !== 'INDIVIDUAL') {
      if (!req.companyName?.trim()) throw new BadRequestException('Укажите название организации');
      const inn = req.inn?.trim() ?? '';
      if (!inn) throw new BadRequestException('Укажите ИНН');
      if (!isValidRussianInn(inn)) throw new BadRequestException('Некорректный ИНН');
      if (req.legalType === 'LLC') {
        const kpp = req.kpp?.trim() ?? '';
        if (kpp && !/^\d{9}$/.test(digitsOnly(kpp))) {
          throw new BadRequestException('КПП должен содержать 9 цифр');
        }
      }
    } else if (req.inn?.trim() && !isValidRussianInn(req.inn)) {
      throw new BadRequestException('Некорректный ИНН');
    }

    const phone = req.phone?.trim() ?? '';
    if (phone && !isValidRussianPhone(phone)) {
      throw new BadRequestException('Некорректный телефон (ожидается номер РФ)');
    }

    const bic = req.bic?.trim() ?? '';
    const account = req.bankAccount?.trim() ?? '';
    if (bic && !isValidRussianBic(bic)) {
      throw new BadRequestException('Некорректный БИК');
    }
    if (account && !bic) {
      throw new BadRequestException('Укажите БИК вместе с расчётным счётом');
    }
    if (account && bic && !isValidRussianBankAccount(account, bic)) {
      throw new BadRequestException('Некорректный расчётный счёт для указанного БИК');
    }
    const corr = req.correspondentAccount?.trim() ?? '';
    if (corr && !/^\d{20}$/.test(digitsOnly(corr))) {
      throw new BadRequestException('Корр. счёт должен содержать 20 цифр');
    }
  }

  async findManyForAdmin(
    page = 1,
    limit = 20,
    q?: string,
    userIdFilter?: string,
    bucketRaw?: string,
    staffUserId?: string,
    opts?: { from?: string; to?: string; status?: string },
  ) {
    const take = Math.min(Math.max(limit, 1), 100);
    const skip = (Math.max(page, 1) - 1) * take;
    const search: Prisma.OrderWhereInput | undefined = q
      ? {
          OR: [
            { id: { contains: q, mode: 'insensitive' } },
            { user: { email: { contains: q, mode: 'insensitive' } } },
            { user: { phone: { contains: q, mode: 'insensitive' } } },
          ],
        }
      : undefined;
    const uid = userIdFilter?.trim();
    const userClause: Prisma.OrderWhereInput | undefined = uid ? { userId: uid } : undefined;
    const createdAt = createdAtInRange(parseDashboardDateRange(opts?.from, opts?.to));
    const statusFilter = opts?.status?.trim();
    const statusClause: Prisma.OrderWhereInput | undefined = statusFilter
      ? { status: statusFilter as OrderStatus }
      : adminListBucketWhere(bucketRaw);
    const clauses: Prisma.OrderWhereInput[] = [USER_ORDER_LIST_WHERE, statusClause];
    if (userClause) clauses.push(userClause);
    if (search) clauses.push(search);
    if (createdAt) clauses.push({ createdAt });
    const where: Prisma.OrderWhereInput = { AND: clauses };
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              phone: true,
              profile: { select: { firstName: true, lastName: true } },
            },
          },
          items: { include: { product: { select: { id: true, name: true, slug: true } } } },
        },
      }),
      this.prisma.order.count({ where }),
    ]);
    const unreadByOrder =
      staffUserId?.trim() && rows.length
        ? await this.orderChat.unreadCustomerCountsForStaffOrders(
            staffUserId.trim(),
            rows.map((r) => r.id),
          )
        : null;
    const orderIds = rows.map((r) => r.id);
    const chatExists = orderIds.length
      ? new Set(
          (
            await this.prisma.chatConversation.findMany({
              where: { orderId: { in: orderIds } },
              select: { orderId: true },
            })
          )
            .map((c) => c.orderId)
            .filter((id): id is string => Boolean(id)),
        )
      : new Set<string>();
    const items = rows.map((o) => ({
      ...o,
      hasChatMessages: chatExists.has(o.id),
      unreadCustomerChatCount: unreadByOrder ? (unreadByOrder[o.id] ?? 0) : 0,
    }));
    return { items, total, page: Math.max(page, 1), limit: take };
  }

  async countPendingApprovalForAdmin(): Promise<{ total: number }> {
    const total = await this.prisma.order.count({
      where: { status: OrderStatus.PENDING_APPROVAL },
    });
    return { total };
  }

  /** Дашборд: новые (на согласовании) + в работе; опционально фильтр по createdAt. */
  async getDashboardStatusSummaryForAdmin(opts?: {
    from?: string;
    to?: string;
  }): Promise<{ new: number; active: number }> {
    const createdAt = createdAtInRange(parseDashboardDateRange(opts?.from, opts?.to));
    const [newCount, active] = await Promise.all([
      this.prisma.order.count({
        where: {
          status: OrderStatus.PENDING_APPROVAL,
          ...(createdAt ? { createdAt } : {}),
        },
      }),
      this.prisma.order.count({
        where: {
          status: { in: [...ADMIN_ACTIVE_STATUSES] },
          ...(createdAt ? { createdAt } : {}),
        },
      }),
    ]);
    return { new: newCount, active };
  }

  /** Воронка заказов по статусам (без DRAFT); опционально период createdAt. */
  async getStatusFunnelForAdmin(opts?: {
    from?: string;
    to?: string;
  }): Promise<{
    byStatus: Array<{ status: OrderStatus; count: number }>;
    buckets: { new: number; active: number; completed: number; other: number };
    period: { from: string | null; to: string | null };
    total: number;
  }> {
    const range = parseDashboardDateRange(opts?.from, opts?.to);
    const createdAt = createdAtInRange(range);
    const rows = await this.prisma.order.groupBy({
      by: ['status'],
      where: {
        status: { not: OrderStatus.DRAFT },
        ...(createdAt ? { createdAt } : {}),
      },
      _count: { _all: true },
    });
    const activeSet = new Set<string>(ADMIN_ACTIVE_STATUSES);
    const completedSet = new Set<string>(ADMIN_COMPLETED_STATUSES);
    const buckets = { new: 0, active: 0, completed: 0, other: 0 };
    let total = 0;
    const byStatus = rows
      .map((r) => {
        const count = r._count._all;
        total += count;
        if (r.status === OrderStatus.PENDING_APPROVAL) buckets.new += count;
        else if (activeSet.has(r.status)) buckets.active += count;
        else if (completedSet.has(r.status)) buckets.completed += count;
        else buckets.other += count;
        return { status: r.status, count };
      })
      .sort((a, b) => b.count - a.count);
    return {
      byStatus,
      buckets,
      total,
      period: {
        from: range?.from.toISOString() ?? null,
        to: range?.to.toISOString() ?? null,
      },
    };
  }

  async findOneForAdmin(orderId: string) {
    return this.prisma.order.findFirst({
      where: { id: orderId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            profile: { select: { firstName: true, lastName: true } },
          },
        },
        items: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          include: { product: { include: { images: true, brand: true } } },
        },
      },
    });
  }

  /** Внутренние записки менеджера (только админка). */
  async updateAdminNotes(orderId: string, adminNotes: string) {
    const exists = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Order not found');
    const normalized = adminNotes.trim() ? adminNotes : null;
    return this.prisma.order.update({
      where: { id: orderId },
      data: { adminNotes: normalized },
      select: { id: true, adminNotes: true, updatedAt: true },
    });
  }

  /**
   * Смена статуса заказа (админ). PATCH с тем же status → 200 без audit и без side-effects
   * (идемпотентность для повторных запросов UI).
   */
  async updateStatus(orderId: string, status: OrderStatus, documentUrls?: Record<string, string>) {
    const prev = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true },
    });
    if (!prev) throw new NotFoundException('Order not found');
    if (prev.status === OrderStatus.DRAFT) {
      throw new BadRequestException('Черновик заказа редактируется только в личном кабинете клиента');
    }
    if (status === OrderStatus.DRAFT) {
      throw new BadRequestException('Нельзя перевести заказ в статус «Черновик»');
    }
    if (documentUrls) {
      await this.syncOrderDocuments(orderId, documentUrls);
    }
    if (prev.status === status) {
      const existing = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { items: { include: { product: true } } },
      });
      if (!existing) throw new NotFoundException('Order not found');
      return existing;
    }
    const order = await this.prisma.order.update({
      where: { id: orderId },
      data: { status },
      include: { items: { include: { product: true } } },
    });
    await this.emitOrderStatusChangedSideEffects(orderId, prev.status, status, {
      path: `/api/v1/orders/admin/${orderId}/status`,
      httpMethod: 'PATCH',
      hasDocumentUrls: !!documentUrls && Object.keys(documentUrls).length > 0,
    });
    return order;
  }

  /**
   * Audit / chat / referrals после того, как статус уже записан в БД
   * (в т.ч. из publish КП внутри общей транзакции).
   */
  async emitOrderStatusChangedSideEffects(
    orderId: string,
    from: OrderStatus,
    to: OrderStatus,
    meta?: { path?: string; httpMethod?: string; hasDocumentUrls?: boolean },
  ) {
    if (from === to) return;
    await this.audit.log({
      action: AuditAction.UPDATE,
      entityType: 'Order',
      entityId: orderId,
      path: meta?.path ?? `/api/v1/orders/admin/${orderId}/status`,
      httpMethod: meta?.httpMethod ?? 'PATCH',
      metadata: {
        from,
        to,
        hasDocumentUrls: meta?.hasDocumentUrls ?? false,
      },
    });
    if (to === OrderStatus.COMPLETED) {
      try {
        await this.referrals.ensureRewardsForCompletedOrder(orderId);
      } catch (e) {
        this.logger.error(
          `Referral rewards sync failed for order ${orderId}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    await this.orderChat.onOrderStatusChanged(orderId, to);
  }

  /**
   * `{ kind: url }`: пустой url удаляет документ; uploadedAt ставится только при новом/изменённом url.
   */
  private async syncOrderDocuments(orderId: string, documentUrls: Record<string, string>) {
    const existing = await this.prisma.orderDocument.findMany({
      where: { orderId },
      select: { kind: true, url: true },
    });
    const urlByKind = new Map(existing.map((d) => [d.kind, d.url]));
    const ops: Prisma.PrismaPromise<unknown>[] = [];
    for (const [rawKind, rawUrl] of Object.entries(documentUrls)) {
      const kind = rawKind.trim();
      if (!kind) continue;
      const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      const prevUrl = urlByKind.get(kind);
      if (!url) {
        if (prevUrl !== undefined) {
          ops.push(this.prisma.orderDocument.delete({ where: { orderId_kind: { orderId, kind } } }));
        }
        continue;
      }
      if (prevUrl === url) continue;
      ops.push(
        this.prisma.orderDocument.upsert({
          where: { orderId_kind: { orderId, kind } },
          create: { orderId, kind, url },
          update: { url, uploadedAt: new Date() },
        }),
      );
    }
    if (ops.length) await this.prisma.$transaction(ops);
  }

  /** Удаление заказа на согласовании (отмена заявки до начала работы). */
  async deletePendingApprovalOrderForAdmin(orderId: string) {
    const prev = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true },
    });
    if (!prev) throw new NotFoundException('Order not found');
    if (prev.status !== OrderStatus.PENDING_APPROVAL) {
      throw new BadRequestException('Удалять можно только заказ на согласовании');
    }
    await this.orderChat.purgeOrderChatMediaForOrder(orderId);
    await this.prisma.order.delete({ where: { id: orderId } });
    await this.audit.log({
      action: AuditAction.DELETE,
      entityType: 'Order',
      entityId: orderId,
      path: `/api/v1/orders/admin/${orderId}`,
      httpMethod: 'DELETE',
      metadata: { fromStatus: OrderStatus.PENDING_APPROVAL },
    });
  }

  // --- Подготовка заказа (черновик в ЛК) ---

  private draftInclude() {
    return {
      items: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] as const,
        include: {
          product: {
            select: {
              id: true,
              slug: true,
              name: true,
              images: { take: 1, orderBy: { sortOrder: 'asc' as const }, select: { url: true } },
            },
          },
          productVariant: { select: { id: true, price: true, productId: true } },
        },
      },
    } satisfies Prisma.OrderInclude;
  }

  private async findOrCreateDraftOrder(userId: string) {
    const existing = await this.prisma.order.findFirst({
      where: { userId, status: OrderStatus.DRAFT },
      orderBy: { updatedAt: 'desc' },
      include: this.draftInclude(),
    });
    if (existing) return existing;
    try {
      return await this.prisma.order.create({
        data: {
          userId,
          status: OrderStatus.DRAFT,
          totalAmount: new Prisma.Decimal(0),
          currency: 'RUB',
        },
        include: this.draftInclude(),
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const again = await this.prisma.order.findFirst({
          where: { userId, status: OrderStatus.DRAFT },
          orderBy: { updatedAt: 'desc' },
          include: this.draftInclude(),
        });
        if (again) return again;
      }
      throw e;
    }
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

  private resolveUnitAmount(
    userId: string,
    productId: string,
    productVariantId: string | null,
    snapshot: Record<string, unknown> | null,
    market?: string | null,
    incoterm: 'EXW' | 'DDP' = 'DDP',
  ): Promise<{ amount: number; incoterm: 'EXW' | 'DDP'; currency: OrderLinePriceCurrency }> {
    return this.tierPricing.resolveOrderLineUnitAmount(
      userId,
      productId,
      productVariantId,
      snapshot,
      market,
      incoterm,
    );
  }

  private formatPriceLabel(
    unitAmount: number,
    snapshot: Record<string, unknown> | null,
    currency: OrderLinePriceCurrency,
  ): string {
    if (unitAmount > 0) return formatUnitMoneyLabel(unitAmount, currency);
    if (currency !== 'RUB') return '—';
    const min = snapshot?.catalogPriceMinRub;
    const max = snapshot?.catalogPriceMaxRub;
    if (
      typeof min === 'number' &&
      typeof max === 'number' &&
      Number.isFinite(min) &&
      Number.isFinite(max) &&
      min > 0 &&
      max >= min
    ) {
      const a = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(min);
      const b = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(max);
      return min === max ? `~ ${a} ₽` : `~ ${a} – ${b} ₽`;
    }
    return '—';
  }

  /** `Order.totalAmount` — только DDP в ₽; EXW ¥ и DDP вне РФ не входят. */
  private async recalcDraftTotal(
    orderId: string,
    db: Pick<PrismaService, 'orderItem' | 'order'> = this.prisma,
  ) {
    const items = await db.orderItem.findMany({
      where: { orderId },
      select: { price: true, quantity: true, incoterm: true, snapshot: true },
    });
    let sum = 0;
    for (const it of items) {
      if (it.incoterm === PricingIncoterm.EXW) continue;
      if (!isOrderLineRub(it.snapshot)) continue;
      sum += Number(it.price) * it.quantity;
    }
    await db.order.update({
      where: { id: orderId },
      data: { totalAmount: new Prisma.Decimal(sum.toFixed(2)) },
    });
  }

  async getPreparationDraft(userId: string) {
    const order = await this.findOrCreateDraftOrder(userId);
    return this.formatPreparationResponse(order);
  }

  private formatPreparationResponse(
    order: Prisma.OrderGetPayload<{ include: ReturnType<OrdersService['draftInclude']> }>,
  ) {
    const snap = (row: { snapshot: unknown }) => (row.snapshot && typeof row.snapshot === 'object' ? row.snapshot as Record<string, unknown> : null);
    let totalCny = 0;
    const lines = order.items.map((it) => {
      const s = snap(it);
      const name =
        (s?.productName && typeof s.productName === 'string' && s.productName.trim()) ||
        it.product.name.trim() ||
        'Товар';
      const unitAmount = Number(it.price);
      const isExw = it.incoterm === PricingIncoterm.EXW;
      const currency = orderLinePriceCurrencyFromSnapshot(s ?? { incoterm: isExw ? 'EXW' : 'DDP' });
      const price = this.formatPriceLabel(unitAmount, s, currency);
      const lineTotal = unitAmount > 0 ? unitAmount * it.quantity : null;
      if (currency === 'CNY' && lineTotal != null) totalCny += lineTotal;
      const isRub = currency === 'RUB';
      const imageUrl =
        (s?.imageUrl && typeof s.imageUrl === 'string' && s.imageUrl.trim()) || it.product.images[0]?.url || null;
      return {
        id: it.id,
        productId: it.productId,
        productSlug: it.product.slug,
        name,
        price,
        metaRows: orderItemSnapshotMetaRows(s),
        quantity: it.quantity,
        unit: it.unit || 'шт',
        productVariantId: it.productVariantId,
        imageUrl,
        incoterm: isExw ? 'EXW' : 'DDP',
        currency,
        priceRubPerUnit: isRub && unitAmount > 0 ? unitAmount : null,
        priceCnyPerUnit: currency === 'CNY' && unitAmount > 0 ? unitAmount : null,
        lineTotalRub: isRub ? lineTotal : null,
        lineTotalCny: currency === 'CNY' ? lineTotal : null,
      };
    });
    return {
      orderId: order.id,
      customerName: order.customerName ?? '',
      deliveryAddress: order.deliveryAddress ?? '',
      comment: order.comment ?? '',
      totalRub: Number(order.totalAmount),
      totalCny: Math.round(totalCny * 100) / 100,
      lines,
    };
  }

  async patchPreparationDraft(userId: string, dto: PatchOrderPreparationDto) {
    const order = await this.findOrCreateDraftOrder(userId);
    if (order.userId !== userId) throw new NotFoundException();
    await this.prisma.order.update({
      where: { id: order.id },
      data: {
        customerName: dto.customerName !== undefined ? dto.customerName?.trim() || null : undefined,
        deliveryAddress: dto.deliveryAddress !== undefined ? dto.deliveryAddress?.trim() || null : undefined,
        comment: dto.comment !== undefined ? dto.comment?.trim() || null : undefined,
      },
    });
    return this.getPreparationDraft(userId);
  }

  async addPreparationLine(userId: string, dto: AddOrderPreparationLineDto) {
    const qty = dto.quantity != null && Number.isFinite(dto.quantity) ? Math.floor(dto.quantity) : 1;
    if (qty < 1) throw new BadRequestException('Некорректное количество');
    await this.validateProductLine(dto.productId, dto.productVariantId);
    const incoterm: 'EXW' | 'DDP' = dto.incoterm === 'EXW' ? 'EXW' : 'DDP';
    const snapshotIn = (dto.snapshot ?? {}) as Record<string, unknown>;
    const variantId = dto.productVariantId?.trim() || null;
    const { amount, currency } = await this.resolveUnitAmount(
      userId,
      dto.productId,
      variantId,
      snapshotIn,
      dto.market,
      incoterm,
    );
    if (!(amount > 0)) {
      throw new BadRequestException(
        incoterm === 'EXW'
          ? 'Нет цены EXW для этого варианта — нужна себестоимость в юанях'
          : 'Нет цены DDP для этого рынка',
      );
    }
    const snapshot = withOrderLinePriceMeta(snapshotIn, incoterm, currency);
    const order = await this.findOrCreateDraftOrder(userId);
    const maxSort = await this.prisma.orderItem.aggregate({
      where: { orderId: order.id },
      _max: { sortOrder: true },
    });
    const sortOrder = (maxSort._max.sortOrder ?? -1) + 1;
    await this.prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: dto.productId,
        productVariantId: variantId,
        quantity: qty,
        unit: (dto.unit?.trim() || 'шт').slice(0, 32),
        sortOrder,
        snapshot: snapshot as Prisma.InputJsonValue,
        incoterm: incoterm === 'EXW' ? PricingIncoterm.EXW : PricingIncoterm.DDP,
        price: new Prisma.Decimal(amount.toFixed(2)),
      },
    });
    await this.recalcDraftTotal(order.id);
    return this.getPreparationDraft(userId);
  }

  async patchPreparationLine(userId: string, lineId: string, dto: PatchOrderPreparationLineDto) {
    const line = await this.prisma.orderItem.findFirst({
      where: { id: lineId },
      include: { order: true },
    });
    if (!line || line.order.userId !== userId || line.order.status !== OrderStatus.DRAFT) {
      throw new NotFoundException();
    }
    await this.prisma.orderItem.update({
      where: { id: lineId },
      data: { quantity: dto.quantity },
    });
    await this.recalcDraftTotal(line.orderId);
    return this.getPreparationDraft(userId);
  }

  async removePreparationLine(userId: string, lineId: string) {
    const line = await this.prisma.orderItem.findFirst({
      where: { id: lineId },
      include: { order: true },
    });
    if (!line || line.order.userId !== userId || line.order.status !== OrderStatus.DRAFT) {
      throw new NotFoundException();
    }
    await this.prisma.orderItem.delete({ where: { id: lineId } });
    await this.recalcDraftTotal(line.orderId);
    return this.getPreparationDraft(userId);
  }

  async submitPreparationDraft(userId: string, dto?: SubmitPreparationDraftDto) {
    if (dto?.lineIds !== undefined && dto.lineIds.length === 0) {
      throw new BadRequestException('Передайте id выбранных позиций или не указывайте lineIds');
    }
    const lineIdsFilter =
      dto?.lineIds != null && dto.lineIds.length > 0 ? [...new Set(dto.lineIds.map((id) => id.trim()).filter(Boolean))] : null;

    const result = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { userId, status: OrderStatus.DRAFT },
        orderBy: { updatedAt: 'desc' },
        include: { items: true },
      });
      if (!order) throw new NotFoundException();
      if (order.items.length === 0) {
        throw new BadRequestException('Добавьте хотя бы один товар в заказ');
      }

      if (lineIdsFilter) {
        const allowed = new Set(order.items.map((i) => i.id));
        for (const id of lineIdsFilter) {
          if (!allowed.has(id)) {
            throw new BadRequestException('Указана позиция, которой нет в текущем заказе');
          }
        }
        const removeIds = order.items.filter((i) => !lineIdsFilter.includes(i.id)).map((i) => i.id);
        if (removeIds.length) {
          await tx.orderItem.deleteMany({ where: { id: { in: removeIds } } });
        }
      }

      const orderAfter = await tx.order.findFirst({
        where: { id: order.id },
        include: { items: true },
      });
      if (!orderAfter || orderAfter.items.length === 0) {
        throw new BadRequestException('Добавьте хотя бы один товар в заказ');
      }
      for (const it of orderAfter.items) {
        if (!(Number(it.price) > 0)) {
          throw new BadRequestException(
            'В заказе есть позиции без цены — удалите их или дождитесь расчёта',
          );
        }
      }

      const name = orderAfter.customerName?.trim();
      const addr = orderAfter.deliveryAddress?.trim();
      if (!name) throw new BadRequestException('Укажите ФИО заказчика');
      if (!addr) throw new BadRequestException('Укажите адрес доставки');

      await this.recalcDraftTotal(orderAfter.id, tx);

      let exwLineCount = 0;
      let totalCny = 0;
      for (const it of orderAfter.items) {
        if (it.incoterm !== PricingIncoterm.EXW) continue;
        exwLineCount += 1;
        totalCny += Number(it.price) * it.quantity;
      }
      totalCny = Math.round(totalCny * 100) / 100;

      const updated = await tx.order.update({
        where: { id: order.id },
        data: { status: OrderStatus.PENDING_APPROVAL },
        include: this.draftInclude(),
      });
      return {
        updated,
        itemCount: orderAfter.items.length,
        exwLineCount,
        totalCny,
      };
    });

    await this.audit.log({
      action: AuditAction.UPDATE,
      entityType: 'Order',
      entityId: result.updated.id,
      path: '/api/v1/orders/me/preparation/submit',
      httpMethod: 'POST',
      metadata: {
        to: OrderStatus.PENDING_APPROVAL,
        itemCount: result.itemCount,
        exwLineCount: result.exwLineCount,
        totalCny: result.totalCny,
        partialSubmit: Boolean(lineIdsFilter),
      },
    });
    try {
      await this.orderProgramSnapshots.captureForOrderIfNeeded(result.updated.id, userId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Order submit: program snapshot failed: ${msg}`);
    }
    void this.notifyStaffOrderSubmitted(result.updated.id).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Order submit: staff email notify failed: ${msg}`);
    });

    const comment = result.updated.comment?.trim();
    if (comment) {
      try {
        await this.orderChat.postMessage(result.updated.id, userId, UserRole.USER, {
          body: comment,
          attachments: [],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Order submit: chat comment failed: ${msg}`);
      }
    }

    return this.formatPreparationResponse(result.updated);
  }

  private async notifyStaffOrderSubmitted(orderId: string): Promise<void> {
    const recipients = await this.orderChat.getStaffNotifyEmailRecipients();
    if (!recipients.length) {
      this.logger.log(
        'Order submit: no staff email recipients (set ORDER_CHAT_STAFF_EMAIL or add admin/moderator emails)',
      );
      return;
    }
    const frontBase =
      this.config.get<string>('FRONTEND_PUBLIC_URL')?.replace(/\/+$/, '') ||
      this.config.get<string>('NEXT_PUBLIC_SITE_URL')?.replace(/\/+$/, '') ||
      'http://localhost:3000';
    const shortId =
      orderId.length >= 8 ? `${orderId.slice(0, 4)}…${orderId.slice(-4)}` : orderId;
    await this.mail.sendOrderSubmittedPendingApprovalStaff({
      recipients,
      orderDisplayId: shortId,
      orderId,
      adminOrderUrl: `${frontBase}/admin/orders/${encodeURIComponent(orderId)}`,
    });
  }
}
