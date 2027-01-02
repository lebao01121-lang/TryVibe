import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  ExchangePolicy,
  OrderChannel,
  RmaType,
  WarrantyPolicy,
} from '@atelier/contracts';
import {
  assertYaMeOnlineMinOrder,
  assertYaMeRmaItemEligibility,
  computeYaMeShippingFee,
  computeYaMeVipOrderDiscount,
  freezeYaMeOrderItemPolicy,
} from './yame-order-policy.util';

describe('YaMe Order, Freeship 50K, Dual-Axis VIP & RMA Policy Invariants ([F-02, F-07])', () => {
  it('[F-07] enforces >= 50.000đ minimum on STOREFRONT while exempting SHOWROOM_POS & replacement orders', () => {
    expect(() => assertYaMeOnlineMinOrder(OrderChannel.STOREFRONT, 49_000, false)).toThrowError(
      /50\.000/,
    );
    expect(() => assertYaMeOnlineMinOrder(OrderChannel.STOREFRONT, 50_000, false)).not.toThrow();
    expect(() => assertYaMeOnlineMinOrder(OrderChannel.SHOWROOM_POS, 29_000, false)).not.toThrow();
    expect(() => assertYaMeOnlineMinOrder(OrderChannel.STOREFRONT, 0, true)).not.toThrow();
  });

  it('unlocks 100% Freeship (0đ) at >= 50.000đ and charges base fee below 50.000đ', () => {
    expect(computeYaMeShippingFee('GHN', 49_000, 30_000)).toBe(30_000);
    expect(computeYaMeShippingFee('GHN', 50_000, 30_000)).toBe(0);
    expect(computeYaMeShippingFee('PICKUP', 25_000, 30_000)).toBe(0);
  });

  it('freezes 365d/0d warranty and 14d/promo/hygiene exchange policies on order_items', () => {
    const regularTee = freezeYaMeOrderItemPolicy('ao-thun-co-tron-non-branded', 197_000, 187_000);
    expect(regularTee.warrantyDays).toBe(365);
    expect(regularTee.warrantyPolicy).toBe(WarrantyPolicy.WARRANTY_365D);
    expect(regularTee.exchangePolicy).toBe(ExchangePolicy.EXCHANGE_14D_FULL);
    expect(regularTee.isReturnable).toBe(true);

    const launchPromoTee = freezeYaMeOrderItemPolicy('ao-polo-seventy-seven', 197_000, 158_000);
    expect(launchPromoTee.exchangePolicy).toBe(ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY);
    expect(launchPromoTee.isReturnable).toBe(true);

    const perfume = freezeYaMeOrderItemPolicy('nuoc-hoa-nam-edp-no-01', 297_000, 297_000);
    expect(perfume.warrantyDays).toBe(0);
    expect(perfume.warrantyPolicy).toBe(WarrantyPolicy.NONE);
    expect(perfume.exchangePolicy).toBe(ExchangePolicy.NON_EXCHANGEABLE_HYGIENE);
    expect(perfume.isReturnable).toBe(false);

    const boxer = freezeYaMeOrderItemPolicy('quan-lot-boxer-bamboo-combo-3', 197_000, 187_000);
    expect(boxer.exchangePolicy).toBe(ExchangePolicy.NON_EXCHANGEABLE_HYGIENE);
    expect(boxer.isReturnable).toBe(false);
  });

  it('computes 5-15% VIP discount strictly on non-deep-promo lines', () => {
    const vipVnd = computeYaMeVipOrderDiscount(
      [
        { basePriceVnd: 197_000, effectivePriceVnd: 187_000, qty: 1 }, // -5% baseline -> eligible
        { basePriceVnd: 197_000, effectivePriceVnd: 158_000, qty: 2 }, // -20% Launch -> skipped
        { basePriceVnd: 297_000, effectivePriceVnd: 282_000, qty: 1, isFlashSale: true }, // Flash Sale -> skipped
      ],
      10,
    );
    expect(vipVnd).toBe(18_700);
  });

  it('[F-02] blocks hygiene RMA, non-size-exchange on >=20% promo items, and cross-product/cross-color targetSkuId', () => {
    expect(() =>
      assertYaMeRmaItemEligibility({
        rmaType: RmaType.SIZE_EXCHANGE,
        item: {
          product_id: 'prod-perfume',
          product_name: 'Nước hoa Nam EDP No.01',
          color_name: 'Đen',
          is_returnable: false,
          exchange_policy: ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
        },
        replacementSnap: { productId: 'prod-perfume', colorName: 'Đen' },
        requireReplacement: true,
      }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.RMA_NOT_RETURNABLE }));

    expect(() =>
      assertYaMeRmaItemEligibility({
        rmaType: RmaType.RETURN_REFUND,
        item: {
          product_id: 'prod-polo',
          product_name: 'Áo Polo Seventy Seven',
          color_name: 'Đen',
          is_returnable: true,
          exchange_policy: ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY,
          applied_markdown_pct: 20,
        },
        requireReplacement: false,
      }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.RMA_NOT_RETURNABLE }));

    // Cross-product targetSkuId rejected (price-upgrade exploit [F-02])
    expect(() =>
      assertYaMeRmaItemEligibility({
        rmaType: RmaType.SIZE_EXCHANGE,
        item: {
          product_id: 'prod-polo',
          product_name: 'Áo Polo Seventy Seven',
          color_name: 'Đen',
          is_returnable: true,
          exchange_policy: ExchangePolicy.EXCHANGE_14D_FULL,
        },
        replacementSnap: { productId: 'prod-expensive-jacket', colorName: 'Đen' },
        requireReplacement: true,
      }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }));

    // Cross-color targetSkuId rejected
    expect(() =>
      assertYaMeRmaItemEligibility({
        rmaType: RmaType.SIZE_EXCHANGE,
        item: {
          product_id: 'prod-polo',
          product_name: 'Áo Polo Seventy Seven',
          color_name: 'Đen',
          is_returnable: true,
          exchange_policy: ExchangePolicy.EXCHANGE_14D_FULL,
        },
        replacementSnap: { productId: 'prod-polo', colorName: 'Trắng' },
        requireReplacement: true,
      }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }));

    // Same product + same color passes
    expect(() =>
      assertYaMeRmaItemEligibility({
        rmaType: RmaType.SIZE_EXCHANGE,
        item: {
          product_id: 'prod-polo',
          product_name: 'Áo Polo Seventy Seven',
          color_name: 'Đen',
          is_returnable: true,
          exchange_policy: ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY,
          applied_markdown_pct: 20,
        },
        replacementSnap: { productId: 'prod-polo', colorName: '  đen  ' },
        requireReplacement: true,
      }),
    ).not.toThrow();
  });
});
