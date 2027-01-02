/**
 * Exact 0₫-Variance Vietnamese VAT & Proportional Discount Allocation Engine
 * Compliant with Decree 123/2020/NĐ-CP & Circular 78/2021/TT-BTC.
 *
 * Guarantees:
 *   1. For every line i: lineSubtotalBeforeVatVnd + vatAmountVnd === lineTotalVnd
 *   2. SUM(lines.lineSubtotalBeforeVatVnd) + shippingFeeBeforeVatVnd === subtotalBeforeVatVnd
 *   3. SUM(lines.vatAmountVnd) + shippingVatAmountVnd === vatAmountVnd
 *   4. subtotalBeforeVatVnd + vatAmountVnd === grandTotalVnd === exact Order Paid Amount (0₫ variance!)
 */

export interface VatLineInput {
  skuId?: string | null;
  skuCode?: string | null;
  itemName: string;
  unitName?: string;
  qty: number;
  /** Gross VAT-inclusive retail unit price in integer VND */
  unitPriceGrossVnd: number;
  /** Optional explicit gross discount already allocated to this line */
  lineDiscountGrossVnd?: number;
}

export interface VatCalculationInput {
  items: VatLineInput[];
  /** Total gross order discount (combo + voucher + loyalty) to allocate proportionally */
  totalDiscountGrossVnd?: number;
  /** Optional breakdown of gross combo discount (VND) for 3-tier einvoice_items reporting */
  comboDiscountGrossVnd?: number;
  /** Optional breakdown of gross voucher discount (VND) for 3-tier einvoice_items reporting */
  voucherDiscountGrossVnd?: number;
  /** Optional breakdown of gross loyalty points discount (VND, Stage 8 ready) */
  loyaltyDiscountGrossVnd?: number;
  /** Gross VAT-inclusive shipping fee charged to the buyer */
  shippingFeeGrossVnd?: number;
  /** Authoritative order paid amount in integer VND; ensures 0₫ variance */
  targetGrandTotalVnd?: number;
  /** Configurable VAT rate percentage (default 8, supports 0, 5, 8, 10) */
  vatRatePct: number;
}

export interface ComputedVatLine {
  lineNo: number;
  skuId: string | null;
  skuCode: string | null;
  itemName: string;
  unitName: string;
  uom: string;
  qty: number;
  unitPriceBeforeVatVnd: number;
  discountAllocatedVnd: number;
  voucherDiscountAllocatedVnd: number;
  comboDiscountAllocatedVnd: number;
  loyaltyDiscountAllocatedVnd: number;
  lineSubtotalBeforeVatVnd: number;
  netAmountBeforeVatVnd: number;
  vatRatePct: number;
  vatAmountVnd: number;
  lineTotalVnd: number;
}

export interface ComputedVatSummary {
  items: ComputedVatLine[];
  vatRatePct: number;
  subtotalBeforeVatVnd: number;
  discountTotalVnd: number;
  shippingFeeBeforeVatVnd: number;
  shippingVatAmountVnd: number;
  shippingFeeGrossVnd: number;
  vatAmountVnd: number;
  grandTotalVnd: number;
}

/**
 * Allocates an integer total `totalToAllocate` proportionally across non-negative `weights`
 * using the Largest Remainder Method so SUM(allocated) === totalToAllocate with 0₫ residual.
 */
