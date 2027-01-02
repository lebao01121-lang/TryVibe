import { z } from 'zod';
import {
  LoyaltyTierSchema,
  PromotionRuleJsonbSchema as ContractPromotionRuleJsonbSchema,
  PromotionStackingGroupSchema,
  type LoyaltyTier,
  type PromotionRuleJsonb as ContractPromotionRuleJsonb,
  type PromotionStackingGroup,
} from '@atelier/contracts';

export type LoyaltyTierCode = LoyaltyTier;
export type PromotionStackingGroupCode = PromotionStackingGroup;
export type PromotionRuleJsonb = ContractPromotionRuleJsonb;

export const LOYALTY_TIER_RANK: Record<LoyaltyTierCode, number> = {
  SLEEPING: 0,
  MEMBER: 1,
  SILVER: 2,
  GOLD: 3,
  PLATINUM: 4,
  DIAMOND: 5,
};

export function isYaMeDeepPromoLine(item: {
  unitPriceVnd: number;
  basePriceVnd?: number;
  isDeepPromoItem?: boolean;
}): boolean {
  if (item.isDeepPromoItem) return true;
  return Boolean(
    item.basePriceVnd &&
      item.basePriceVnd > 0 &&
      (item.basePriceVnd - item.unitPriceVnd) / item.basePriceVnd >= 0.195,
  );
}

export const LoyaltyTierCodeSchema = LoyaltyTierSchema;
export const PromotionStackingGroupCodeSchema = PromotionStackingGroupSchema;

export const BxgyRuleSchema = z.object({
  buyQty: z.coerce.number().int().positive(),
  getQty: z.coerce.number().int().positive(),
  discountPct: z.coerce.number().min(1).max(100).optional(),
  getDiscountPct: z.coerce.number().min(1).max(100).optional(),
  targetScope: z.enum(['ALL', 'ELIGIBLE', 'SAME_PRODUCT', 'CATEGORY', 'SKU_LIST']).optional(),
  targetCategorySlugs: z.array(z.string().min(1)).optional(),
  targetProductIds: z.array(z.string().min(1)).optional(),
});

export const SpendTierRuleSchema = z.object({
  minSubtotalVnd: z.coerce.number().int().nonnegative(),
  discountVnd: z.coerce.number().int().nonnegative().optional(),
  discountPct: z.coerce.number().min(0).max(100).optional(),
  maxDiscountVnd: z.coerce.number().int().nonnegative().nullable().optional(),
});

export const DynamicComboRuleSchema = z.object({
  minDistinctSlots: z.coerce.number().int().positive().optional(),
  minItems: z.coerce.number().int().positive().optional(),
  minDistinctItems: z.coerce.number().int().positive().optional(),
  discountPct: z.coerce.number().min(0).max(100).optional(),
  discountVnd: z.coerce.number().int().nonnegative().optional(),
});

export const FlexiblePromotionRuleSchema = z
  .object({
    bxgy: BxgyRuleSchema.nullable().optional(),
    spendTiers: z.array(SpendTierRuleSchema).optional(),
    dynamicCombo: DynamicComboRuleSchema.nullable().optional(),
    firstOrderOnly: z.boolean().optional(),
    minLoyaltyTier: LoyaltyTierSchema.nullable().optional(),
    autoApply: z.boolean().optional(),
    targetCategorySlugs: z.array(z.string().min(1)).optional(),
    excludeFlashSaleItems: z.boolean().optional(),
  })
  .passthrough();

