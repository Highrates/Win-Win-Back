import { describe, expect, it } from 'vitest';
import {
  PRICING_MARKETS,
  PRICING_MARKET_META,
  exwYuan,
  marketFromCountryHeader,
  parsePricingMarket,
} from '../src/index';

describe('pricing markets', () => {
  it('четыре рынка с валютой и городом DDP', () => {
    expect(PRICING_MARKETS).toEqual(['RU', 'UZ', 'KZ', 'BY']);
    expect(PRICING_MARKET_META.RU).toMatchObject({
      label: 'Россия',
      shortLabel: 'РФ',
      currency: 'RUB',
      destination: 'Москва',
    });
    expect(PRICING_MARKET_META.UZ).toMatchObject({
      currency: 'UZS',
      destination: 'Ташкент',
      shortLabel: 'УЗ',
    });
    expect(PRICING_MARKET_META.KZ).toMatchObject({
      currency: 'KZT',
      destination: 'Алматы',
      shortLabel: 'КЗ',
    });
    expect(PRICING_MARKET_META.BY).toMatchObject({
      currency: 'BYN',
      destination: 'Минск',
      shortLabel: 'РБ',
    });
  });

  it('неизвестный код рынка читается как Россия', () => {
    expect(parsePricingMarket('kz')).toBe('KZ');
    expect(parsePricingMarket(' by ')).toBe('BY');
    expect(parsePricingMarket('US')).toBe('RU');
    expect(parsePricingMarket(null)).toBe('RU');
    expect(parsePricingMarket(undefined)).toBe('RU');
  });

  it('заголовок страны CDN: UZ, KZ, BY, иначе Россия', () => {
    expect(marketFromCountryHeader('uz')).toBe('UZ');
    expect(marketFromCountryHeader('KZ')).toBe('KZ');
    expect(marketFromCountryHeader('by')).toBe('BY');
    expect(marketFromCountryHeader('RU')).toBe('RU');
    expect(marketFromCountryHeader('DE')).toBe('RU');
    expect(marketFromCountryHeader('')).toBe('RU');
    expect(marketFromCountryHeader(undefined)).toBe('RU');
  });

  it('наценка себес увеличивает юань, пустая наценка равна нулю', () => {
    expect(exwYuan(1000, 20)).toBe(1200);
    expect(exwYuan(1000, 0)).toBe(1000);
    expect(exwYuan(1000, null)).toBe(1000);
    expect(exwYuan(1000)).toBe(1000);
  });
});
