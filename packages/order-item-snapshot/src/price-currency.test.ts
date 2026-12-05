import { describe, expect, it } from 'vitest';
import {
  isOrderLineRub,
  orderLinePriceCurrencyFromSnapshot,
  withOrderLinePriceMeta,
} from './price-currency';

describe('orderLinePriceCurrencyFromSnapshot', () => {
  it('RUB by default', () => {
    expect(orderLinePriceCurrencyFromSnapshot(null)).toBe('RUB');
    expect(orderLinePriceCurrencyFromSnapshot({})).toBe('RUB');
    expect(orderLinePriceCurrencyFromSnapshot({ incoterm: 'DDP' })).toBe('RUB');
  });

  it('CNY for EXW / priceCurrency', () => {
    expect(orderLinePriceCurrencyFromSnapshot({ incoterm: 'EXW' })).toBe('CNY');
    expect(orderLinePriceCurrencyFromSnapshot({ priceCurrency: 'CNY' })).toBe('CNY');
  });

  it('local market DDP currencies', () => {
    expect(orderLinePriceCurrencyFromSnapshot({ priceCurrency: 'KZT' })).toBe('KZT');
    expect(orderLinePriceCurrencyFromSnapshot({ priceCurrency: 'UZS', incoterm: 'DDP' })).toBe('UZS');
  });
});

describe('withOrderLinePriceMeta', () => {
  it('sets EXW meta', () => {
    expect(withOrderLinePriceMeta({ productName: 'A' }, 'EXW')).toEqual({
      productName: 'A',
      incoterm: 'EXW',
      priceCurrency: 'CNY',
    });
  });

  it('sets DDP meta with market currency', () => {
    expect(withOrderLinePriceMeta(null, 'DDP', 'KZT')).toEqual({
      incoterm: 'DDP',
      priceCurrency: 'KZT',
    });
  });
});

describe('isOrderLineRub', () => {
  it('false for CNY / KZT', () => {
    expect(isOrderLineRub({ priceCurrency: 'CNY' })).toBe(false);
    expect(isOrderLineRub({ priceCurrency: 'KZT' })).toBe(false);
    expect(isOrderLineRub({ incoterm: 'DDP' })).toBe(true);
  });
});
