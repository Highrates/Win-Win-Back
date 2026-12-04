export declare const PRICING_MARKETS: readonly ["RU", "UZ", "KZ", "BY"];
export type PricingMarketCode = (typeof PRICING_MARKETS)[number];
export type PricingMarketMeta = {
    code: PricingMarketCode;
    label: string;
    /** Коротко для шапки. */
    shortLabel: string;
    currency: 'RUB' | 'UZS' | 'KZT' | 'BYN';
    destination: string;
};
export declare const PRICING_MARKET_META: Record<PricingMarketCode, PricingMarketMeta>;
export declare function parsePricingMarket(value: string | null | undefined): PricingMarketCode;
/** Страна по заголовку CDN/прокси. Нет заголовка или неизвестный код — Россия. */
export declare function marketFromCountryHeader(country: string | null | undefined): PricingMarketCode;
/** EXW в юанях: себес × (1 + наценка себес / 100). Пустая наценка — 0%. */
export declare function exwYuan(costPriceCny: number, exwMarkupPct?: number | null): number;
