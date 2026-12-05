export type OrderLinePriceCurrency = 'RUB' | 'CNY' | 'UZS' | 'KZT' | 'BYN';
/**
 * Валюта цены строки КП / заказа из snapshot.
 * EXW → CNY; DDP РФ → RUB; DDP вне РФ → UZS|KZT|BYN.
 */
export declare function orderLinePriceCurrencyFromSnapshot(snapshot: unknown): OrderLinePriceCurrency;
export declare function isOrderLineRub(snapshot: unknown): boolean;
export declare function isOrderLineCny(snapshot: unknown): boolean;
export declare function isOrderLineLocalMarketCurrency(currency: OrderLinePriceCurrency): boolean;
/** Подмешать условие цены и валюту в snapshot строки заказа / КП. */
export declare function withOrderLinePriceMeta(snapshot: Record<string, unknown> | null | undefined, incoterm: 'EXW' | 'DDP', priceCurrency?: OrderLinePriceCurrency): Record<string, unknown>;
