import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ProductSpuDto } from '@atelier/contracts';
import { withFlashSalePrices, type ActiveFlashSaleEventView } from '../lib/catalog-data';

it('puts the Flash Sale price on a product only while quota is left', () => {
  const product = (id: string) =>
    ({
      id,
      minPriceVnd: 1_000_000,
      variants: [
        { id: 'v', skus: [{ id: `${id}-m`, basePriceVnd: 1_000_000, salePriceVnd: null }] },
      ],
    }) as unknown as ProductSpuDto;
  const item = { flashPriceVnd: 700_000, flashQuota: 10 };
  const events = [
    {
      items: [
        { ...item, skuId: 'sale-m', productId: 'sale', soldQty: 9 },
        { ...item, skuId: 'sold-out-m', productId: 'sold-out', soldQty: 10 },
      ],
    },
  ] as unknown as ActiveFlashSaleEventView[];

  const prices = withFlashSalePrices(['sale', 'sold-out', 'regular'].map(product), events).map(
    (p) => [p.minPriceVnd, p.variants[0]?.skus[0]?.salePriceVnd],
  );

  assert.deepEqual(prices, [
    [700_000, 700_000],
    [1_000_000, null],
    [1_000_000, null],
  ]);
});
