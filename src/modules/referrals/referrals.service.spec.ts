import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { catalogTotalFromItems } from './referrals.service';

describe('catalogTotalFromItems', () => {
  it('пропускает EXW ¥ — в начисления только DDP', () => {
    const total = catalogTotalFromItems([
      { price: new Prisma.Decimal(10_000), quantity: 2, incoterm: 'DDP' },
      { price: new Prisma.Decimal(1200), quantity: 5, incoterm: 'EXW' },
      { price: new Prisma.Decimal(500), quantity: 1, incoterm: null },
    ]);
    expect(total.toNumber()).toBe(20_500);
  });

  it('EXW-only → 0', () => {
    const total = catalogTotalFromItems([
      { price: new Prisma.Decimal(800), quantity: 3, incoterm: 'EXW' },
    ]);
    expect(total.toNumber()).toBe(0);
  });
});
