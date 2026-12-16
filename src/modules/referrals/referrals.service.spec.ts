import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { catalogTotalFromItems } from './referrals.service';

describe('catalogTotalFromItems', () => {
  it('пропускает EXW ¥ — в начисления только DDP ₽', () => {
    const total = catalogTotalFromItems([
      { price: new Prisma.Decimal(10_000), quantity: 2, incoterm: 'DDP', snapshot: { priceCurrency: 'RUB' } },
      { price: new Prisma.Decimal(1200), quantity: 5, incoterm: 'EXW', snapshot: { priceCurrency: 'CNY' } },
      { price: new Prisma.Decimal(500), quantity: 1, incoterm: null },
    ]);
    expect(total.toNumber()).toBe(20_500);
  });

  it('пропускает DDP вне РФ (UZS/KZT/BYN) — не ₽', () => {
    const total = catalogTotalFromItems([
      { price: new Prisma.Decimal(10_000), quantity: 1, incoterm: 'DDP', snapshot: { priceCurrency: 'RUB' } },
      { price: new Prisma.Decimal(1_760_000), quantity: 1, incoterm: 'DDP', snapshot: { priceCurrency: 'UZS' } },
      { price: new Prisma.Decimal(50_000), quantity: 2, incoterm: 'DDP', snapshot: { priceCurrency: 'KZT' } },
      { price: new Prisma.Decimal(300), quantity: 1, incoterm: 'DDP', snapshot: { priceCurrency: 'BYN' } },
    ]);
    expect(total.toNumber()).toBe(10_000);
  });

  it('EXW-only → 0', () => {
    const total = catalogTotalFromItems([
      { price: new Prisma.Decimal(800), quantity: 3, incoterm: 'EXW' },
    ]);
    expect(total.toNumber()).toBe(0);
  });
});