export function parsePromotionRuleJsonb(
  raw: Record<string, unknown> | string | null | undefined,
): ContractPromotionRuleJsonb {
  if (!raw) return {};
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  const strict = ContractPromotionRuleJsonbSchema.safeParse(obj);
  if (strict.success) {
    return strict.data;
  }
  const flex = FlexiblePromotionRuleSchema.safeParse(obj);
  if (!flex.success) {
    return {};
  }
  const data = flex.data;
  const normalizedBxgy = data.bxgy
    ? {
        buyQty: data.bxgy.buyQty,
        getQty: data.bxgy.getQty,
        getDiscountPct: data.bxgy.getDiscountPct ?? data.bxgy.discountPct ?? 100,
        ...(data.bxgy.targetScope && data.bxgy.targetScope !== 'ELIGIBLE'
          ? { targetScope: data.bxgy.targetScope }
          : { targetScope: 'ALL' as const }),
        ...(data.bxgy.targetCategorySlugs ? { targetCategorySlugs: data.bxgy.targetCategorySlugs } : {}),
        ...(data.bxgy.targetProductIds ? { targetProductIds: data.bxgy.targetProductIds } : {}),
      }
    : data.bxgy;
  const normalizedCombo = data.dynamicCombo
    ? {
        ...(data.dynamicCombo.minDistinctSlots ? { minDistinctSlots: data.dynamicCombo.minDistinctSlots } : {}),
        ...(data.dynamicCombo.minDistinctItems ?? data.dynamicCombo.minItems
          ? { minDistinctItems: data.dynamicCombo.minDistinctItems ?? data.dynamicCombo.minItems }
          : {}),
        ...(data.dynamicCombo.discountPct !== undefined ? { discountPct: data.dynamicCombo.discountPct } : {}),
        ...(data.dynamicCombo.discountVnd !== undefined ? { discountVnd: data.dynamicCombo.discountVnd } : {}),
      }
    : data.dynamicCombo;
  const normalizedTiers = data.spendTiers
    ?.filter((t) => t.minSubtotalVnd > 0 && (t.discountVnd !== undefined || t.discountPct !== undefined))
    .map((t) => ({
      minSubtotalVnd: t.minSubtotalVnd,
      ...(t.discountVnd !== undefined ? { discountVnd: t.discountVnd } : {}),
      ...(t.discountPct !== undefined ? { discountPct: t.discountPct } : {}),
      ...(t.maxDiscountVnd !== undefined ? { maxDiscountVnd: t.maxDiscountVnd } : {}),
    }));

  return {
    ...(normalizedBxgy !== undefined ? { bxgy: normalizedBxgy } : {}),
    ...(normalizedTiers && normalizedTiers.length > 0 ? { spendTiers: normalizedTiers } : {}),
    ...(normalizedCombo !== undefined ? { dynamicCombo: normalizedCombo } : {}),
    ...(data.firstOrderOnly !== undefined ? { firstOrderOnly: data.firstOrderOnly } : {}),
    ...(data.minLoyaltyTier !== undefined ? { minLoyaltyTier: data.minLoyaltyTier } : {}),
    ...(data.autoApply !== undefined ? { autoApply: data.autoApply } : {}),
    ...(data.targetCategorySlugs ? { targetCategorySlugs: data.targetCategorySlugs } : {}),
    ...(data.excludeFlashSaleItems !== undefined
      ? { excludeFlashSaleItems: data.excludeFlashSaleItems }
      : {}),
  };
}

export function normalizeLoyaltyTier(raw: string | null | undefined): LoyaltyTierCode | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'BRONZE') return 'MEMBER';
  if (
    upper === 'SLEEPING' ||
    upper === 'MEMBER' ||
    upper === 'SILVER' ||
    upper === 'GOLD' ||
    upper === 'PLATINUM' ||
    upper === 'DIAMOND'
  ) {
    return upper;
  }
  return null;
}

export function meetsMinLoyaltyTier(
  minRequired: string | null | undefined,
  userTier: string | null | undefined,
): boolean {
  const required = normalizeLoyaltyTier(minRequired);
  if (!required) return true;
  const actual = normalizeLoyaltyTier(userTier);
  if (!actual) return false;
  return LOYALTY_TIER_RANK[actual] >= LOYALTY_TIER_RANK[required];
}

export interface BxgyLineInput {
  index: number;
  qty: number;
  netUnitPriceVnd: number;
}

/**
 * Computes Buy X Get Y cheapest eligible unit(s) discount.
 * Expands eligible lines into individual units, sorts ascending by net unit price,
 * and discounts the `Math.floor(totalQty / (buyQty + getQty)) * getQty` cheapest units.
 */
