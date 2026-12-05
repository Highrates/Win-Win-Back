import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  AuditAction,
  CommercialProposalStatus,
  CustomerKpDecision,
  OrderStatus,
  PricingIncoterm,
  Prisma,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

function buildService() {
  const prisma = {
    order: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      groupBy: vi.fn(async () => []),
    },
    orderItem: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      aggregate: vi.fn(async () => ({ _max: { sortOrder: 0 } })),
    },
    product: {
      findFirst: vi.fn(async () => ({ id: 'p1' })),
    },
    productVariant: {
      findFirst: vi.fn(async () => ({ id: 'v1' })),
    },
    commercialProposal: {
      findFirst: vi.fn(),
    },
    userProfile: {
      upsert: vi.fn(),
    },
    chatConversation: {
      findMany: vi.fn(async () => []),
    },
    orderDocument: {
      findMany: vi.fn(async () => [] as { kind: string; url: string }[]),
      upsert: vi.fn((args: unknown) => ({ op: 'upsert', args })),
      delete: vi.fn((args: unknown) => ({ op: 'delete', args })),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      if (typeof fn === 'function') return fn(prisma);
      return fn;
    }),
  };
  const audit = { log: vi.fn(async () => undefined) };
  const mail = {
    sendOrderSubmittedStaff: vi.fn(async () => undefined),
    sendOrderSubmittedPendingApprovalStaff: vi.fn(async () => undefined),
  };
  const orderChat = {
    unreadCustomerCountsForStaffOrders: vi.fn(async () => ({})),
    onOrderStatusChanged: vi.fn(async () => undefined),
    purgeOrderChatMediaForOrder: vi.fn(async () => undefined),
    getStaffNotifyEmailRecipients: vi.fn(async () => []),
    postMessage: vi.fn(async () => undefined),
  };
  const config = { get: vi.fn(() => undefined) };
  const referrals = { ensureRewardsForCompletedOrder: vi.fn(async () => undefined) };
  const orderProgramSnapshots = {
    captureForOrderIfNeeded: vi.fn(async () => undefined),
  };
  const tierPricing = {
    resolveOrderLineUnitAmount: vi.fn(async () => ({
      amount: 1200,
      incoterm: 'EXW' as const,
      currency: 'CNY' as const,
    })),
  };

  const service = new OrdersService(
    prisma as never,
    audit as never,
    mail as never,
    orderChat as never,
    config as never,
    referrals as never,
    orderProgramSnapshots as never,
    tierPricing as never,
  );

  return { service, prisma, audit, orderChat, tierPricing, orderProgramSnapshots };
}

