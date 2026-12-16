import { describe, expect, it } from 'vitest';
import { minExwCnyFromVariantCosts } from './product-search-doc';

describe('minExwCnyFromVariantCosts', () => {
  it('берёт min EXW с наценкой бренда', () => {
    expect(
      minExwCnyFromVariantCosts(
        [{ costPriceCny: 1000 }, { costPriceCny: 800 }, { costPriceCny: null }],
        20,
      ),
    ).toBe(960);
  });

  it('пусто / без себеса → null (не 0 для Meili sort)', () => {
    expect(minExwCnyFromVariantCosts([], 20)).toBeNull();
    expect(minExwCnyFromVariantCosts([{ costPriceCny: 0 }], 20)).toBeNull();
  });
});