export function allocateIntegerProportionally(
  totalToAllocate: number,
  weights: readonly number[],
): number[] {
  const count = weights.length;
  if (count === 0) {
    return [];
  }
  const safeTotal = Math.max(0, Math.round(totalToAllocate));
  if (safeTotal === 0) {
    return new Array<number>(count).fill(0);
  }

  const safeWeights = weights.map((w) => Math.max(0, Math.round(w)));
  const sumWeights = safeWeights.reduce((acc, w) => acc + w, 0);
  if (sumWeights <= 0) {
    const out = new Array<number>(count).fill(0);
    out[count - 1] = safeTotal;
    return out;
  }

  const raw = safeWeights.map((w, idx) => {
    const exact = (safeTotal * w) / sumWeights;
    const floored = Math.min(w, Math.floor(exact));
    return { idx, weight: w, floored, frac: exact - Math.floor(exact) };
  });

  let allocatedSum = raw.reduce((acc, r) => acc + r.floored, 0);
  let remainder = safeTotal - allocatedSum;

  // Distribute remaining 1 VND units by largest fractional remainder (tie-break: higher weight, then last line)
  const order = [...raw].sort((a, b) => {
    if (b.frac !== a.frac) return b.frac - a.frac;
    if (b.weight !== a.weight) return b.weight - a.weight;
    return b.idx - a.idx;
  });

  for (let pass = 0; remainder > 0 && pass < 4; pass += 1) {
    let progressed = false;
    for (const entry of order) {
      if (remainder <= 0) break;
      if (entry.floored < entry.weight) {
        entry.floored += 1;
        remainder -= 1;
        allocatedSum += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  const result = new Array<number>(count).fill(0);
  for (const entry of raw) {
    result[entry.idx] = entry.floored;
  }
  return result;
}

export function calculateZeroVarianceVat(input: VatCalculationInput): ComputedVatSummary {
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('At least one line item is required for VAT calculation.');
  }

  const vatRatePct = [0, 5, 8, 10].includes(Number(input.vatRatePct))
    ? Number(input.vatRatePct)
    : 8;
  const rate = vatRatePct / 100;

  const normalizedItems = input.items.map((item) => {
    const qty = Math.max(1, Math.round(Number(item.qty) || 1));
    const unitPriceGross = Math.max(0, Math.round(Number(item.unitPriceGrossVnd) || 0));
    const lineGrossBeforeDiscount = qty * unitPriceGross;
    const explicitLineDiscount =
      item.lineDiscountGrossVnd !== undefined
        ? Math.max(0, Math.min(lineGrossBeforeDiscount, Math.round(item.lineDiscountGrossVnd)))
        : null;
    return {
      skuId: item.skuId?.trim() || null,
      skuCode: item.skuCode?.trim() || null,
      itemName: item.itemName.trim() || 'Sản phẩm thời trang TryVibe Fashion Store',
      unitName: item.unitName?.trim() || 'Chiếc',
      qty,
      unitPriceGross,
      lineGrossBeforeDiscount,
      explicitLineDiscount,
    };
  });

  const sumGrossItems = normalizedItems.reduce((acc, it) => acc + it.lineGrossBeforeDiscount, 0);
  let shippingFeeGrossVnd = Math.max(0, Math.round(Number(input.shippingFeeGrossVnd ?? 0) || 0));

  const explicitDiscountsTotal = normalizedItems.reduce(
    (acc, it) => acc + (it.explicitLineDiscount ?? 0),
    0,
  );
  const allLinesHaveExplicitDiscount = normalizedItems.every(
    (it) => it.explicitLineDiscount !== null,
  );

  let effectiveDiscountGross = Math.max(
    0,
    Math.round(
      input.totalDiscountGrossVnd !== undefined
        ? Number(input.totalDiscountGrossVnd)
        : explicitDiscountsTotal,
    ),
  );

  // Reconcile against authoritative Order Paid Amount if provided
  if (input.targetGrandTotalVnd !== undefined && Number.isFinite(input.targetGrandTotalVnd)) {
    const targetGrand = Math.max(0, Math.round(input.targetGrandTotalVnd));
    const impliedDiscount = sumGrossItems + shippingFeeGrossVnd - targetGrand;
    if (impliedDiscount >= 0) {
      if (impliedDiscount <= sumGrossItems) {
        effectiveDiscountGross = impliedDiscount;
      } else {
        effectiveDiscountGross = sumGrossItems;
        shippingFeeGrossVnd = Math.max(0, targetGrand);
      }
    } else if (sumGrossItems > 0) {
      // Rare case: target exceeds sumGross + shipping (e.g. surcharge) -> add residual to last line gross
      const extra = targetGrand - (sumGrossItems + shippingFeeGrossVnd);
      normalizedItems[normalizedItems.length - 1]!.lineGrossBeforeDiscount += extra;
      effectiveDiscountGross = 0;
    }
  }

  let lineGrossDiscounts: number[];
  if (allLinesHaveExplicitDiscount && explicitDiscountsTotal === effectiveDiscountGross) {
    lineGrossDiscounts = normalizedItems.map((it) => it.explicitLineDiscount ?? 0);
  } else if (allLinesHaveExplicitDiscount && effectiveDiscountGross > explicitDiscountsTotal) {
    // Preserve explicit item-level combo/voucher discounts, and allocate order-level discount
    // (e.g. loyaltyDiscountVnd) proportionally across remaining net line amounts (0₫ residual).
    const extraOrderDiscount = effectiveDiscountGross - explicitDiscountsTotal;
    const remainingWeights = normalizedItems.map((it) =>
      Math.max(0, it.lineGrossBeforeDiscount - (it.explicitLineDiscount ?? 0)),
    );
    const extraAllocated = allocateIntegerProportionally(
      Math.min(
        extraOrderDiscount,
        remainingWeights.reduce((acc, w) => acc + w, 0),
      ),
      remainingWeights,
    );
    lineGrossDiscounts = normalizedItems.map(
      (it, idx) => (it.explicitLineDiscount ?? 0) + (extraAllocated[idx] ?? 0),
    );
  } else {
    lineGrossDiscounts = allocateIntegerProportionally(
      Math.min(effectiveDiscountGross, normalizedItems.reduce((s, it) => s + it.lineGrossBeforeDiscount, 0)),
      normalizedItems.map((it) => it.lineGrossBeforeDiscount),
    );
  }

  const lineNetGrossTotals = normalizedItems.map((it, idx) =>
    Math.max(0, it.lineGrossBeforeDiscount - (lineGrossDiscounts[idx] ?? 0)),
  );

  const itemsGrossTotal = lineNetGrossTotals.reduce((acc, v) => acc + v, 0);
  const grandTotalVnd = itemsGrossTotal + shippingFeeGrossVnd;

  // Target invoice-level totals with guaranteed 0₫ sum invariant
  const targetSubtotalBeforeVat = Math.round(grandTotalVnd / (1 + rate));
  const targetVatAmount = grandTotalVnd - targetSubtotalBeforeVat;

  // Split every line + shipping component into (beforeVat, vat) with component.beforeVat + component.vat === component.gross
  const lineSplits = lineNetGrossTotals.map((gross) => {
    const beforeVat = Math.round(gross / (1 + rate));
    const vat = gross - beforeVat;
    return { gross, beforeVat, vat };
  });

  let shippingBeforeVat =
    shippingFeeGrossVnd > 0 ? Math.round(shippingFeeGrossVnd / (1 + rate)) : 0;
  let shippingVat = shippingFeeGrossVnd - shippingBeforeVat;

  // Residual adjustment (typically -1..+1 VND) so SUM(lines.beforeVat) + shippingBeforeVat === targetSubtotalBeforeVat
  const currentSubtotalSum =
    lineSplits.reduce((acc, s) => acc + s.beforeVat, 0) + shippingBeforeVat;
  const residual = targetSubtotalBeforeVat - currentSubtotalSum;

  if (residual !== 0) {
    // Pick the largest-gross line (or last positive line) to absorb rounding residual while keeping beforeVat + vat === gross
    let targetIdx = -1;
    let bestGross = -1;
    for (let i = 0; i < lineSplits.length; i += 1) {
      const g = lineSplits[i]!.gross;
      if (g > bestGross || (g === bestGross && i > targetIdx)) {
        bestGross = g;
        targetIdx = i;
      }
    }
    if (targetIdx >= 0 && bestGross > 0) {
      lineSplits[targetIdx]!.beforeVat += residual;
      lineSplits[targetIdx]!.vat -= residual;
    } else if (shippingFeeGrossVnd > 0) {
      shippingBeforeVat += residual;
      shippingVat -= residual;
    }
  }

  const rawComboTier = Math.max(0, Math.round(Number(input.comboDiscountGrossVnd ?? 0) || 0));
  const rawVoucherTier = Math.max(0, Math.round(Number(input.voucherDiscountGrossVnd ?? 0) || 0));
  const rawLoyaltyTier = Math.max(0, Math.round(Number(input.loyaltyDiscountGrossVnd ?? 0) || 0));
  const rawTierSum = rawComboTier + rawVoucherTier + rawLoyaltyTier;
  const uncategorizedExtra = Math.max(0, effectiveDiscountGross - rawTierSum);
  const tierWeights: [number, number, number] =
    rawTierSum > 0
      ? [rawVoucherTier + uncategorizedExtra, rawComboTier, rawLoyaltyTier]
      : [1, 0, 0];
  const tierWeightSum = tierWeights[0] + tierWeights[1] + tierWeights[2];

  const splitLineDiscountByTier = (
    lineDiscountBeforeVat: number,
  ): { voucher: number; combo: number; loyalty: number } => {
    const safeTotal = Math.max(0, Math.round(lineDiscountBeforeVat));
    if (safeTotal === 0 || tierWeightSum <= 0) {
      return { voucher: 0, combo: 0, loyalty: 0 };
    }
    const entries = tierWeights.map((w, idx) => {
      const exact = (safeTotal * w) / tierWeightSum;
      const floored = Math.floor(exact);
      return { idx, weight: w, floored, frac: exact - floored };
    });
    let rem = safeTotal - entries.reduce((acc, e) => acc + e.floored, 0);
    const ordered = [...entries]
      .filter((e) => e.weight > 0)
      .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : b.weight - a.weight));
    for (const entry of ordered) {
      if (rem <= 0) break;
      entry.floored += 1;
      rem -= 1;
    }
    return {
      voucher: entries[0]!.floored,
      combo: entries[1]!.floored,
      loyalty: entries[2]!.floored,
    };
  };

  const computedLines: ComputedVatLine[] = normalizedItems.map((item, idx) => {
    const split = lineSplits[idx]!;
    const discountGross = lineGrossDiscounts[idx] ?? 0;
    const discountBeforeVat =
      discountGross > 0 ? Math.round(discountGross / (1 + rate)) : 0;
    const tierSplit = splitLineDiscountByTier(discountBeforeVat);
    const grossLineBeforeVat = Math.round(item.lineGrossBeforeDiscount / (1 + rate));
    const unitPriceBeforeVatVnd =
      item.qty > 0 ? Math.round(grossLineBeforeVat / item.qty) : grossLineBeforeVat;

    return {
      lineNo: idx + 1,
      skuId: item.skuId,
      skuCode: item.skuCode,
      itemName: item.itemName,
      unitName: item.unitName,
      uom: item.unitName,
      qty: item.qty,
      unitPriceBeforeVatVnd,
      discountAllocatedVnd: discountBeforeVat,
      voucherDiscountAllocatedVnd: tierSplit.voucher,
      comboDiscountAllocatedVnd: tierSplit.combo,
      loyaltyDiscountAllocatedVnd: tierSplit.loyalty,
      lineSubtotalBeforeVatVnd: split.beforeVat,
      netAmountBeforeVatVnd: split.beforeVat,
      vatRatePct,
      vatAmountVnd: split.vat,
      lineTotalVnd: split.gross,
    };
  });

  const subtotalBeforeVatVnd =
    computedLines.reduce((acc, l) => acc + l.lineSubtotalBeforeVatVnd, 0) +
    shippingBeforeVat;
  const vatAmountVnd =
    computedLines.reduce((acc, l) => acc + l.vatAmountVnd, 0) + shippingVat;
  const discountTotalVnd = computedLines.reduce(
    (acc, l) => acc + l.discountAllocatedVnd,
    0,
  );

  // Final defensive invariant assertion
  if (
    subtotalBeforeVatVnd !== targetSubtotalBeforeVat ||
    vatAmountVnd !== targetVatAmount ||
    subtotalBeforeVatVnd + vatAmountVnd !== grandTotalVnd
  ) {
    throw new Error(
      `VAT 0₫-variance invariant violation: subtotal(${subtotalBeforeVatVnd}) + vat(${vatAmountVnd}) !== grandTotal(${grandTotalVnd})`,
    );
  }

  return {
    items: computedLines,
    vatRatePct,
    subtotalBeforeVatVnd,
    discountTotalVnd,
    shippingFeeBeforeVatVnd: shippingBeforeVat,
    shippingVatAmountVnd: shippingVat,
    shippingFeeGrossVnd,
    vatAmountVnd,
    grandTotalVnd,
  };
}

