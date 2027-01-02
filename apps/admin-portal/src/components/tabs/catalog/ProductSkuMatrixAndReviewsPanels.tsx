'use client';

import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import {
  ExchangePolicy,
  FitType,
  MediaAssetType,
  WarrantyPolicy,
  YAME_CANONICAL_FIT_CODES,
  YAME_FIT_LABELS_VI,
  compareSizeCodesNatural,
  type MediaAssetDto,
  type SkuDto,
} from '@atelier/contracts';
import {
  adminFetch,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import { formatVnd as FORMAT_VND } from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '../../PaginationBar';

export interface SpuPrimaryMediaFieldsProps {
  idPrefix: string;
  lookbookMainUrl: string;
  rackFrontUrl: string;
  rackBackUrl?: string;
  tryonFlatAssetUrl?: string;
  hideTryonSlot?: boolean;
  compact?: boolean;
  inputCls: string;
  subCardCls: string;
  secondaryCls: string;
  canWrite: boolean;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
  onChange: (patch: {
    lookbookMainUrl?: string;
    rackFrontUrl?: string;
    rackBackUrl?: string;
    tryonFlatAssetUrl?: string;
  }) => void;
}

export function SpuPrimaryMediaFields({
  idPrefix,
  lookbookMainUrl,
  rackFrontUrl,
  rackBackUrl = '',
  tryonFlatAssetUrl = '',
  hideTryonSlot = false,
  compact = false,
  inputCls,
  subCardCls,
  secondaryCls,
  canWrite,
  onNotify,
  onChange,
}: SpuPrimaryMediaFieldsProps) {
  const [uploadingSlot, setUploadingSlot] = useState<string | null>(null);
  const uploadSlotFile = async (
    slot:
      | 'lookbookMainUrl'
      | 'rackFrontUrl'
      | 'rackBackUrl'
      | 'tryonFlatAssetUrl',
    assetType: MediaAssetType,
    file: File,
  ) => {
    if (!canWrite) return;
    setUploadingSlot(slot);
    const formData = new FormData();
    formData.append('file', file, file.name);
    formData.append('assetType', assetType);
    formData.append('fileName', file.name);
    formData.append('mimeType', file.type || 'image/webp');
    const res = await adminFetch<
      MediaAssetDto & { url?: string; originalUrl?: string }
    >('/api/v1/admin/media/upload', {
      method: 'POST',
      body: formData,
      timeoutMs: 45_000,
    });
    setUploadingSlot(null);
    const uploadedUrl =
      res.data?.publicUrl || res.data?.originalUrl || res.data?.url || '';
    if (res.ok && uploadedUrl) {
      onChange({ [slot]: uploadedUrl });
      onNotify({
        kind: 'success',
        title: 'ĐÃ TẢI ẢNH SẢN PHẨM',
        message: `Đã lưu tệp ảnh ${file.name} lên kho lưu trữ thành công.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẢI ẢNH THẤT BẠI',
        message: res.error?.message || 'Không thể tải tệp ảnh lên máy chủ.',
      });
    }
  };

  const allSlots = [
    {
      key: 'lookbookMainUrl' as const,
      label: 'Ảnh mẫu mặc chính trên thẻ :3000 *',
      value: lookbookMainUrl,
      assetType: MediaAssetType.STUDIO_LAYER_2_3,
    },
    {
      key: 'rackFrontUrl' as const,
      label: 'Ảnh mặt trước sản phẩm trên kệ',
      value: rackFrontUrl,
      assetType: MediaAssetType.RACK_CUTOUT_2_3,
    },
    {
      key: 'rackBackUrl' as const,
      label: 'Ảnh mặt sau khi rê chuột Hover :3000',
      value: rackBackUrl,
      assetType: MediaAssetType.RACK_CUTOUT_2_3,
    },
    ...(!hideTryonSlot
      ? [
          {
            key: 'tryonFlatAssetUrl' as const,
            label: 'Ảnh phẳng Phòng thử đồ AI',
            value: tryonFlatAssetUrl,
            assetType: MediaAssetType.TRYON_FLAT_3_4,
          },
        ]
      : []),
  ];

  return (
    <div
      data-testid={`${idPrefix}-primary-media-fields`}
      className={`grid gap-3 rounded-2xl border p-3.5 text-xs ${
        compact ? 'grid-cols-1' : 'sm:grid-cols-2'
      } ${subCardCls}`}
    >
      {allSlots.map((s) => {
        const preview = s.value.trim()
          ? normalizeAdminMediaUrl(s.value.trim()) || s.value.trim()
          : '';
        const inputId = `${idPrefix}-${s.key}-input`;
        return (
          <div key={s.key} className="space-y-1.5">
            <div className="flex items-center justify-between gap-1.5">
              <label
                htmlFor={inputId}
                className={`text-[11px] font-semibold ${secondaryCls}`}
              >
                {s.label}
              </label>
              <label className="shrink-0 cursor-pointer rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-0.5 text-[10px] font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]">
                {uploadingSlot === s.key ? 'Đang tải...' : '↑ Tải tệp ảnh'}
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/avif"
                  disabled={!canWrite || Boolean(uploadingSlot)}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void uploadSlotFile(s.key, s.assetType, f);
                  }}
                  className="hidden"
                />
              </label>
            </div>
            <div className="flex items-center gap-2">
              {preview ? (
                <img
                  src={preview}
                  alt={s.label}
                  className="h-11 w-9 shrink-0 rounded-lg border border-[var(--adm-border)] object-cover"
                />
              ) : (
                <span className="flex h-11 w-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-[var(--adm-border-strong)] text-center text-[9px] leading-tight text-[var(--adm-text-muted)]">
                  Trống
                </span>
              )}
              <input
                id={inputId}
                type="text"
                data-testid={inputId}
                value={s.value}
                onChange={(e) => onChange({ [s.key]: e.target.value })}
                placeholder="Tải tệp ảnh lên hoặc dán đường dẫn ảnh..."
                className={`min-w-0 flex-1 rounded-xl border px-2.5 py-1.5 text-[11px] outline-none ${inputCls}`}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface SpuYaMePolicyFieldsProps {
  fitType: FitType;
  packQty: string;
  volumeMl: string;
  physicalWidthCm?: string;
  warrantyDays?: string;
  warrantyPolicy: WarrantyPolicy;
  exchangePolicy: ExchangePolicy;
  showVolumeMl?: boolean;
  hideFitSelect?: boolean;
  compact?: boolean;
  inputCls: string;
  secondaryCls: string;
  onChange: (patch: {
    fitType?: FitType;
    packQty?: string;
    volumeMl?: string;
    physicalWidthCm?: string;
    warrantyDays?: string;
    warrantyPolicy?: WarrantyPolicy;
    exchangePolicy?: ExchangePolicy;
  }) => void;
}

export function SpuYaMePolicyFields({
  fitType,
  packQty,
  volumeMl,
  physicalWidthCm = '',
  warrantyDays,
  warrantyPolicy,
  exchangePolicy,
  showVolumeMl = true,
  hideFitSelect = false,
  compact = false,
  inputCls,
  secondaryCls,
  onChange,
}: SpuYaMePolicyFieldsProps) {
  const labelCls = compact
    ? `text-[10.5px] font-semibold ${secondaryCls}`
    : secondaryCls;
  const selectCls = compact
    ? `mt-1 w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`
    : `mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`;
  const numCls = `${selectCls} font-mono tabular-nums`;
  const effectiveWarrantyDays =
    warrantyDays !== undefined
      ? warrantyDays
      : warrantyPolicy === WarrantyPolicy.WARRANTY_365D
        ? '365'
        : '0';

  return (
    <>
      {!hideFitSelect ? (
        <label className="block">
          <span className={labelCls}>Hệ phom dáng (F1–F5)</span>
          <select
            aria-label="Chọn phom F1–F5"
            value={fitType}
            onChange={(e) => onChange({ fitType: e.target.value as FitType })}
            className={selectCls}
          >
            {YAME_CANONICAL_FIT_CODES.map((code) => (
              <option key={code} value={code}>
                {YAME_FIT_LABELS_VI[code]}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      <label className="block">
        <span className={labelCls}>Quy cách đóng gói (số món)</span>
        <input
          type="number"
          min={1}
          max={24}
          step={1}
          aria-label="Quy cách đóng gói (số món)"
          value={packQty}
          onChange={(e) => onChange({ packQty: e.target.value })}
          placeholder="1"
          className={numCls}
        />
      </label>

      <label className="block">
        <span className={labelCls}>Kích thước ngang (cm)</span>
        <input
          type="number"
          min={0.5}
          max={500}
          step={0.5}
          aria-label="Kích thước ngang (cm)"
          value={physicalWidthCm}
          onChange={(e) => onChange({ physicalWidthCm: e.target.value })}
          placeholder="Không áp dụng (vd: 24 cm cho túi / ví)"
          className={numCls}
        />
      </label>

      {showVolumeMl ? (
        <label className="block">
          <span className={labelCls}>Dung tích (ml)</span>
          <input
            type="number"
            min={1}
            max={5000}
            step={1}
            aria-label="Dung tích (ml)"
            value={volumeMl}
            onChange={(e) => onChange({ volumeMl: e.target.value })}
            placeholder="Không áp dụng (vd: 50 ml)"
            className={numCls}
          />
        </label>
      ) : null}

      <label className="block">
        <span className={labelCls}>Thời hạn bảo hành (ngày)</span>
        <input
          type="number"
          min={0}
          max={3650}
          step={1}
          aria-label="Thời hạn bảo hành (ngày)"
          value={effectiveWarrantyDays}
          onChange={(e) => {
            const raw = e.target.value;
            const parsed = Number(raw);
            onChange({
              warrantyDays: raw,
              ...(raw.trim() !== '' && Number.isFinite(parsed)
                ? {
                    warrantyPolicy:
                      parsed > 0
                        ? WarrantyPolicy.WARRANTY_365D
                        : WarrantyPolicy.NONE,
                  }
                : {}),
            });
          }}
          placeholder="365"
          className={numCls}
        />
      </label>

      <label className="block">
        <span className={labelCls}>Chính sách bảo hành</span>
        <select
          aria-label="Chính sách bảo hành"
          value={warrantyPolicy}
          onChange={(e) => {
            const nextPolicy = e.target.value as WarrantyPolicy;
            onChange({
              warrantyPolicy: nextPolicy,
              warrantyDays:
                nextPolicy === WarrantyPolicy.WARRANTY_365D ? '365' : '0',
            });
          }}
          className={selectCls}
        >
          <option value={WarrantyPolicy.WARRANTY_365D}>
            365 ngày (Quần áo / Giày / Phụ kiện)
          </option>
          <option value={WarrantyPolicy.NONE}>
            Không bảo hành (Nước hoa / Đồ lót)
          </option>
        </select>
      </label>

      <label className="block">
        <span className={labelCls}>Chính sách đổi cỡ 14 ngày</span>
        <select
          aria-label="Chính sách đổi hàng"
          value={exchangePolicy}
          onChange={(e) =>
            onChange({ exchangePolicy: e.target.value as ExchangePolicy })
          }
          className={selectCls}
        >
          <option value={ExchangePolicy.EXCHANGE_14D_FULL}>
            Đổi 14 ngày tiêu chuẩn
          </option>
          <option value={ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY}>
            Giảm giá ≥20%: Chỉ đổi cỡ cùng mã
          </option>
          <option value={ExchangePolicy.NON_EXCHANGEABLE_HYGIENE}>
            Vệ sinh: Không đổi (Vớ / Boxer / Nước hoa)
          </option>
        </select>
      </label>
    </>
  );
}

export function ProductExpandedSkuMatrixTable({
  productId,
  allSkus,
  skuPriceDrafts,
  setSkuPriceDrafts,
  showCostPrice,
  canWriteCatalog,
  tableHeadCls,
  inputCls,
  onUpdateSku,
}: {
  productId: string;
  allSkus: Array<SkuDto & { colorName: string; variantId: string }>;
  skuPriceDrafts: Record<string, { salePriceVnd: string; costPriceVnd: string }>;
  setSkuPriceDrafts: Dispatch<
    SetStateAction<
      Record<string, { salePriceVnd: string; costPriceVnd: string }>
    >
  >;
  showCostPrice: boolean;
  canWriteCatalog: boolean;
  tableHeadCls: string;
  inputCls: string;
  onUpdateSku: (sku: SkuDto) => Promise<void>;
}) {
  const orderedSkus = useMemo(
    () =>
      [...allSkus].sort((a, b) => {
        if (a.variantId !== b.variantId) return 0;
        return compareSizeCodesNatural(a.sizeCode, b.sizeCode);
      }),
    [allSkus],
  );

  const skusPag = usePagination(orderedSkus, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [productId],
  });

  return (
    <div className="mt-4 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-[var(--adm-text-muted)]">
          Danh sách mã SKU ({allSkus.length} mã) · Chỉnh giá bán / giá vốn hoặc chuyển sang nhập kho trực tiếp
        </span>
        <button
          type="button"
          data-testid={`catalog-open-initial-po-${productId}`}
          onClick={() =>
            dispatchAdminNavigate({
              tab: 'procurement',
              action: 'CREATE_PO',
              skus: allSkus.slice(0, 24).map((s) => ({
                skuId: s.id,
                skuCode: s.skuCode,
                suggestedQty: 20,
              })),
              skuId: allSkus[0]?.id,
              skuCode: allSkus[0]?.skuCode,
              search: allSkus[0]?.skuCode,
              searchQuery: allSkus[0]?.skuCode,
            })
          }
          className="whitespace-nowrap rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
        >
          + Nhập kho
        </button>
      </div>
      <div className="overflow-x-auto w-full rounded-2xl border border-[var(--adm-border)]">
        <table className="w-full text-left text-xs">
          <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
            <tr>
              <th className="whitespace-nowrap px-4 py-2.5">Mã SKU</th>
              <th className="whitespace-nowrap px-4 py-2.5">Màu / Size</th>
              <th className="whitespace-nowrap px-4 py-2.5">Giá bán (VND)</th>
              {showCostPrice ? (
                <th className="whitespace-nowrap px-4 py-2.5">
                  Giá vốn nhập (VND)
                </th>
              ) : null}
              <th className="whitespace-nowrap px-4 py-2.5">Tồn</th>
              {canWriteCatalog ? (
                <th className="whitespace-nowrap px-4 py-2.5 text-right">Lưu</th>
              ) : null}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--adm-border)] font-mono">
            {skusPag.paginatedItems.map((sku) => {
              const draft = skuPriceDrafts[sku.id];
              const safeCostStr =
                typeof sku.costPriceVnd === 'number'
                  ? String(sku.costPriceVnd)
                  : '';
              return (
                <tr key={sku.id}>
                  <td className="whitespace-nowrap px-4 py-2.5 font-semibold tabular-nums">
                    {sku.skuCode}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 font-sans">
                    {sku.colorName} · <strong>{sku.sizeCode}</strong>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 tabular-nums">
                    {canWriteCatalog ? (
                      <input
                        type="number"
                        value={
                          draft?.salePriceVnd ?? String(sku.salePriceVnd ?? 0)
                        }
                        onChange={(e) =>
                          setSkuPriceDrafts((prev) => ({
                            ...prev,
                            [sku.id]: {
                              salePriceVnd: e.target.value,
                              costPriceVnd:
                                prev[sku.id]?.costPriceVnd ?? safeCostStr,
                            },
                          }))
                        }
                        className={`w-32 rounded-lg border px-2.5 py-1 text-xs outline-none ${inputCls}`}
                      />
                    ) : (
                      FORMAT_VND(sku.salePriceVnd ?? 0)
                    )}
                  </td>
                  {showCostPrice ? (
                    <td className="whitespace-nowrap px-4 py-2.5 tabular-nums">
                      {canWriteCatalog ? (
                        <input
                          type="number"
                          value={draft?.costPriceVnd ?? safeCostStr}
                          placeholder="—"
                          onChange={(e) =>
                            setSkuPriceDrafts((prev) => ({
                              ...prev,
                              [sku.id]: {
                                salePriceVnd:
                                  prev[sku.id]?.salePriceVnd ??
                                  String(sku.salePriceVnd ?? 0),
                                costPriceVnd: e.target.value,
                              },
                            }))
                          }
                          className={`w-32 rounded-lg border px-2.5 py-1 text-xs outline-none ${inputCls}`}
                        />
                      ) : typeof sku.costPriceVnd === 'number' ? (
                        FORMAT_VND(sku.costPriceVnd)
                      ) : (
                        '—'
                      )}
                    </td>
                  ) : null}
                  <td className="whitespace-nowrap px-4 py-2.5 font-sans">
                    {sku.inStock ? (
                      <span className="text-[#15803D]">Còn hàng</span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="text-[#C81E1E]">Tạm hết (0)</span>
                        <button
                          type="button"
                          onClick={() =>
                            dispatchAdminNavigate({
                              tab: 'procurement',
                              action: 'CREATE_PO',
                              skus: [
                                {
                                  skuId: sku.id,
                                  skuCode: sku.skuCode,
                                  suggestedQty: 20,
                                },
                              ],
                              skuId: sku.id,
                              skuCode: sku.skuCode,
                              search: sku.skuCode,
                              searchQuery: sku.skuCode,
                            })
                          }
                          className="rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                        >
                          + Nhập kho
                        </button>
                      </span>
                    )}
                  </td>
                  {canWriteCatalog ? (
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-sans">
                      <button
                        type="button"
                        onClick={() => void onUpdateSku(sku)}
                        className="rounded-full bg-[var(--adm-text)] px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-surface)]"
                      >
                        Lưu
                      </button>
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <PaginationBar
        compact
        page={skusPag.page}
        pageSize={skusPag.pageSize}
        totalItems={skusPag.totalItems}
        onPageChange={skusPag.setPage}
        onPageSizeChange={skusPag.setPageSize}
        pageSizeOptions={skusPag.pageSizeOptions}
        itemLabel="SKU"
        className="rounded-xl"
      />
    </div>
  );
}
