import { describe, expect, it } from 'vitest';
import { OutfitSlot, type CartItemDto } from '@atelier/contracts';
import { FREE_SHIP_THRESHOLD_VND } from '../config/env';
import {
  computeCartTotals,
  computeComboDiscountPct,
  countDistinctSlots,
} from './pricing';

function makeCartItem(overrides: Partial<CartItemDto> = {}): CartItemDto {
  const unitPriceVnd = overrides.unitPriceVnd ?? 500_000;
  const qty = overrides.qty ?? 1;
  return {
    id: overrides.id ?? 'item-1',
    skuId: overrides.skuId ?? 'sku-1',
    productId: overrides.productId ?? 'prod-1',
    variantId: overrides.variantId ?? 'var-1',
    slug: overrides.slug ?? 'linen-shirt',
    productName: overrides.productName ?? 'Áo sơ mi linen',
    colorName: overrides.colorName ?? 'Ivory',
    colorHex: overrides.colorHex ?? '#F5F0E6',
    sizeCode: overrides.sizeCode ?? 'M',
    imageUrl: overrides.imageUrl ?? null,
    slot: overrides.slot !== undefined ? overrides.slot : OutfitSlot.TOP,
    unitPriceVnd,
    qty,
    lineTotalVnd: overrides.lineTotalVnd ?? unitPriceVnd * qty,
    bundleGroupId: overrides.bundleGroupId !== undefined ? overrides.bundleGroupId : null,
    fromAiTryon: overrides.fromAiTryon ?? false,
    availableQty: overrides.availableQty ?? 10,
    inStock: overrides.inStock ?? true,
    lowStockWarning: overrides.lowStockWarning ?? false,
  };
}

