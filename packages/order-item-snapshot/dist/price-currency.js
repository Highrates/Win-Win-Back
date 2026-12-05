"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.orderLinePriceCurrencyFromSnapshot = orderLinePriceCurrencyFromSnapshot;
exports.isOrderLineRub = isOrderLineRub;
exports.isOrderLineCny = isOrderLineCny;
exports.isOrderLineLocalMarketCurrency = isOrderLineLocalMarketCurrency;
exports.withOrderLinePriceMeta = withOrderLinePriceMeta;
const LOCAL_CURRENCIES = new Set(['UZS', 'KZT', 'BYN']);
function asRecord(snapshot) {
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        return snapshot;
    }
    return null;
}
function parseCurrency(raw) {
    if (raw === 'RUB' || raw === 'CNY' || raw === 'UZS' || raw === 'KZT' || raw === 'BYN') {
        return raw;
    }
    return null;
}
/**
 * Валюта цены строки КП / заказа из snapshot.
 * EXW → CNY; DDP РФ → RUB; DDP вне РФ → UZS|KZT|BYN.
 */
function orderLinePriceCurrencyFromSnapshot(snapshot) {
    const s = asRecord(snapshot);
    if (!s)
        return 'RUB';
    if (s.incoterm === 'EXW')
        return 'CNY';
    const fromField = parseCurrency(s.priceCurrency);
    if (fromField)
        return fromField;
    return 'RUB';
}
function isOrderLineRub(snapshot) {
    return orderLinePriceCurrencyFromSnapshot(snapshot) === 'RUB';
}
function isOrderLineCny(snapshot) {
    return orderLinePriceCurrencyFromSnapshot(snapshot) === 'CNY';
}
function isOrderLineLocalMarketCurrency(currency) {
    return LOCAL_CURRENCIES.has(currency);
}
/** Подмешать условие цены и валюту в snapshot строки заказа / КП. */
function withOrderLinePriceMeta(snapshot, incoterm, priceCurrency) {
    const base = snapshot && typeof snapshot === 'object' ? { ...snapshot } : {};
    base.incoterm = incoterm;
    base.priceCurrency =
        priceCurrency ?? (incoterm === 'EXW' ? 'CNY' : 'RUB');
    return base;
}
