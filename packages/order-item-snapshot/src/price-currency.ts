export type OrderLinePriceCurrency = 'RUB' | 'CNY' | 'UZS' | 'KZT' | 'BYN';

const LOCAL_CURRENCIES = new Set<OrderLinePriceCurrency>(['UZS', 'KZT', 'BYN']);

function asRecord(snapshot: unknown): Record<string, unknown> | null {
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    return snapshot as Record<string, unknown>;
  }
  return null;
}

function parseCurrency(raw: unknown): OrderLinePriceCurrency | null {
  if (raw === 'RUB' || raw === 'CNY' || raw === 'UZS' || raw === 'KZT' || raw === 'BYN') {
    return raw;
  }
  return null;
}

/**
 * Валюта цены строки КП / заказа из snapshot.
 * EXW → CNY; DDP РФ → RUB; DDP вне РФ → UZS|KZT|BYN.
 */
export function orderLinePriceCurrencyFromSnapshot(snapshot: unknown): OrderLinePriceCurrency {
  const s = asRecord(snapshot);
  if (!s) return 'RUB';
  if (s.incoterm === 'EXW') return 'CNY';
  const fromField = parseCurrency(s.priceCurrency);
  if (fromField) return fromField;
  return 'RUB';
}

export function isOrderLineRub(snapshot: unknown): boolean {
  return orderLinePriceCurrencyFromSnapshot(snapshot) === 'RUB';
}

export function isOrderLineCny(snapshot: unknown): boolean {
  return orderLinePriceCurrencyFromSnapshot(snapshot) === 'CNY';
}

export function isOrderLineLocalMarketCurrency(currency: OrderLinePriceCurrency): boolean {
  return LOCAL_CURRENCIES.has(currency);
}

/** Подмешать условие цены и валюту в snapshot строки заказа / КП. */
export function withOrderLinePriceMeta(
  snapshot: Record<string, unknown> | null | undefined,
  incoterm: 'EXW' | 'DDP',
  priceCurrency?: OrderLinePriceCurrency,
): Record<string, unknown> {
  const base = snapshot && typeof snapshot === 'object' ? { ...snapshot } : {};
  base.incoterm = incoterm;
  base.priceCurrency =
    priceCurrency ?? (incoterm === 'EXW' ? 'CNY' : 'RUB');
  return base;
}