describe('OrdersService.updateStatus', () => {
  it('same-status PATCH: 200 без audit и без onOrderStatusChanged', async () => {
    const existing = {
      id: 'ord1',
      status: OrderStatus.IN_TRANSIT,
      items: [],
    };
    const { service, prisma, audit, orderChat } = buildService();
    prisma.order.findUnique
      .mockResolvedValueOnce({ status: OrderStatus.IN_TRANSIT })
      .mockResolvedValueOnce(existing);

    const out = await service.updateStatus('ord1', OrderStatus.IN_TRANSIT);

    expect(out).toBe(existing);
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
    expect(orderChat.onOrderStatusChanged).not.toHaveBeenCalled();
  });

  it('валидный переход: update + audit + onOrderStatusChanged', async () => {
    const updated = {
      id: 'ord1',
      status: OrderStatus.COMPLETED,
      items: [],
    };
    const { service, prisma, audit, orderChat } = buildService();
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.RECEIVED });
    prisma.order.update.mockResolvedValue(updated);

    const out = await service.updateStatus('ord1', OrderStatus.COMPLETED);

    expect(out).toBe(updated);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.UPDATE,
        entityType: 'Order',
        entityId: 'ord1',
        metadata: expect.objectContaining({
          from: OrderStatus.RECEIVED,
          to: OrderStatus.COMPLETED,
        }),
      }),
    );
    expect(orderChat.onOrderStatusChanged).toHaveBeenCalledWith('ord1', OrderStatus.COMPLETED);
  });

  it('documentUrls: дата загрузки меняется только у нового/изменённого файла, пустой url удаляет', async () => {
    const { service, prisma } = buildService();
    prisma.order.findUnique
      .mockResolvedValueOnce({ status: OrderStatus.PAID })
      .mockResolvedValueOnce({ id: 'ord1', status: OrderStatus.PAID, items: [] });
    prisma.orderDocument.findMany.mockResolvedValue([
      { kind: 'invoice', url: 'https://s3/inv.pdf' },
      { kind: 'act', url: 'https://s3/act-old.pdf' },
      { kind: 'waybill', url: 'https://s3/wb.pdf' },
    ]);

    await service.updateStatus('ord1', OrderStatus.PAID, {
      invoice: 'https://s3/inv.pdf',
      act: 'https://s3/act-new.pdf',
      waybill: '',
      contract: 'https://s3/contract.pdf',
    });

    expect(prisma.orderDocument.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.orderDocument.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId_kind: { orderId: 'ord1', kind: 'act' } },
        update: { url: 'https://s3/act-new.pdf', uploadedAt: expect.any(Date) },
      }),
    );
    expect(prisma.orderDocument.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { orderId: 'ord1', kind: 'contract', url: 'https://s3/contract.pdf' },
      }),
    );
    expect(prisma.orderDocument.delete).toHaveBeenCalledWith({
      where: { orderId_kind: { orderId: 'ord1', kind: 'waybill' } },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('неизвестный заказ → NotFoundException', async () => {
    const { service, prisma } = buildService();
    prisma.order.findUnique.mockResolvedValue(null);

    await expect(service.updateStatus('missing', OrderStatus.COMPLETED)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('OrdersService.findManyForAdmin', () => {
  it('hasChatMessages: true когда есть ChatConversation по orderId', async () => {
    const { service, prisma } = buildService();
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'ord-a',
        status: OrderStatus.PENDING_APPROVAL,
        createdAt: new Date(),
        user: { id: 'u1', email: 'a@test.com', phone: null, profile: null },
        items: [],
      },
      {
        id: 'ord-b',
        status: OrderStatus.PENDING_APPROVAL,
        createdAt: new Date(),
        user: { id: 'u2', email: 'b@test.com', phone: null, profile: null },
        items: [],
      },
    ]);
    prisma.order.count.mockResolvedValue(2);
    prisma.chatConversation.findMany.mockResolvedValue([{ orderId: 'ord-a' }]);

    const out = await service.findManyForAdmin(1, 20);

    expect(out.items[0]?.hasChatMessages).toBe(true);
    expect(out.items[1]?.hasChatMessages).toBe(false);
  });
});

describe('OrdersService.getDashboardStatusSummaryForAdmin', () => {
  it('считает new и active', async () => {
    const { service, prisma } = buildService();
    prisma.order.count
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(2);

    const out = await service.getDashboardStatusSummaryForAdmin();

    expect(out).toEqual({ new: 3, active: 2 });
    expect(prisma.order.count).toHaveBeenCalledTimes(2);
  });
});

describe('OrdersService.findManyForAdmin period filter', () => {
  it('передаёт createdAt в where при from/to', async () => {
    const { service, prisma } = buildService();
    prisma.order.findMany.mockResolvedValue([]);
    prisma.order.count.mockResolvedValue(0);
    prisma.chatConversation.findMany.mockResolvedValue([]);

    const from = '2026-09-01T00:00:00.000Z';
    const to = '2026-09-02T00:00:00.000Z';
    await service.findManyForAdmin(1, 20, undefined, undefined, 'new', undefined, { from, to });

    const where = prisma.order.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toEqual(
      expect.objectContaining({
        AND: expect.arrayContaining([
          expect.objectContaining({
            createdAt: { gte: new Date(from), lt: new Date(to) },
          }),
        ]),
      }),
    );
  });
});

describe('OrdersService customer KP path', () => {
  const baseOrder = {
    id: 'ord-kp',
    status: OrderStatus.PROPOSAL_FORMED,
    customerKpDecision: null,
    customerKpDecisionVersion: null,
  };

  it('assert: mismatch expectedVersion → 409', async () => {
    const { service, prisma } = buildService();
    prisma.order.findFirst.mockResolvedValue(baseOrder);
    prisma.commercialProposal.findFirst.mockResolvedValue({ versionNumber: 2 });

    await expect(
      service.recordCommercialProposalDecisionForCustomer('u1', 'ord-kp', {
        decision: 'REJECTED',
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('decision: условный updateMany с expectedVersion', async () => {
    const { service, prisma } = buildService();
    prisma.order.findFirst.mockResolvedValue(baseOrder);
    prisma.commercialProposal.findFirst.mockResolvedValue({
      versionNumber: 3,
      status: CommercialProposalStatus.PUBLISHED,
    });
    prisma.order.updateMany.mockResolvedValue({ count: 1 });

    const out = await service.recordCommercialProposalDecisionForCustomer('u1', 'ord-kp', {
      decision: 'CHANGES_REQUESTED',
      expectedVersion: 3,
    });

    expect(out.customerKpDecision).toBe(CustomerKpDecision.CHANGES_REQUESTED);
    expect(out.customerKpDecisionVersion).toBe(3);
    expect(prisma.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          customerKpDecision: CustomerKpDecision.CHANGES_REQUESTED,
          customerKpDecisionVersion: 3,
        }),
      }),
    );
  });

  it('accept: невалидный ИНН → BadRequest', async () => {
    const { service, prisma } = buildService();
    prisma.order.findFirst.mockResolvedValue(baseOrder);
    prisma.commercialProposal.findFirst.mockResolvedValue({ versionNumber: 1 });

    await expect(
      service.acceptCommercialProposalForCustomer('u1', 'ord-kp', {
        expectedVersion: 1,
        requisites: {
          legalType: 'LLC',
          contactName: 'Иван Иванов',
          companyName: 'ООО Ромашка',
          inn: '1234567890',
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });

  it('accept: валидные реквизиты → APPROVED + profile upsert', async () => {
    const { service, prisma } = buildService();
    prisma.order.findFirst.mockResolvedValue(baseOrder);
    prisma.commercialProposal.findFirst.mockResolvedValue({ versionNumber: 1 });
    prisma.order.updateMany.mockResolvedValue({ count: 1 });
    prisma.userProfile.upsert.mockResolvedValue({});

    const out = await service.acceptCommercialProposalForCustomer('u1', 'ord-kp', {
      expectedVersion: 1,
      requisites: {
        legalType: 'LLC',
        contactName: 'Иван Иванов',
        companyName: 'ООО Ромашка',
        inn: '7707083893',
        bankName: 'Сбер',
        bankAccount: '40817810099910004316',
        bic: '044525225',
        phone: '+7 900 111-22-33',
      },
    });

    expect(out.status).toBe(OrderStatus.APPROVED);
    expect(prisma.userProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          inn: '7707083893',
          bankAccount: '40817810099910004316',
        }),
      }),
    );
    const upsertArg = prisma.userProfile.upsert.mock.calls[0]?.[0];
    expect(upsertArg.create).not.toHaveProperty('bic');
    expect(upsertArg.create).not.toHaveProperty('phone');
  });
});

describe('OrdersService EXW preparation', () => {
  it('recalcDraftTotal: смешанный черновик — только DDP ₽ в totalAmount', async () => {
    const { service, prisma } = buildService();
    prisma.orderItem.findMany.mockResolvedValue([
      {
        price: new Prisma.Decimal(5000),
        quantity: 2,
        incoterm: PricingIncoterm.DDP,
        snapshot: { priceCurrency: 'RUB', incoterm: 'DDP' },
      },
      {
        price: new Prisma.Decimal(1200),
        quantity: 3,
        incoterm: PricingIncoterm.EXW,
        snapshot: { priceCurrency: 'CNY', incoterm: 'EXW' },
      },
      {
        price: new Prisma.Decimal(800_000),
        quantity: 1,
        incoterm: PricingIncoterm.DDP,
        snapshot: { priceCurrency: 'KZT', incoterm: 'DDP' },
      },
    ]);
    prisma.order.update.mockResolvedValue({});

    await (service as unknown as { recalcDraftTotal: (id: string) => Promise<void> }).recalcDraftTotal(
      'ord-mix',
    );

    expect(prisma.order.update).toHaveBeenCalledWith({
      where: { id: 'ord-mix' },
      data: { totalAmount: new Prisma.Decimal('10000.00') },
    });
  });

  it('addPreparationLine: POST Incoterm EXW → CNY price + snapshot meta', async () => {
    const { service, prisma, tierPricing } = buildService();
    const draft = {
      id: 'ord-draft',
      userId: 'u1',
      status: OrderStatus.DRAFT,
      totalAmount: new Prisma.Decimal(0),
      currency: 'RUB',
      items: [],
    };
    prisma.order.findFirst
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ ...draft, items: [] });
    prisma.orderItem.findMany.mockResolvedValue([]);
    prisma.order.update.mockResolvedValue(draft);
    prisma.orderItem.create.mockResolvedValue({});

    await service.addPreparationLine('u1', {
      productId: 'p1',
      productVariantId: 'v1',
      quantity: 2,
      unit: 'шт',
      market: 'RU',
      incoterm: 'EXW',
      snapshot: { productName: 'Диван' },
    });

    expect(tierPricing.resolveOrderLineUnitAmount).toHaveBeenCalledWith(
      'u1',
      'p1',
      'v1',
      { productName: 'Диван' },
      'RU',
      'EXW',
    );
    expect(prisma.orderItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          incoterm: PricingIncoterm.EXW,
          price: new Prisma.Decimal('1200.00'),
          quantity: 2,
          snapshot: expect.objectContaining({
            incoterm: 'EXW',
            priceCurrency: 'CNY',
            productName: 'Диван',
          }),
        }),
      }),
    );
  });

  it('submitPreparationDraft: audit с exwLineCount и totalCny', async () => {
    const { service, prisma, audit, orderProgramSnapshots } = buildService();
    const items = [
      {
        id: 'li-ddp',
        price: new Prisma.Decimal(10_000),
        quantity: 1,
        incoterm: PricingIncoterm.DDP,
        snapshot: { priceCurrency: 'RUB' },
      },
      {
        id: 'li-exw',
        price: new Prisma.Decimal(1200),
        quantity: 2,
        incoterm: PricingIncoterm.EXW,
        snapshot: { priceCurrency: 'CNY', incoterm: 'EXW' },
      },
    ];
    const draft = {
      id: 'ord-sub',
      userId: 'u1',
      status: OrderStatus.DRAFT,
      customerName: 'Иван Иванов',
      deliveryAddress: 'Москва',
      comment: null,
      items,
    };
    prisma.order.findFirst
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce(draft);
    prisma.orderItem.findMany.mockResolvedValue(items);
    prisma.order.update
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        ...draft,
        status: OrderStatus.PENDING_APPROVAL,
        items: items.map((it) => ({
          ...it,
          product: { id: 'p1', slug: 'p', name: 'Товар', images: [] },
          productVariant: null,
          unit: 'шт',
          sortOrder: 0,
          productId: 'p1',
          productVariantId: null,
        })),
      });

    await service.submitPreparationDraft('u1');

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.UPDATE,
        entityType: 'Order',
        entityId: 'ord-sub',
        path: '/api/v1/orders/me/preparation/submit',
        metadata: expect.objectContaining({
          to: OrderStatus.PENDING_APPROVAL,
          itemCount: 2,
          exwLineCount: 1,
          totalCny: 2400,
          partialSubmit: false,
        }),
      }),
    );
    expect(orderProgramSnapshots.captureForOrderIfNeeded).toHaveBeenCalledWith('ord-sub', 'u1');
  });
});
