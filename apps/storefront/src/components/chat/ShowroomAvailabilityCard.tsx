'use client';

import { useMemo, useState, type FormEvent } from 'react';
import {
  DEFAULT_SHOWROOM_OPENING_HOURS_VI,
  DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI,
  type InStoreReservationResponse,
  type ShowroomAvailabilityResult,
  type ShowroomAvailableSkuOption,
  type ShowroomStockBranch,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { getStoredSession } from '@/lib/api-client';
import {
  OrderConfirmationRichCard,
  buildOrderConfirmationCardFromReservation,
  type OrderConfirmationCardData,
} from './OrderConfirmationRichCard';
import {
  buildInStoreReservationRequestPayload,
  mapInStoreReservationErrorVi,
  sanitizeCustomerFacingCopy,
  sanitizeSafeExternalHttpUrl,
  submitInStoreReservation,
  type SubmitInStoreReservationInput,
  type SubmitInStoreReservationResult,
} from './storefront-chat-api';

export {
  buildInStoreReservationRequestPayload,
  mapInStoreReservationErrorVi,
  submitInStoreReservation,
  type SubmitInStoreReservationInput,
  type SubmitInStoreReservationResult,
};

// ============================================================================
// Pure View-Model & Validation Helpers (100% deterministic)
// ============================================================================

export const SHOWROOM_HOLD_CTA_VI = 'Giữ mẫu này 0₫ tại Showroom' as const;
export const SHOWROOM_PAGE_SIZE_OPTIONS = [5, 10, 20, 50] as const;

export interface DisplayShowroomBranch extends ShowroomStockBranch {
  matchMode: 'REQUESTED_AREA' | 'GEO_FALLBACK';
}

/**
 * Merges requested-area matches and nearest Geo-Fallback branches into a single
 * deduplicated ordered list ready for pagination.
 */
export function buildDisplayShowroomBranches(
  result: ShowroomAvailabilityResult,
): DisplayShowroomBranch[] {
  const out: DisplayShowroomBranch[] = [];
  const seen = new Set<string>();

  const pushBranch = (
    branch: ShowroomStockBranch | null | undefined,
    matchMode: 'REQUESTED_AREA' | 'GEO_FALLBACK',
  ) => {
    if (!branch || !branch.warehouseId || seen.has(branch.warehouseId)) return;
    seen.add(branch.warehouseId);
    out.push({
      ...branch,
      matchMode,
    });
  };

  if (result.requestedAreaMatch) {
    pushBranch(result.requestedAreaMatch, 'REQUESTED_AREA');
  }
  for (const branch of result.requestedAreaBranches ?? []) {
    pushBranch(branch, 'REQUESTED_AREA');
  }
  for (const branch of result.nearestFallbacks ?? []) {
    pushBranch(
      branch,
      branch.isRequestedArea ? 'REQUESTED_AREA' : 'GEO_FALLBACK',
    );
  }

  return out;
}

/**
 * Formats Haversine distance in kilometers using Vietnamese decimal punctuation.
 */
export function formatDistanceKmVi(
  distanceKm: number | null | undefined,
): string | null {
  if (
    typeof distanceKm !== 'number' ||
    !Number.isFinite(distanceKm) ||
    distanceKm < 0
  ) {
    return null;
  }
  if (distanceKm < 0.1) {
    return '< 0,1 km';
  }
  return `${distanceKm.toLocaleString('vi-VN', {
    minimumFractionDigits: distanceKm < 10 ? 1 : 0,
    maximumFractionDigits: 1,
  })} km`;
}

/**
 * Formats a concise SKU size/color pill label.
 */
export function formatShowroomSkuPillLabel(
  sku: ShowroomAvailableSkuOption,
): string {
  const parts: string[] = [];
  if (sku.colorName?.trim()) {
    parts.push(sku.colorName.trim());
  }
  if (sku.sizeCode?.trim()) {
    parts.push(`Size ${sku.sizeCode.trim()}`);
  }
  if (parts.length === 0) {
    parts.push(sku.skuCode?.trim() || 'Mẫu tiêu chuẩn');
  }
  return parts.join(' · ');
}

/**
 * Picks the best default SKU to pre-select for a branch hold form:
 * prefers an SKU eligible for 0-VND hold (`availableQty >= 2`), then any in-stock SKU,
 * then the availability query's root `skuId`.
 */
export function resolveDefaultReservableSkuId(
  branch: ShowroomStockBranch,
  fallbackSkuId?: string | null,
): string {
  const skus = branch.availableSkus ?? [];
  const eligible = skus.find(
    (item) =>
      item.skuId &&
      (item.eligibleForZeroVndHold === true || item.availableQty >= 2),
  );
  if (eligible) return eligible.skuId;
  const anyInStock = skus.find((item) => item.skuId && item.availableQty > 0);
  if (anyInStock) return anyInStock.skuId;
  if (skus[0]?.skuId) return skus[0].skuId;
  return fallbackSkuId?.trim() || '';
}

/**
 * Validates Vietnamese/international customer phone number before calling BFF.
 */
export function validateVietnameseReservationPhone(rawPhone: string): {
  valid: boolean;
  cleaned: string;
  errorVi: string | null;
} {
  const cleaned = rawPhone.replace(/[\s.-]+/g, '').trim();
  if (!cleaned) {
    return {
      valid: false,
      cleaned: '',
      errorVi: 'Vui lòng nhập số điện thoại để chi nhánh giữ mẫu giúp quý khách.',
    };
  }
  if (!/^\+?\d{8,15}$/.test(cleaned)) {
    return {
      valid: false,
      cleaned,
      errorVi:
        'Số điện thoại chưa đúng định dạng (8–15 chữ số, VD: 0901234567).',
    };
  }
  return {
    valid: true,
    cleaned,
    errorVi: null,
  };
}

// ============================================================================
// Crisp Quiet-Luxury Hairline SVG Icons
// ============================================================================

function IconStore({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 9l1.5-5h15L21 9" />
      <path d="M4 9v11h16V9" />
      <path d="M9 20v-6h6v6" />
    </svg>
  );
}

function IconMapPin({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1116 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function IconClock({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function IconExternalLink({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M15 3h6v6" />
      <path d="M10 14L21 3" />
      <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" />
    </svg>
  );
}

function IconBookmark({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M6 3h12a1 1 0 011 1v17l-7-4-7 4V4a1 1 0 011-1z" />
    </svg>
  );
}

// ============================================================================
// Component
// ============================================================================

export interface ShowroomAvailabilityCardProps {
  result: ShowroomAvailabilityResult;
  sessionId?: string | null;
  disabled?: boolean;
  onCloseDrawer?: () => void;
  onReservationSuccess?: (
    card: OrderConfirmationCardData,
    raw: InStoreReservationResponse,
  ) => void;
  submitHandler?: (
    payload: SubmitInStoreReservationInput,
  ) => Promise<SubmitInStoreReservationResult>;
  className?: string;
}

export function ShowroomAvailabilityCard({
  result,
  sessionId = null,
  disabled = false,
  onCloseDrawer,
  onReservationSuccess,
  submitHandler = submitInStoreReservation,
  className = '',
}: ShowroomAvailabilityCardProps) {
  const branches = useMemo(
    () => buildDisplayShowroomBranches(result),
    [result],
  );

  const pagination = usePagination(branches, {
    initialPageSize: 5,
    resetDeps: [
      result.productId,
      result.skuId,
      result.requestedDistrict,
      result.requestedProvince,
      branches.length,
    ],
  });

  const [activeFormWarehouseId, setActiveFormWarehouseId] = useState<
    string | null
  >(null);
  const [selectedSkuByWarehouse, setSelectedSkuByWarehouse] = useState<
    Record<string, string>
  >({});
  const [customerPhone, setCustomerPhone] = useState<string>('');
  const [customerName, setCustomerName] = useState<string>(
    () => getStoredSession()?.user?.fullName?.trim() ?? '',
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<{
    warehouseId: string;
    message: string;
    violationCode: string | null;
  } | null>(null);
  const [confirmedOrderCard, setConfirmedOrderCard] =
    useState<OrderConfirmationCardData | null>(null);

  const safeDisclaimer = sanitizeCustomerFacingCopy(
    result.disclaimerVi,
    DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI,
  );

  const requestedAreaLabel = [
    result.requestedDistrict?.trim(),
    result.requestedProvince?.trim(),
  ]
    .filter(Boolean)
    .join(', ');

  const openInlineHoldForm = (branch: DisplayShowroomBranch) => {
    if (disabled || submitting) return;
    setSubmitError(null);
    setActiveFormWarehouseId((prev) =>
      prev === branch.warehouseId ? null : branch.warehouseId,
    );
    setSelectedSkuByWarehouse((prev) => {
      if (prev[branch.warehouseId]) return prev;
      const defaultSkuId = resolveDefaultReservableSkuId(branch, result.skuId);
      return defaultSkuId ? { ...prev, [branch.warehouseId]: defaultSkuId } : prev;
    });
  };

  const handleSelectSkuPill = (
    branch: DisplayShowroomBranch,
    sku: ShowroomAvailableSkuOption,
  ) => {
    setSubmitError(null);
    setSelectedSkuByWarehouse((prev) => ({
      ...prev,
      [branch.warehouseId]: sku.skuId,
    }));
  };

  const handleSubmitReservation = async (
    event: FormEvent<HTMLFormElement>,
    branch: DisplayShowroomBranch,
  ) => {
    event.preventDefault();
    if (disabled || submitting) return;

    const phoneValidation = validateVietnameseReservationPhone(customerPhone);
    if (!phoneValidation.valid) {
      setSubmitError({
        warehouseId: branch.warehouseId,
        message:
          phoneValidation.errorVi ||
          'Vui lòng nhập số điện thoại hợp lệ để giữ mẫu.',
        violationCode: 'INVALID_PHONE',
      });
      return;
    }

    const chosenSkuId =
      selectedSkuByWarehouse[branch.warehouseId] ||
      resolveDefaultReservableSkuId(branch, result.skuId);

    if (!chosenSkuId) {
      setSubmitError({
        warehouseId: branch.warehouseId,
        message:
          'Vui lòng chọn một phiên bản màu/size còn hàng tại showroom trước khi giữ mẫu.',
        violationCode: 'MISSING_SKU',
      });
      return;
    }

    setSubmitting(true);
    setSubmitError(null);

    const res = await submitHandler({
      pickupWarehouseId: branch.warehouseId,
      pickupWarehouseCode: branch.warehouseCode,
      customerPhone: phoneValidation.cleaned,
      customerName: customerName.trim() || undefined,
      sourceSessionId: sessionId,
      holdHours: 24,
      items: [{ skuId: chosenSkuId, qty: 1 }],
    });

    setSubmitting(false);

    if (res.ok && res.data) {
      const richCard = buildOrderConfirmationCardFromReservation(res.data);
      setConfirmedOrderCard(richCard);
      setActiveFormWarehouseId(null);
      setSubmitError(null);
      onReservationSuccess?.(richCard, res.data);
      return;
    }

    setSubmitError({
      warehouseId: branch.warehouseId,
      message:
        res.friendlyErrorVi ||
        'Chưa thể tạo phiếu giữ mẫu 0₫ lúc này. Quý khách vui lòng thử lại sau giây lát ạ.',
      violationCode: res.violationCode,
    });
  };

  // Immediately render Minimalist Retail OrderConfirmationRichCard once 0-VND hold succeeds
  if (confirmedOrderCard) {
    return (
      <div
        data-testid="showroom-reservation-confirmed-wrapper"
        className={`w-full max-w-[368px] space-y-2 ${className}`}
      >
        <OrderConfirmationRichCard
          card={confirmedOrderCard}
          onCloseDrawer={onCloseDrawer}
        />
        <button
          type="button"
          onClick={() => setConfirmedOrderCard(null)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#666660] transition-colors hover:border-[#111111] hover:text-[#111111]"
        >
          ← Xem lại danh sách showroom
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label="Kiểm tra tồn kho Showroom gần nhất"
      data-testid="storefront-showroom-availability-card"
      className={`w-full max-w-[368px] shrink-0 overflow-hidden rounded-[18px] border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[#111111] shadow-[0_6px_20px_-10px_rgba(17,17,17,0.14)] ${className}`}
    >
      {/* Top Status Row: Requested District Match OR Geo-Fallback Badge */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        {result.requestedAreaHasStock ? (
          <span
            data-testid="showroom-match-badge"
            className="inline-flex items-center gap-1 rounded-full border border-[#15803D]/30 bg-emerald-50 px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-[#15803D]"
          >
            <IconStore className="h-3 w-3 shrink-0" />
            <span>
              {requestedAreaLabel
                ? `Có hàng tại ${requestedAreaLabel}`
                : 'Có hàng tại Showroom'}
            </span>
          </span>
        ) : branches.length > 0 ? (
          <span
            data-testid="showroom-geo-fallback-badge"
            className="inline-flex items-center gap-1 rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-[#111111]"
          >
            <IconMapPin className="h-3 w-3 shrink-0" />
            <span>Gợi ý chi nhánh gần nhất</span>
          </span>
        ) : (
          <span
            data-testid="showroom-empty-badge"
            className="inline-flex items-center gap-1 rounded-full border border-[#C81E1E]/30 bg-[#FEF2F2] px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-[#C81E1E]"
          >
            Tạm hết hàng tại Showroom
          </span>
        )}

        <span className="rounded-full bg-[#F6F6F5] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#666660] ring-1 ring-[#E5E5E3]">
          Tổng còn {result.totalAvailableAcrossShowrooms.toLocaleString('vi-VN')} sp
        </span>
      </div>

      {/* Product Context & Geo-Fallback Explanation */}
      <div className="mt-2">
        {result.productName ? (
          <p
            title={result.productName}
            className="max-w-[320px] truncate text-[12.5px] font-semibold text-[#111111]"
          >
            {result.productName}
          </p>
        ) : null}
        {!result.requestedAreaHasStock &&
        requestedAreaLabel &&
        branches.length > 0 ? (
          <p className="mt-0.5 text-[11px] leading-snug text-[#666660]">
            Khu vực <strong className="text-[#111111]">{requestedAreaLabel}</strong>{' '}
            hiện tạm hết mẫu này. Dưới đây là các showroom còn hàng gần bạn nhất:
          </p>
        ) : null}
      </div>

      {/* Paginated Showroom Branch List */}
      {branches.length === 0 ? (
        <div className="mt-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-3 text-[11.5px] leading-relaxed text-[#666660]">
          Hiện chưa có showroom nào còn sẵn tồn kho cho phiên bản này. Quý khách
          có thể đặt giao tận nơi từ kho trung tâm hoặc nhắn TryVibe AI gợi ý
          màu/size tương đương nhé.
        </div>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          {pagination.pageItems.map((branch) => {
            const formattedDistance = formatDistanceKmVi(branch.distanceKm);
            const fullAddress =
              branch.streetAddress?.trim() ||
              [branch.districtName?.trim(), branch.provinceCity?.trim()]
                .filter(Boolean)
                .join(', ');
            const safeMapsUrl = result.googleMapsLinksStripped
              ? null
              : sanitizeSafeExternalHttpUrl(branch.googleMapsUrl);
            const openingHours =
              branch.openingHoursVi?.trim() || DEFAULT_SHOWROOM_OPENING_HOURS_VI;
            const activeSkuId =
              selectedSkuByWarehouse[branch.warehouseId] ||
              resolveDefaultReservableSkuId(branch, result.skuId);
            const isFormOpen = activeFormWarehouseId === branch.warehouseId;
            const branchError =
              submitError?.warehouseId === branch.warehouseId
                ? submitError
                : null;
            const canReserveBranch = Boolean(
              branch.warehouseId &&
                (activeSkuId || result.skuId) &&
                branch.availableQty > 0,
            );

            return (
              <div
                key={branch.warehouseId}
                data-testid={`showroom-branch-card-${branch.warehouseCode}`}
                className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-2.5 shadow-[0_2px_8px_-6px_rgba(17,17,17,0.12)]"
              >
                {/* Branch Name + Distance / Stock Badges */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p
                        title={branch.warehouseName}
                        className="max-w-[205px] truncate text-[12px] font-semibold text-[#111111]"
                      >
                        {branch.warehouseName}
                      </p>
                      {branch.matchMode === 'REQUESTED_AREA' ? (
                        <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[9.5px] font-semibold whitespace-nowrap text-[#15803D]">
                          Đúng khu vực
                        </span>
                      ) : null}
                    </div>

                    {fullAddress ? (
                      <p
                        title={fullAddress}
                        className="mt-0.5 max-w-[260px] truncate text-[10.5px] text-[#666660]"
                      >
                        {fullAddress}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-1">
                    {formattedDistance ? (
                      <span
                        data-testid={`showroom-distance-${branch.warehouseCode}`}
                        className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#666660]"
                      >
                        Cách {formattedDistance}
                      </span>
                    ) : null}
                    <span className="rounded-full bg-[#F6F6F5] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#111111]">
                      Còn {branch.availableQty.toLocaleString('vi-VN')} sp
                    </span>
                  </div>
                </div>

                {/* Opening Hours + Google Maps Link */}
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[#666660]">
                  <span className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
                    <IconClock className="h-3 w-3 shrink-0 text-[#666660]" />
                    <span>{openingHours}</span>
                  </span>
                  {safeMapsUrl ? (
                    <a
                      href={safeMapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid={`showroom-maps-link-${branch.warehouseCode}`}
                      className="inline-flex items-center gap-1 font-semibold whitespace-nowrap text-[#111111] underline-offset-2 hover:text-[#666660] hover:underline"
                    >
                      <span>Google Maps</span>
                      <IconExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  ) : null}
                </div>

                {/* Available Size / Color Pills */}
                {branch.availableSkus.length > 0 ? (
                  <div className="mt-2 overflow-x-auto w-full">
                    <div className="flex flex-wrap gap-1.5">
                      {branch.availableSkus.map((sku) => {
                        const isSelected = activeSkuId === sku.skuId;
                        const pillLabel = formatShowroomSkuPillLabel(sku);
                        return (
                          <button
                            key={sku.skuId}
                            type="button"
                            disabled={disabled || submitting}
                            onClick={() => handleSelectSkuPill(branch, sku)}
                            title={`${pillLabel} — Còn ${sku.availableQty} sản phẩm`}
                            className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap tabular-nums transition-colors disabled:opacity-50 ${
                              isSelected
                                ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                                : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111] hover:border-[#111111] hover:bg-[#FFFFFF]'
                            }`}
                          >
                            <span className="max-w-[140px] truncate">
                              {pillLabel}
                            </span>
                            <span className="font-mono text-[9.5px] opacity-80">
                              ({sku.availableQty})
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* 1-Tap Hold CTA Trigger */}
                <div className="mt-2.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid={`showroom-hold-trigger-${branch.warehouseCode}`}
                    disabled={disabled || submitting || !canReserveBranch}
                    onClick={() => openInlineHoldForm(branch)}
                    className={`inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 py-2 text-[11px] font-semibold whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      isFormOpen
                        ? 'border border-[#111111] bg-[#F6F6F5] text-[#111111]'
                        : 'bg-[#111111] text-[#FFFFFF] hover:bg-[#27272A]'
                    }`}
                  >
                    <IconBookmark className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {isFormOpen ? 'Thu gọn biểu mẫu giữ mẫu' : SHOWROOM_HOLD_CTA_VI}
                    </span>
                  </button>
                </div>

                {/* Compact Inline 0-VND Reservation Confirmation Form */}
                {isFormOpen ? (
                  <form
                    data-testid={`showroom-hold-form-${branch.warehouseCode}`}
                    onSubmit={(e) => void handleSubmitReservation(e, branch)}
                    className="mt-2.5 space-y-2 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5"
                  >
                    <div className="flex items-center justify-between gap-1.5 text-[10.5px]">
                      <span className="font-semibold text-[#111111]">
                        Đặt giữ mẫu 0 VNĐ (24 giờ)
                      </span>
                      <span className="font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#15803D]">
                        Đặt trước: 0 VNĐ
                      </span>
                    </div>

                    {branch.availableSkus.length > 1 ? (
                      <label className="block">
                        <span className="text-[10px] font-medium text-[#666660]">
                          Phiên bản màu / size
                        </span>
                        <select
                          aria-label="Chọn phiên bản màu hoặc size giữ mẫu"
                          value={activeSkuId}
                          onChange={(e) =>
                            setSelectedSkuByWarehouse((prev) => ({
                              ...prev,
                              [branch.warehouseId]: e.target.value,
                            }))
                          }
                          className="mt-0.5 w-full rounded-lg border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] text-[#111111] focus:border-[#111111] focus:outline-none"
                        >
                          {branch.availableSkus.map((sku) => (
                            <option key={sku.skuId} value={sku.skuId}>
                              {formatShowroomSkuPillLabel(sku)} (Còn{' '}
                              {sku.availableQty} sp)
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}

                    <label className="block">
                      <span className="text-[10px] font-medium text-[#666660]">
                        Số điện thoại nhận giữ mẫu *
                      </span>
                      <input
                        type="tel"
                        required
                        inputMode="tel"
                        autoComplete="tel"
                        data-testid="showroom-hold-phone-input"
                        value={customerPhone}
                        onChange={(e) => setCustomerPhone(e.target.value)}
                        placeholder="VD: 0901234567"
                        className="mt-0.5 w-full rounded-lg border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[11.5px] tabular-nums text-[#111111] placeholder:font-sans placeholder:text-[#666660] focus:border-[#111111] focus:outline-none"
                      />
                    </label>

                    <label className="block">
                      <span className="text-[10px] font-medium text-[#666660]">
                        Tên quý khách (không bắt buộc)
                      </span>
                      <input
                        type="text"
                        autoComplete="name"
                        data-testid="showroom-hold-name-input"
                        value={customerName}
                        onChange={(e) => setCustomerName(e.target.value)}
                        placeholder="VD: Minh Anh"
                        className="mt-0.5 w-full rounded-lg border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[11.5px] text-[#111111] placeholder:text-[#666660] focus:border-[#111111] focus:outline-none"
                      />
                    </label>

                    {branchError ? (
                      <div
                        role="alert"
                        data-testid="showroom-reservation-error"
                        className="rounded-lg border border-[#C81E1E]/35 bg-[#FEF2F2] px-2.5 py-2 text-[11px] leading-snug text-[#C81E1E]"
                      >
                        {branchError.message}
                      </div>
                    ) : null}

                    <div className="flex items-center gap-1.5 pt-0.5">
                      <button
                        type="submit"
                        data-testid="showroom-hold-submit-btn"
                        disabled={disabled || submitting}
                        className="inline-flex flex-1 cursor-pointer items-center justify-center rounded-full bg-[#111111] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:cursor-not-allowed disabled:opacity-55"
                      >
                        {submitting
                          ? 'Đang tạo phiếu giữ mẫu...'
                          : 'Xác nhận giữ mẫu 0₫'}
                      </button>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => {
                          setActiveFormWarehouseId(null);
                          setSubmitError(null);
                        }}
                        className="shrink-0 cursor-pointer rounded-full border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap text-[#666660] hover:border-[#111111] hover:text-[#111111] disabled:opacity-50"
                      >
                        Đóng
                      </button>
                    </div>
                  </form>
                ) : null}
              </div>
            );
          })}

          <PaginationBar
            compact
            page={pagination.page}
            totalPages={pagination.totalPages}
            totalItems={pagination.totalItems}
            pageSize={pagination.pageSize}
            onPageChange={pagination.setPage}
            onPageSizeChange={pagination.setPageSize}
            pageSizeOptions={SHOWROOM_PAGE_SIZE_OPTIONS}
            itemLabel="showroom"
            ariaLabel="Phân trang danh sách showroom còn hàng"
            testId="showroom-availability-pagination"
          />
        </div>
      )}

      {/* Honest Live Stock Disclaimer */}
      <p
        data-testid="showroom-stock-disclaimer"
        className="mt-2.5 border-t border-[#E5E5E3] pt-2 text-[10px] leading-relaxed text-[#666660]"
      >
        {safeDisclaimer}
      </p>
    </section>
  );
}