/**
 * Negates a positive VAT calculation summary cleanly for Circular 78 `ADJUSTMENT_DECREASE` E-Invoices,
 * preserving exact 0₫ variance across every line and header total.
 */
export function negateVatSummaryForDecreaseAdjustment(
  positive: ComputedVatSummary,
): ComputedVatSummary {
  return {
    items: positive.items.map((line) => ({
      ...line,
      qty: -Math.abs(line.qty),
      unitPriceBeforeVatVnd: Math.abs(line.unitPriceBeforeVatVnd),
      discountAllocatedVnd: -Math.abs(line.discountAllocatedVnd),
      voucherDiscountAllocatedVnd: -Math.abs(line.voucherDiscountAllocatedVnd),
      comboDiscountAllocatedVnd: -Math.abs(line.comboDiscountAllocatedVnd),
      loyaltyDiscountAllocatedVnd: -Math.abs(line.loyaltyDiscountAllocatedVnd),
      lineSubtotalBeforeVatVnd: -Math.abs(line.lineSubtotalBeforeVatVnd),
      netAmountBeforeVatVnd: -Math.abs(line.netAmountBeforeVatVnd),
      vatAmountVnd: -Math.abs(line.vatAmountVnd),
      lineTotalVnd: -Math.abs(line.lineTotalVnd),
    })),
    vatRatePct: positive.vatRatePct,
    subtotalBeforeVatVnd: -Math.abs(positive.subtotalBeforeVatVnd),
    discountTotalVnd: -Math.abs(positive.discountTotalVnd),
    shippingFeeBeforeVatVnd: -Math.abs(positive.shippingFeeBeforeVatVnd),
    shippingVatAmountVnd: -Math.abs(positive.shippingVatAmountVnd),
    shippingFeeGrossVnd: -Math.abs(positive.shippingFeeGrossVnd),
    vatAmountVnd: -Math.abs(positive.vatAmountVnd),
    grandTotalVnd: -Math.abs(positive.grandTotalVnd),
  };
}
