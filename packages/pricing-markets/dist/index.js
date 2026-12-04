"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PRICING_MARKET_META = exports.PRICING_MARKETS = void 0;
exports.parsePricingMarket = parsePricingMarket;
exports.marketFromCountryHeader = marketFromCountryHeader;
exports.exwYuan = exwYuan;
exports.PRICING_MARKETS = ['RU', 'UZ', 'KZ', 'BY'];
exports.PRICING_MARKET_META = {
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
function parsePricingMarket(value) {
    const raw = value?.trim().toUpperCase();
    if (raw === 'UZ' || raw === 'KZ' || raw === 'BY' || raw === 'RU')
        return raw;
    return 'RU';
}
/** Страна по заголовку CDN/прокси. Нет заголовка или неизвестный код — Россия. */
function marketFromCountryHeader(country) {
    return parsePricingMarket(country);
}
/** EXW в юанях: себес × (1 + наценка себес / 100). Пустая наценка — 0%. */
function exwYuan(costPriceCny, exwMarkupPct) {
    const pct = exwMarkupPct != null && Number.isFinite(exwMarkupPct) ? exwMarkupPct : 0;
    return costPriceCny * (1 + pct / 100);
}
