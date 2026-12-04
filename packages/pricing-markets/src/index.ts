export const PRICING_MARKETS = ['RU', 'UZ', 'KZ', 'BY'] as const;

export type PricingMarketCode = (typeof PRICING_MARKETS)[number];

export type PricingMarketMeta = {
  code: PricingMarketCode;
  label: string;
  /** Коротко для шапки. */
  shortLabel: string;
  currency: 'RUB' | 'UZS' | 'KZT' | 'BYN';
  destination: string;
};

export const PRICING_MARKET_META: Record<PricingMarketCode, PricingMarketMeta> = {
  RU: { code: 'RU', label: 'Россия', shortLabel: 'РФ', currency: 'RUB', destination: 'Москва' },
  UZ: {
    code: 'UZ',
    label: 'Узбекистан',
    shortLabel: 'УЗ',
    currency: 'UZS',
    destination: 'Ташкент',
  },
  KZ: {
    code: 'KZ',
    label: 'Казахстан',
    shortLabel: 'КЗ',
    currency: 'KZT',
    destination: 'Алматы',
  },
  BY: { code: 'BY', label: 'Беларусь', shortLabel: 'РБ', currency: 'BYN', destination: 'Минск' },
};

export function parsePricingMarket(value: string | null | undefined): PricingMarketCode {
  const raw = value?.trim().toUpperCase();
  if (raw === 'UZ' || raw === 'KZ' || raw === 'BY' || raw === 'RU') return raw;
  return 'RU';
}

/** Страна по заголовку CDN/прокси. Нет заголовка или неизвестный код — Россия. */
export function marketFromCountryHeader(country: string | null | undefined): PricingMarketCode {
  return parsePricingMarket(country);
}

/** EXW в юанях: себес × (1 + наценка себес / 100). Пустая наценка — 0%. */
export function exwYuan(costPriceCny: number, exwMarkupPct?: number | null): number {
  const pct = exwMarkupPct != null && Number.isFinite(exwMarkupPct) ? exwMarkupPct : 0;
  return costPriceCny * (1 + pct / 100);
}