export function computeBxgyDiscount(params: {
  buyQty: number;
  getQty: number;
  discountPct: number;
  eligibleLines: readonly BxgyLineInput[];
  maxDiscountVnd: number;
}): {
  eligible: boolean;
  totalDiscountVnd: number;
  perLineDiscountMap: Map<number, number>;
  freeUnitsApplied: number;
} {
  const bundleSize = params.buyQty + params.getQty;
  const units: Array<{ index: number; unitPrice: number }> = [];
  for (const line of params.eligibleLines) {
    for (let q = 0; q < line.qty; q += 1) {
      units.push({ index: line.index, unitPrice: Math.max(0, Math.round(line.netUnitPriceVnd)) });
    }
  }

  const bundles = Math.floor(units.length / bundleSize);
  const freeUnitsCount = bundles * params.getQty;
  if (freeUnitsCount <= 0) {
    return {
      eligible: false,
      totalDiscountVnd: 0,
      perLineDiscountMap: new Map(),
      freeUnitsApplied: 0,
    };
  }

  // Sort ascending so cheapest eligible units receive the BXGY discount
  units.sort((a, b) => a.unitPrice - b.unitPrice);

  const perLine = new Map<number, number>();
  let rawDiscount = 0;
  for (let i = 0; i < freeUnitsCount; i += 1) {
    const u = units[i]!;
    const unitDiscount = Math.round((u.unitPrice * params.discountPct) / 100);
    rawDiscount += unitDiscount;
    perLine.set(u.index, (perLine.get(u.index) ?? 0) + unitDiscount);
  }

  let totalDiscountVnd = rawDiscount;
  if (params.maxDiscountVnd > 0 && rawDiscount > params.maxDiscountVnd) {
    // Scale down per-line map proportionally to hit exact maxDiscountVnd
    totalDiscountVnd = params.maxDiscountVnd;
    const entries = Array.from(perLine.entries());
    const scaled = new Map<number, number>();
    let running = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const [idx, val] = entries[i]!;
      const isLast = i === entries.length - 1;
      const alloc = isLast
        ? Math.max(0, totalDiscountVnd - running)
        : Math.floor((totalDiscountVnd * val) / rawDiscount);
      scaled.set(idx, alloc);
      running += alloc;
    }
    return {
      eligible: true,
      totalDiscountVnd,
      perLineDiscountMap: scaled,
      freeUnitsApplied: freeUnitsCount,
    };
  }

  return {
    eligible: true,
    totalDiscountVnd,
    perLineDiscountMap: perLine,
    freeUnitsApplied: freeUnitsCount,
  };
}

/**
 * Picks the highest qualifying spend tier (e.g. 2M -> -200k, 4M -> -500k).
 */
export function computeSpendTierDiscount(params: {
  tiers: ReadonlyArray<z.infer<typeof SpendTierRuleSchema>>;
  eligibleBaseVnd: number;
  promoMaxDiscountVnd: number;
}): {
  matched: boolean;
  discountVnd: number;
  matchedTierThresholdVnd: number | null;
  lowestTierThresholdVnd: number | null;
} {
  if (params.tiers.length === 0) {
    return {
      matched: false,
      discountVnd: 0,
      matchedTierThresholdVnd: null,
      lowestTierThresholdVnd: null,
    };
  }

  const sorted = [...params.tiers].sort((a, b) => a.minSubtotalVnd - b.minSubtotalVnd);
  const lowestTierThresholdVnd = sorted[0]!.minSubtotalVnd;

  let bestTier: z.infer<typeof SpendTierRuleSchema> | null = null;
  for (const tier of sorted) {
    if (params.eligibleBaseVnd >= tier.minSubtotalVnd) {
      bestTier = tier;
    }
  }

  if (!bestTier) {
    return {
      matched: false,
      discountVnd: 0,
      matchedTierThresholdVnd: null,
      lowestTierThresholdVnd,
    };
  }

  let computed = 0;
  if (bestTier.discountVnd !== undefined && bestTier.discountVnd > 0) {
    computed = bestTier.discountVnd;
  } else if (bestTier.discountPct !== undefined && bestTier.discountPct > 0) {
    computed = Math.round((params.eligibleBaseVnd * bestTier.discountPct) / 100);
  }

  const tierCap = bestTier.maxDiscountVnd ?? 0;
  if (tierCap > 0) {
    computed = Math.min(computed, tierCap);
  }
  if (params.promoMaxDiscountVnd > 0) {
    computed = Math.min(computed, params.promoMaxDiscountVnd);
  }

  return {
    matched: true,
    discountVnd: Math.min(params.eligibleBaseVnd, Math.max(0, computed)),
    matchedTierThresholdVnd: bestTier.minSubtotalVnd,
    lowestTierThresholdVnd,
  };
}
