import { HttpStatus } from '@nestjs/common';
import {
  ErrorCode,
  ExchangePolicy,
  OrderChannel,
  resolveYaMeItemPolicy,
  RmaType,
  WarrantyPolicy,
  YAME_FREESHIP_THRESHOLD_VND,
  YAME_MIN_ONLINE_ORDER_VND,
  type ExchangePolicy as ExchangePolicyValue,
  type WarrantyPolicy as WarrantyPolicyValue,
} from '@atelier/contracts';
import { ApiDomainException } from '../common/api-exception';

export const computeItemMarkdownPct = (basePriceVnd: number, effectivePriceVnd: number): number =>
  basePriceVnd > effectivePriceVnd && basePriceVnd > 0
    ? Math.round(((basePriceVnd - effectivePriceVnd) / basePriceVnd) * 10000) / 100
    : 0;

export const isYaMeDeepMarkdown = (
  basePriceVnd: number,
  effectivePriceVnd: number,
  isFlashSale = false,
): boolean => isFlashSale || computeItemMarkdownPct(basePriceVnd, effectivePriceVnd) >= 19.5;

export function assertYaMeOnlineMinOrder(
  channel: string,
  postPromoMerchVnd: number,
  isReplacement = false,
): void {
  if (channel === OrderChannel.STOREFRONT && !isReplacement && postPromoMerchVnd < YAME_MIN_ONLINE_ORDER_VND) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Đơn hàng Online tối thiểu từ ${YAME_MIN_ONLINE_ORDER_VND.toLocaleString('vi-VN')}₫ (để hưởng 100% Freeship toàn quốc).`,
      { code: 'MIN_ORDER_NOT_MET', minOrderVnd: YAME_MIN_ONLINE_ORDER_VND, currentVnd: postPromoMerchVnd },
    );
  }
}

export const computeYaMeShippingFee = (
  shippingMethod: string,
  postPromoMerchVnd: number,
  baseFeeVnd: number,
): number =>
  shippingMethod === 'PICKUP' || postPromoMerchVnd >= YAME_FREESHIP_THRESHOLD_VND
    ? 0
    : Math.max(0, baseFeeVnd);

export function freezeYaMeOrderItemPolicy(
  slugOrName: string,
  basePriceVnd: number,
  effectivePriceVnd: number,
  isFlashSale = false,
  catalogIsReturnable = true,
): {
  warrantyDays: number;
  warrantyPolicy: WarrantyPolicyValue;
  exchangePolicy: ExchangePolicyValue;
  appliedMarkdownPct: number;
  isReturnable: boolean;
} {
  const rawPct = computeItemMarkdownPct(basePriceVnd, effectivePriceVnd);
  const appliedMarkdownPct = isFlashSale ? Math.max(20, rawPct) : rawPct;
  const p = resolveYaMeItemPolicy(slugOrName, appliedMarkdownPct >= 19.5 ? 20 : appliedMarkdownPct);
  return {
    ...p,
    appliedMarkdownPct,
    isReturnable: catalogIsReturnable && p.exchangePolicy !== ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
  };
}

export function computeYaMeVipOrderDiscount(
  lines: ReadonlyArray<{ basePriceVnd: number; effectivePriceVnd: number; qty: number; isFlashSale?: boolean }>,
  vipDiscountPct: number,
  comboDiscountPct = 0,
): number {
  const pct = Math.max(0, Math.min(15, Math.trunc(vipDiscountPct)));
  if (pct < 5) return 0;
  const eligibleGross = lines.reduce(
    (s, l) => s + (isYaMeDeepMarkdown(l.basePriceVnd, l.effectivePriceVnd, l.isFlashSale) ? 0 : l.effectivePriceVnd * l.qty),
    0,
  );
  return Math.round((Math.round((eligibleGross * (100 - comboDiscountPct)) / 100) * pct) / 100);
}

export function assertYaMeRmaItemEligibility(params: {
  rmaType: string;
  item: {
    product_id: string;
    product_name: string;
    color_name: string;
    is_returnable: boolean;
    exchange_policy?: string | null;
    applied_markdown_pct?: number | string | null;
  };
  replacementSnap?: { productId: string; colorName: string } | null;
  requireReplacement: boolean;
}): void {
  const markdownPct = Number(params.item.applied_markdown_pct ?? 0);
  const resolvedPolicy =
    params.item.exchange_policy ||
    resolveYaMeItemPolicy(params.item.product_name, markdownPct >= 19.5 ? 20 : markdownPct).exchangePolicy;
  if (!params.item.is_returnable || resolvedPolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.RMA_NOT_RETURNABLE,
      'Sản phẩm thuộc nhóm vệ sinh cá nhân (nước hoa, đồ lót Boxer, tất/vớ) không hỗ trợ đổi trả.',
      { exchangePolicy: ExchangePolicy.NON_EXCHANGEABLE_HYGIENE },
    );
  }
  if (
    resolvedPolicy === ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY &&
    params.rmaType !== RmaType.SIZE_EXCHANGE &&
    params.rmaType !== RmaType.WARRANTY_REPAIR
  ) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.RMA_NOT_RETURNABLE,
      'Sản phẩm khuyến mãi giảm từ 20% chỉ hỗ trợ đổi size trên cùng mã sản phẩm và màu sắc.',
      { exchangePolicy: resolvedPolicy, rmaType: params.rmaType },
    );
  }
  if (params.requireReplacement) {
    const snap = params.replacementSnap;
    const sameProduct = Boolean(snap && snap.productId === params.item.product_id);
    const needSameColor =
      params.rmaType === RmaType.SIZE_EXCHANGE || resolvedPolicy === ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY;
    const sameColor = !needSameColor || snap?.colorName.trim().toLowerCase() === params.item.color_name.trim().toLowerCase();
    if (!sameProduct || !sameColor) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'SKU đổi size/màu phải thuộc cùng sản phẩm gốc (và cùng màu sắc khi đổi size hoặc hàng khuyến mãi).',
        { expectedProductId: params.item.product_id, actualProductId: snap?.productId ?? null },
      );
    }
  }
}

export { WarrantyPolicy, ExchangePolicy };