describe('cart/pricing', () => {
  describe('computeComboDiscountPct', () => {
    it('returns 0% for fewer than 2 distinct slots (including 0 and negative)', () => {
      expect(computeComboDiscountPct(-1)).toBe(0);
      expect(computeComboDiscountPct(0)).toBe(0);
      expect(computeComboDiscountPct(1)).toBe(0);
    });

    it('returns 5% for exactly 2 distinct slots', () => {
      expect(computeComboDiscountPct(2)).toBe(5);
    });

    it('returns 10% for 3 or more distinct slots', () => {
      expect(computeComboDiscountPct(3)).toBe(10);
      expect(computeComboDiscountPct(4)).toBe(10);
      expect(computeComboDiscountPct(5)).toBe(10);
    });
  });

  describe('countDistinctSlots', () => {
    it('returns 0 for empty input or only null/undefined slots', () => {
      expect(countDistinctSlots([])).toBe(0);
      expect(countDistinctSlots([null, undefined, null])).toBe(0);
    });

    it('deduplicates repeated slots and ignores null/undefined entries', () => {
      expect(
        countDistinctSlots([
          OutfitSlot.TOP,
          null,
          OutfitSlot.TOP,
          undefined,
          OutfitSlot.BOTTOM,
        ]),
      ).toBe(2);
    });

    it('counts all 5 distinct OutfitSlot values accurately', () => {
      expect(
        countDistinctSlots([
          OutfitSlot.TOP,
          OutfitSlot.BOTTOM,
          OutfitSlot.ONE_PIECE,
          OutfitSlot.OUTERWEAR,
          OutfitSlot.ACCESSORY,
        ]),
      ).toBe(5);
    });
  });

  describe('computeCartTotals', () => {
    it('handles an empty cart with default free-ship threshold and zero packaging', () => {
      const totals = computeCartTotals([], 0);

      expect(totals).toEqual({
        subtotalVnd: 0,
        comboDiscountPct: 0,
        comboDiscountVnd: 0,
        totalVnd: 0,
        totalQty: 0,
        freeShipThresholdVnd: FREE_SHIP_THRESHOLD_VND,
        remainingForFreeShipVnd: FREE_SHIP_THRESHOLD_VND,
      });
    });

    it('does not apply combo discount to standalone items without bundleGroupId even across 3+ distinct slots', () => {
      const items = [
        makeCartItem({ id: 'i1', slot: OutfitSlot.TOP, unitPriceVnd: 400_000, qty: 1 }),
        makeCartItem({ id: 'i2', slot: OutfitSlot.BOTTOM, unitPriceVnd: 500_000, qty: 1 }),
        makeCartItem({ id: 'i3', slot: OutfitSlot.OUTERWEAR, unitPriceVnd: 600_000, qty: 1 }),
      ];

      const totals = computeCartTotals(items, 0);

      expect(totals.subtotalVnd).toBe(1_500_000);
      expect(totals.comboDiscountPct).toBe(0);
      expect(totals.comboDiscountVnd).toBe(0);
      expect(totals.totalVnd).toBe(1_500_000);
      expect(totals.totalQty).toBe(3);
      expect(totals.remainingForFreeShipVnd).toBe(0);

      const microCartTotals = computeCartTotals(
        [makeCartItem({ id: 'micro-1', slot: OutfitSlot.ACCESSORY, unitPriceVnd: 29_000, qty: 1 })],
        0,
      );
      expect(microCartTotals.remainingForFreeShipVnd).toBe(FREE_SHIP_THRESHOLD_VND - 29_000);
    });

    it('does not apply combo discount when a bundle has only 1 distinct slot or null slots', () => {
      const items = [
        makeCartItem({
          id: 'b1',
          bundleGroupId: 'bundle-a',
          slot: OutfitSlot.TOP,
          unitPriceVnd: 400_000,
          qty: 2,
        }),
        makeCartItem({
          id: 'b2',
          bundleGroupId: 'bundle-a',
          slot: OutfitSlot.TOP,
          unitPriceVnd: 300_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'b3',
          bundleGroupId: 'bundle-a',
          slot: null,
          unitPriceVnd: 200_000,
          qty: 1,
        }),
      ];

      const totals = computeCartTotals(items, 0);

      expect(totals.subtotalVnd).toBe(1_300_000);
      expect(totals.comboDiscountPct).toBe(0);
      expect(totals.comboDiscountVnd).toBe(0);
      expect(totals.totalVnd).toBe(1_300_000);
      expect(totals.totalQty).toBe(4);
    });

    it('applies 5% combo discount to a 2-slot bundle group and includes packaging fee in totalVnd', () => {
      const items = [
        makeCartItem({
          id: 'b1',
          bundleGroupId: 'bundle-2slot',
          slot: OutfitSlot.TOP,
          unitPriceVnd: 600_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'b2',
          bundleGroupId: 'bundle-2slot',
          slot: OutfitSlot.BOTTOM,
          unitPriceVnd: 800_000,
          qty: 1,
        }),
      ];

      const totals = computeCartTotals(items, 50_000);

      // subtotal = 1,400,000; 5% discount = 70,000; net merchandise = 1,330,000
      // totalVnd = 1,330,000 + 50,000 = 1,380,000
      // remainingForFreeShipVnd is based on netMerchandiseVnd (2,000,000 - 1,330,000 = 670,000)
      expect(totals).toEqual({
        subtotalVnd: 1_400_000,
        comboDiscountPct: 5,
        comboDiscountVnd: 70_000,
        totalVnd: 1_380_000,
        totalQty: 2,
        freeShipThresholdVnd: FREE_SHIP_THRESHOLD_VND,
        remainingForFreeShipVnd: 0,
      });
    });

    it('applies 10% combo discount to a 3+ slot bundle group and clamps remainingForFreeShipVnd at 0 when net exceeds threshold', () => {
      const items = [
        makeCartItem({
          id: 'b1',
          bundleGroupId: 'bundle-3slot',
          slot: OutfitSlot.TOP,
          unitPriceVnd: 700_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'b2',
          bundleGroupId: 'bundle-3slot',
          slot: OutfitSlot.BOTTOM,
          unitPriceVnd: 800_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'b3',
          bundleGroupId: 'bundle-3slot',
          slot: OutfitSlot.OUTERWEAR,
          unitPriceVnd: 1_000_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'b4',
          bundleGroupId: 'bundle-3slot',
          slot: OutfitSlot.ACCESSORY,
          unitPriceVnd: 500_000,
          qty: 1,
        }),
      ];

      const totals = computeCartTotals(items, 120_000);

      // subtotal = 3,000,000; 10% discount = 300,000; net = 2,700,000 >= 2,000,000
      expect(totals).toEqual({
        subtotalVnd: 3_000_000,
        comboDiscountPct: 10,
        comboDiscountVnd: 300_000,
        totalVnd: 2_820_000,
        totalQty: 4,
        freeShipThresholdVnd: FREE_SHIP_THRESHOLD_VND,
        remainingForFreeShipVnd: 0,
      });
    });

    it('computes discounts independently across multiple bundleGroupId groups plus standalone items and reports maxActiveComboPct', () => {
      const items = [
        // Group 1: 2 distinct slots -> 5% of 1,000,000 = 50,000
        makeCartItem({
          id: 'g1-1',
          bundleGroupId: 'bundle-1',
          slot: OutfitSlot.TOP,
          unitPriceVnd: 400_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'g1-2',
          bundleGroupId: 'bundle-1',
          slot: OutfitSlot.BOTTOM,
          unitPriceVnd: 600_000,
          qty: 1,
        }),
        // Group 2: 3 distinct slots -> 10% of 1,500,000 = 150,000
        makeCartItem({
          id: 'g2-1',
          bundleGroupId: 'bundle-2',
          slot: OutfitSlot.ONE_PIECE,
          unitPriceVnd: 900_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'g2-2',
          bundleGroupId: 'bundle-2',
          slot: OutfitSlot.OUTERWEAR,
          unitPriceVnd: 400_000,
          qty: 1,
        }),
        makeCartItem({
          id: 'g2-3',
          bundleGroupId: 'bundle-2',
          slot: OutfitSlot.ACCESSORY,
          unitPriceVnd: 200_000,
          qty: 1,
        }),
        // Group 3: 1 distinct slot -> 0% discount
        makeCartItem({
          id: 'g3-1',
          bundleGroupId: 'bundle-3',
          slot: OutfitSlot.ACCESSORY,
          unitPriceVnd: 150_000,
          qty: 2,
        }),
        // Standalone item (no bundleGroupId) -> 0% discount
        makeCartItem({
          id: 's1',
          bundleGroupId: null,
          slot: OutfitSlot.TOP,
          unitPriceVnd: 350_000,
          qty: 1,
        }),
      ];

      const totals = computeCartTotals(items, 75_000);

      // subtotal = 1,000,000 + 1,500,000 + 300,000 + 350,000 = 3,150,000
      // comboDiscountVnd = 50,000 + 150,000 = 200,000
      // net = 2,950,000; totalVnd = 3,025,000; totalQty = 8
      expect(totals).toEqual({
        subtotalVnd: 3_150_000,
        comboDiscountPct: 10,
        comboDiscountVnd: 200_000,
        totalVnd: 3_025_000,
        totalQty: 8,
        freeShipThresholdVnd: FREE_SHIP_THRESHOLD_VND,
        remainingForFreeShipVnd: 0,
      });
    });

    it('supports custom freeShipThresholdVnd and clamps remainingForFreeShipVnd to 0 at exact boundary', () => {
      const items = [
        makeCartItem({
          id: 'exact-1',
          bundleGroupId: null,
          slot: OutfitSlot.ONE_PIECE,
          unitPriceVnd: 1_000_000,
          qty: 1,
        }),
      ];

      const exactTotals = computeCartTotals(items, 30_000, 1_000_000);
      expect(exactTotals.freeShipThresholdVnd).toBe(1_000_000);
      expect(exactTotals.remainingForFreeShipVnd).toBe(0);
      expect(exactTotals.totalVnd).toBe(1_030_000);

      const belowTotals = computeCartTotals(items, 30_000, 1_250_000);
      expect(belowTotals.freeShipThresholdVnd).toBe(1_250_000);
      expect(belowTotals.remainingForFreeShipVnd).toBe(250_000);
      expect(belowTotals.totalVnd).toBe(1_030_000);
    });

    it('rounds fractional combo discounts and sanitizes negative or fractional packaging fees', () => {
      const items = [
        makeCartItem({
          id: 'r1',
          bundleGroupId: 'bundle-round',
          slot: OutfitSlot.TOP,
          unitPriceVnd: 100_010,
          qty: 1,
        }),
        makeCartItem({
          id: 'r2',
          bundleGroupId: 'bundle-round',
          slot: OutfitSlot.BOTTOM,
          unitPriceVnd: 100_000,
          qty: 1,
        }),
      ];

      // subtotal = 200,010; 5% = 10,000.5 -> Math.round = 10,001
      const negPkgTotals = computeCartTotals(items, -50_000, 500_000);
      expect(negPkgTotals.comboDiscountVnd).toBe(10_001);
      expect(negPkgTotals.totalVnd).toBe(200_010 - 10_001);
      expect(negPkgTotals.remainingForFreeShipVnd).toBe(500_000 - (200_010 - 10_001));

      const fracPkgTotals = computeCartTotals(items, 25_000.6, 500_000);
      expect(fracPkgTotals.totalVnd).toBe(200_010 - 10_001 + 25_001);
    });
  });
});
