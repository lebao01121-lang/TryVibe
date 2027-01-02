import { afterEach, expect, it, vi } from 'vitest';
import type { CartRedisService } from '../cache/cart-redis.service';
import { UpstreamClientService } from '../clients/upstream.client';
import { loadCartOutfitConfig } from '../config/env';
import type { CartDbService } from '../db/cart-db.service';
import { CartOutfitService } from './cart-outfit.service';

const USER_ID = 'user-1';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Cart with 2 x sku-sale and 1 x sku-sold-out, both 1,000,000 VND, and the given answer from payment-promo. */
async function cartTotal(flashSales: () => Promise<Response>) {
  const config = loadCartOutfitConfig();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith(config.upstreams.paymentPromoServiceUrl)) return flashSales();
    if (url.endsWith('/skus/snapshot')) {
      return Response.json({
        data: ['sku-sale', 'sku-sold-out'].map((skuId) => ({ skuId, basePriceVnd: 1_000_000 })),
      });
    }
    return Response.json({ data: {} });
  });
  const item = { productId: 'p', variantId: 'v', slot: null, bundleGroupId: null };
  const state = {
    ownerKey: `user:${USER_ID}`,
    packagingOptionId: null,
    items: [
      { ...item, id: '1', skuId: 'sku-sale', qty: 2 },
      { ...item, id: '2', skuId: 'sku-sold-out', qty: 1 },
    ],
  };
  const service = new CartOutfitService(
    config,
    {} as CartDbService,
    { getJson: async () => state } as unknown as CartRedisService,
    new UpstreamClientService(config),
  );
  const cart = await service.getCart({ userId: USER_ID, guestSessionId: null, correlationId: 'c' });
  return { prices: cart.items.map((i) => i.unitPriceVnd), subtotalVnd: cart.subtotalVnd };
}

it('shows the Flash Sale price that order-rma will charge, and only while quota is left', async () => {
  const items = [
    { skuId: 'sku-sale', flashPriceVnd: 700_000, flashQuota: 10, flashSold: 9 },
    { skuId: 'sku-sold-out', flashPriceVnd: 700_000, flashQuota: 10, flashSold: 10 },
  ];
  expect(await cartTotal(async () => Response.json({ data: [{ items }] }))).toEqual({
    prices: [700_000, 1_000_000],
    subtotalVnd: 2_400_000,
  });
});

it('keeps the regular price when payment-promo is unreachable', async () => {
  expect(
    await cartTotal(async () => {
      throw new Error('ECONNREFUSED');
    }),
  ).toEqual({ prices: [1_000_000, 1_000_000], subtotalVnd: 3_000_000 });
});
