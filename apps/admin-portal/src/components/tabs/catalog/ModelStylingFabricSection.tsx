'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type PointerEvent,
} from 'react';
import {
  Gender,
  GenderAffinity,
  OutfitSlot,
} from '@atelier/contracts';
import { adminFetch, normalizeAdminMediaUrl } from '@/lib/api-client';
import {
  GENDER_AFFINITY_SELECT_OPTIONS,
  OUTFIT_SLOT_SELECT_OPTIONS,
  getGenderAffinityBadgeVi,
  getOutfitSlotBadgeVi,
} from './catalog-styling-meta-utils';

export interface CatalogStylingNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface StudioAssetUploadResponse {
  assetId: string;
  bucket: string;
  objectKey: string;
  url: string;
  width: number;
  height: number;
  byteSize: number;
  contentType: string;
  hasAlpha: boolean;
}

export interface StylingMetaDraftState {
  outfitSlot: OutfitSlot;
  genderAffinity: GenderAffinity;
  fabricCloseupUrl: string | null;
  fabricCompositionVi: string;
  accessoryCutoutUrl: string | null;
  physicalWidthCm: string;
  isTryonEnabled: boolean;
}

export interface StylingDrawerState extends StylingMetaDraftState {
  productId: string;
  productName: string;
  categorySlug: string;
  categoryName: string;
  gender: Gender;
}

const MAX_STUDIO_UPLOAD_BYTES = 10 * 1024 * 1024;
const CHECKERBOARD_BG_STYLE = {
  backgroundColor: '#F4F4F5',
  backgroundImage:
    'linear-gradient(45deg, #E4E4E7 25%, transparent 25%), linear-gradient(-45deg, #E4E4E7 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #E4E4E7 75%), linear-gradient(-45deg, transparent 75%, #E4E4E7 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
} as const;

export function readFileAsBase64DataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.length > 0) {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể đọc nội dung tệp ảnh.'));
      }
    };
    reader.onerror = () => {
      reject(new Error('Đọc tệp ảnh thất bại.'));
    };
    reader.readAsDataURL(file);
  });
}

export interface ModelStylingFabricSectionProps {
  idPrefix: string;
  draft: StylingMetaDraftState;
  onChange: (patch: Partial<StylingMetaDraftState>, manualField?: 'outfitSlot' | 'genderAffinity' | 'physicalWidthCm') => void;
  suggestedMeta: {
    outfitSlot: OutfitSlot;
    genderAffinity: GenderAffinity;
    suggestedPhysicalWidthCm: number | null;
  };
  isSlotOverridden?: boolean;
  isGenderOverridden?: boolean;
  onResetAutoSuggestion?: () => void;
  errorMessage: string | null;
  onErrorMessage: (msg: string | null) => void;
  canWrite: boolean;
  darkMode: boolean;
  inputCls: string;
  subCardCls: string;
  mutedCls: string;
  secondaryCls: string;
  goldTextCls: string;
  onNotify: (payload: CatalogStylingNotifyPayload) => void;
}

export function ModelStylingFabricSection({
  idPrefix,
  draft,
  onChange,
  suggestedMeta,
  isSlotOverridden = false,
  isGenderOverridden = false,
  onResetAutoSuggestion,
  errorMessage,
  onErrorMessage,
  canWrite,
  darkMode,
  inputCls,
  subCardCls,
  mutedCls,
  secondaryCls,
  goldTextCls,
  onNotify,
}: ModelStylingFabricSectionProps) {
  const [fabricDragActive, setFabricDragActive] = useState(false);
  const [accessoryDragActive, setAccessoryDragActive] = useState(false);
  const [uploadingPurpose, setUploadingPurpose] = useState<
    'fabric_closeup' | 'accessory_cutout' | null
  >(null);
  const [uploadMetaInfo, setUploadMetaInfo] = useState<
    Partial<Record<'fabric_closeup' | 'accessory_cutout', string>>
  >({});
  const [loupeState, setLoupeState] = useState<{
    active: boolean;
    xPct: number;
    yPct: number;
  }>({ active: false, xPct: 50, yPct: 50 });

  const uploadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  const uploadStudioImage = useCallback(
    async (
      file: File,
      assetPurpose: 'fabric_closeup' | 'accessory_cutout',
    ) => {
      if (!canWrite) return;
      onErrorMessage(null);

      const lowerName = file.name.toLowerCase();
      const mime = (file.type || '').toLowerCase();
      const isAccessory = assetPurpose === 'accessory_cutout';

      const validImage =
        mime.startsWith('image/') ||
        /\.(png|webp|jpe?g)$/i.test(lowerName);
      if (!validImage) {
        const msg = 'Chỉ hỗ trợ tệp ảnh PNG, WebP hoặc JPEG.';
        onErrorMessage(msg);
        onNotify({ kind: 'error', title: 'ĐỊNH DẠNG KHÔNG HỢP LỆ', message: msg });
        return;
      }

      if (
        isAccessory &&
        mime &&
        mime !== 'image/png' &&
        mime !== 'image/webp' &&
        !/\.(png|webp)$/i.test(lowerName)
      ) {
        const msg =
          'Ảnh phụ kiện tách nền bắt buộc là PNG hoặc WebP có kênh trong suốt (Alpha).';
        onErrorMessage(msg);
        onNotify({ kind: 'error', title: 'YÊU CẦU ẢNH ALPHA', message: msg });
        return;
      }

      if (file.size > MAX_STUDIO_UPLOAD_BYTES) {
        const msg = 'Dung lượng ảnh vượt quá giới hạn tối đa 10 MB.';
        onErrorMessage(msg);
        onNotify({ kind: 'error', title: 'ẢNH QUÁ DUNG LƯỢNG', message: msg });
        return;
      }

      uploadAbortRef.current?.abort();
      const controller = new AbortController();
      uploadAbortRef.current = controller;

      setUploadingPurpose(assetPurpose);
      try {
        const imageBase64 = await readFileAsBase64DataUrl(file);
        const res = await adminFetch<StudioAssetUploadResponse>(
          '/api/v1/admin/model-styling/assets/upload',
          {
            method: 'POST',
            body: JSON.stringify({
              assetPurpose,
              fileName: file.name,
              imageBase64,
            }),
            timeoutMs: 30_000,
            signal: controller.signal,
          },
        );

        if (controller.signal.aborted) return;

        if (res.ok && res.data?.url) {
          const uploaded = res.data;
          const dimLabel = `${uploaded.width}×${uploaded.height}px${uploaded.hasAlpha ? ' · Nền trong suốt' : ''}`;
          setUploadMetaInfo((prev) => ({ ...prev, [assetPurpose]: dimLabel }));

          if (assetPurpose === 'fabric_closeup') {
            onChange({ fabricCloseupUrl: uploaded.url });
            onNotify({
              kind: 'success',
              title: 'TẢI ẢNH SOI VẢI THÀNH CÔNG',
              message: `Đã lưu ảnh cận cảnh thớ vải vào kho lưu trữ (${dimLabel}).`,
            });
          } else {
            onChange({ accessoryCutoutUrl: uploaded.url });
            onNotify({
              kind: 'success',
              title: 'TẢI ẢNH PHỤ KIỆN TÁCH NỀN THÀNH CÔNG',
              message: `Đã lưu ảnh phụ kiện tách nền vào kho lưu trữ (${dimLabel}).`,
            });
          }
        } else {
          const msg =
            res.error?.message ||
            (isAccessory
              ? 'Tải ảnh phụ kiện tách nền thất bại (vui lòng dùng ảnh PNG/WebP có nền trong suốt).'
              : 'Tải ảnh cận cảnh thớ vải thất bại.');
          onErrorMessage(msg);
          onNotify({ kind: 'error', title: 'LỖI TẢI ẢNH PHỐI ĐỒ', message: msg });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg =
          err instanceof Error ? err.message : 'Lỗi kết nối khi tải tệp ảnh lên máy chủ.';
        onErrorMessage(msg);
        onNotify({ kind: 'error', title: 'LỖI TẢI ẢNH PHỐI ĐỒ', message: msg });
      } finally {
        if (!controller.signal.aborted) {
          setUploadingPurpose(null);
        }
      }
    },
    [canWrite, onChange, onErrorMessage, onNotify],
  );

  const handleFileInput = async (
    event: ChangeEvent<HTMLInputElement>,
    purpose: 'fabric_closeup' | 'accessory_cutout',
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await uploadStudioImage(file, purpose);
  };

  const handleDropZone = async (
    event: DragEvent<HTMLDivElement>,
    purpose: 'fabric_closeup' | 'accessory_cutout',
  ) => {
    event.preventDefault();
    if (purpose === 'fabric_closeup') setFabricDragActive(false);
    else setAccessoryDragActive(false);
    if (!canWrite || uploadingPurpose) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    await uploadStudioImage(file, purpose);
  };

  const handleLoupePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = Math.min(
      100,
      Math.max(0, ((event.clientX - rect.left) / rect.width) * 100),
    );
    const yPct = Math.min(
      100,
      Math.max(0, ((event.clientY - rect.top) / rect.height) * 100),
    );
    setLoupeState({ active: true, xPct, yPct });
  };

  const slotBadge = getOutfitSlotBadgeVi(suggestedMeta.outfitSlot);
  const genderBadge = getGenderAffinityBadgeVi(suggestedMeta.genderAffinity);

  return (
    <div
      data-testid={`${idPrefix}-styling-fabric-section`}
      className={`rounded-2xl border p-4 text-xs ${subCardCls}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-3">
        <div>
          <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
            ✦ Cấu Hình Phối Đồ Người Mẫu &amp; Soi Thớ Vải (:3000)
          </p>
          <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
            Gợi ý tự động theo danh mục / tên sản phẩm:{' '}
            <strong className={secondaryCls}>
              {slotBadge.labelVi} · {genderBadge.labelVi}
            </strong>
            {suggestedMeta.suggestedPhysicalWidthCm
              ? ` · ~${suggestedMeta.suggestedPhysicalWidthCm} cm`
              : ''}
          </p>
        </div>
        {(isSlotOverridden || isGenderOverridden) && onResetAutoSuggestion ? (
          <button
            type="button"
            onClick={onResetAutoSuggestion}
            className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[10.5px] font-medium hover:opacity-85"
          >
            Khôi phục gợi ý tự động
          </button>
        ) : (
          <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--adm-text)]">
            Tự động gợi ý chuẩn
          </span>
        )}
      </div>

      {errorMessage ? (
        <div
          role="alert"
          data-testid={`${idPrefix}-styling-error-alert`}
          className={`mt-3 rounded-xl border-2 px-3.5 py-2.5 text-xs font-medium ${
            darkMode ? 'border-rose-500/60 bg-rose-950/60 text-rose-100' : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
          }`}
        >
          {errorMessage}
        </div>
      ) : null}

      {/* Row 1: Outfit Slot + Gender Affinity */}
      <div className="mt-3.5 grid gap-4 lg:grid-cols-2">
        <div>
          <label className="block">
            <span className={`font-medium ${secondaryCls}`}>
              Vị trí trang phục trên người mẫu *
            </span>
            <select
              data-testid={`${idPrefix}-outfit-slot-select`}
              disabled={!canWrite}
              value={draft.outfitSlot}
              onChange={(e) =>
                onChange(
                  { outfitSlot: e.target.value as OutfitSlot },
                  'outfitSlot',
                )
              }
              className={`mt-1.5 w-full rounded-xl border px-3 py-2 text-xs outline-none disabled:opacity-60 ${inputCls}`}
            >
              {OUTFIT_SLOT_SELECT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.labelVi} — {opt.hintVi}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div>
          <span className={`block font-medium ${secondaryCls}`}>
            Giới tính người mẫu phù hợp *
          </span>
          <div
            role="radiogroup"
            aria-label="Giới tính người mẫu"
            className="mt-1.5 grid grid-cols-2 gap-2"
          >
            {GENDER_AFFINITY_SELECT_OPTIONS.map((opt) => {
              const selected = draft.genderAffinity === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!canWrite}
                  data-testid={`${idPrefix}-gender-${opt.value.toLowerCase()}`}
                  onClick={() =>
                    onChange({ genderAffinity: opt.value }, 'genderAffinity')
                  }
                  className={`whitespace-nowrap rounded-xl border px-2.5 py-2 text-center text-[11px] font-medium transition-colors disabled:opacity-60 ${
                    selected
                      ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)] font-semibold'
                      : 'border-[var(--adm-border-strong)] hover:border-[var(--adm-text)]'
                  }`}
                >
                  {opt.optionLabelVi}
                </button>
              );
            })}
          </div>
          <p className={`mt-1.5 text-[11px] italic ${mutedCls}`}>
            Tương thích Người mẫu Nam TryVibe &amp; Phụ kiện phi giới tính
          </p>
        </div>
      </div>

      {/* Row 2: Fabric Closeup Drag-and-Drop + 2.2x Loupe + Composition */}
      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,260px)_1fr]">
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className={`font-medium ${secondaryCls}`}>
              ◎ Ảnh Cận Cảnh Thớ Vải (Soi vải)
            </span>
            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono text-[9.5px] text-[var(--adm-text)]">
              Kính lúp 2.2×
            </span>
          </div>

          {draft.fabricCloseupUrl ? (
            <div className="mt-2 space-y-2">
              <div
                data-testid={`${idPrefix}-fabric-loupe-preview`}
                onPointerEnter={handleLoupePointerMove}
                onPointerMove={handleLoupePointerMove}
                onPointerLeave={() =>
                  setLoupeState((prev) => ({ ...prev, active: false }))
                }
                className="relative aspect-[4/3] w-full cursor-zoom-in overflow-hidden rounded-xl border border-white/15 bg-[#111214]"
              >
                <img
                  src={
                    normalizeAdminMediaUrl(draft.fabricCloseupUrl) ||
                    draft.fabricCloseupUrl
                  }
                  alt="Xem trước ảnh cận cảnh thớ vải"
                  draggable={false}
                  className="h-full w-full object-cover"
                />
                {loupeState.active ? (
                  <div
                    data-testid={`${idPrefix}-fabric-loupe-lens`}
                    className="pointer-events-none absolute z-20 h-28 w-28 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--adm-text)] shadow-[0_8px_24px_rgba(0,0,0,0.55)]"
                    style={{
                      left: `${loupeState.xPct}%`,
                      top: `${loupeState.yPct}%`,
                      backgroundImage: `url(${JSON.stringify(draft.fabricCloseupUrl)})`,
                      backgroundRepeat: 'no-repeat',
                      backgroundSize: '220%',
                      backgroundPosition: `${loupeState.xPct}% ${loupeState.yPct}%`,
                    }}
                  >
                    <span className="absolute right-1.5 bottom-1 rounded-full bg-[#111214]/85 px-1.5 py-0.5 font-mono text-[9px] font-bold text-[#F4F4F5]">
                      2.2×
                    </span>
                  </div>
                ) : (
                  <span className="pointer-events-none absolute right-2 bottom-2 rounded-full bg-[#111214]/80 px-2.5 py-0.5 font-mono text-[9.5px] text-[#F4F4F5]">
                    ◎ Rê chuột soi thớ vải 2.2×
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
                <span className={`truncate font-mono ${mutedCls}`}>
                  {uploadMetaInfo.fabric_closeup || 'Đã lưu ảnh Soi vải'}
                </span>
                {canWrite ? (
                  <div className="flex items-center gap-1.5">
                    <label className="cursor-pointer rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] font-medium hover:opacity-85">
                      {uploadingPurpose === 'fabric_closeup'
                        ? 'Đang tải...'
                        : 'Đổi ảnh'}
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
                        disabled={Boolean(uploadingPurpose)}
                        onChange={(e) =>
                          void handleFileInput(e, 'fabric_closeup')
                        }
                        className="hidden"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => onChange({ fabricCloseupUrl: null })}
                      className="rounded-full border border-[#C81E1E]/35 px-2.5 py-1 text-[10.5px] text-[#C81E1E] dark:text-rose-300"
                    >
                      Gỡ
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div
              data-testid={`${idPrefix}-fabric-dropzone`}
              onDragOver={(e) => {
                e.preventDefault();
                setFabricDragActive(true);
              }}
              onDragLeave={() => setFabricDragActive(false)}
              onDrop={(e) => void handleDropZone(e, 'fabric_closeup')}
              className={`mt-2 flex aspect-[4/3] w-full flex-col items-center justify-center rounded-xl border-2 border-dashed p-3 text-center transition-colors ${
                fabricDragActive
                  ? 'border-[var(--adm-text)] bg-[var(--adm-surface-subtle)]'
                  : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)]'
              }`}
            >
              <p className="text-[11px] font-semibold">
                Kéo-thả ảnh cận cảnh thớ vải vào đây
              </p>
              <p className={`mt-1 text-[10px] ${mutedCls}`}>
                Định dạng WebP / PNG / JPG sắc nét · Kính lúp 2.2× trên trang sản phẩm
              </p>
              {canWrite ? (
                <label
                  className={`mt-2.5 inline-flex cursor-pointer items-center rounded-full px-3.5 py-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] ${
                    'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  }`}
                >
                  {uploadingPurpose === 'fabric_closeup'
                    ? 'Đang tải ảnh lên...'
                    : 'Chọn ảnh Soi vải'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
                    disabled={Boolean(uploadingPurpose)}
                    onChange={(e) => void handleFileInput(e, 'fabric_closeup')}
                    className="hidden"
                  />
                </label>
              ) : null}
            </div>
          )}
        </div>

        <div className="flex flex-col justify-between gap-3">
          <label className="block">
            <span className={`font-medium ${secondaryCls}`}>
              Mô tả chất liệu &amp; bề mặt thớ vải
            </span>
            <textarea
              rows={3}
              disabled={!canWrite}
              data-testid={`${idPrefix}-fabric-composition-vi`}
              value={draft.fabricCompositionVi}
              onChange={(e) =>
                onChange({ fabricCompositionVi: e.target.value })
              }
              placeholder="Ví dụ: 100% Cotton Compact 2C 240gsm thoáng mát, bo cổ dệt gân chống bai dão, hạn chế co rút..."
              className={`mt-1.5 w-full rounded-xl border px-3 py-2 text-xs outline-none disabled:opacity-60 ${inputCls}`}
            />
          </label>

          <p className={`text-[11px] leading-relaxed ${mutedCls}`}>
            Khách hàng trên Storefront bấm <strong>◎ Soi vải</strong> sẽ thấy trực tiếp ảnh cận cảnh thớ vải kèm mô tả này để kiểm tra mật độ sợi và bề mặt trước khi đặt mua.
          </p>
        </div>
      </div>

      {/* Row 3: Conditional Accessory / Footwear (Tier 3 — 0 GPU) Cutout Alpha + Physical Width Cm */}
      {draft.outfitSlot === OutfitSlot.ACCESSORY ||
      draft.outfitSlot === OutfitSlot.FOOTWEAR ? (
        <div
          data-testid={`${idPrefix}-accessory-tier3-panel`}
          className={`mt-4 rounded-xl border border-violet-400/45 p-3.5 ${
            darkMode ? 'bg-violet-950/25' : 'bg-violet-50/60'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-violet-800 dark:text-violet-200">
              ✦ Cấu Hình Phụ Kiện &amp; Giày Dép (Ảnh tách nền &amp; Kích thước thật)
            </p>
            <span className="whitespace-nowrap rounded-full border border-violet-400/45 px-2 py-0.5 font-mono text-[9.5px] text-violet-800 dark:text-violet-200">
              PNG/WebP nền trong suốt
            </span>
          </div>

          <div className="mt-3 grid gap-4 lg:grid-cols-[minmax(0,220px)_1fr]">
            <div>
              {draft.accessoryCutoutUrl ? (
                <div className="space-y-2">
                  <div
                    data-testid={`${idPrefix}-accessory-checkerboard-preview`}
                    style={CHECKERBOARD_BG_STYLE}
                    className="relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-xl border border-violet-400/45 p-3"
                  >
                    <img
                      src={
                        normalizeAdminMediaUrl(draft.accessoryCutoutUrl) ||
                        draft.accessoryCutoutUrl
                      }
                      alt="Xem trước ảnh phụ kiện tách nền trong suốt"
                      draggable={false}
                      className="max-h-full max-w-full object-contain drop-shadow-[0_6px_12px_rgba(17,17,17,0.22)]"
                    />
                    <span className="absolute right-1.5 bottom-1.5 rounded-full bg-[#111214]/80 px-2 py-0.5 font-mono text-[9px] text-[#F4F4F5]">
                      Nền caro Alpha
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-1.5 text-[10.5px]">
                    <span className={`truncate font-mono ${mutedCls}`}>
                      {uploadMetaInfo.accessory_cutout || 'PNG/WebP nền trong suốt'}
                    </span>
                    {canWrite ? (
                      <div className="flex items-center gap-1.5">
                        <label className="cursor-pointer rounded-full border border-violet-400/50 px-2.5 py-0.5 text-[10px] font-medium">
                          {uploadingPurpose === 'accessory_cutout'
                            ? '...'
                            : 'Đổi ảnh'}
                          <input
                            type="file"
                            accept="image/png,image/webp,.png,.webp"
                            disabled={Boolean(uploadingPurpose)}
                            onChange={(e) =>
                              void handleFileInput(e, 'accessory_cutout')
                            }
                            className="hidden"
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => onChange({ accessoryCutoutUrl: null })}
                          className="rounded-full border border-[#C81E1E]/35 px-2 py-0.5 text-[10px] text-[#C81E1E] dark:text-rose-300"
                        >
                          Gỡ
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div
                  data-testid={`${idPrefix}-accessory-dropzone`}
                  style={CHECKERBOARD_BG_STYLE}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setAccessoryDragActive(true);
                  }}
                  onDragLeave={() => setAccessoryDragActive(false)}
                  onDrop={(e) => void handleDropZone(e, 'accessory_cutout')}
                  className={`flex aspect-square w-full flex-col items-center justify-center rounded-xl border-2 border-dashed p-3 text-center text-[var(--adm-text)] transition-colors ${
                    accessoryDragActive
                      ? 'border-violet-600 ring-2 ring-violet-400/50'
                      : 'border-violet-400/60'
                  }`}
                >
                  <p className="rounded-lg bg-white/85 px-2 py-1 text-[11px] font-semibold">
                    Kéo-thả PNG/WebP tách nền (Alpha)
                  </p>
                  <p className="mt-1 rounded bg-white/80 px-2 py-0.5 text-[10px] text-[var(--adm-text-muted)]">
                    Nền caro kiểm tra kênh trong suốt
                  </p>
                  {canWrite ? (
                    <label className="mt-2.5 inline-flex cursor-pointer items-center rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-surface)]">
                      {uploadingPurpose === 'accessory_cutout'
                        ? 'Đang kiểm định Alpha...'
                        : 'Chọn ảnh tách nền'}
                      <input
                        type="file"
                        accept="image/png,image/webp,.png,.webp"
                        disabled={Boolean(uploadingPurpose)}
                        onChange={(e) =>
                          void handleFileInput(e, 'accessory_cutout')
                        }
                        className="hidden"
                      />
                    </label>
                  ) : null}
                </div>
              )}
            </div>

            <div className="space-y-3">
              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>
                  Chiều rộng thực tế của phụ kiện (cm) *
                </span>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={200}
                    step={0.5}
                    disabled={!canWrite}
                    data-testid={`${idPrefix}-physical-width-cm`}
                    value={draft.physicalWidthCm}
                    onChange={(e) =>
                      onChange(
                        { physicalWidthCm: e.target.value },
                        'physicalWidthCm',
                      )
                    }
                    placeholder="vd: 24"
                    className={`w-36 rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none disabled:opacity-60 ${inputCls}`}
                  />
                  <span className={`font-mono text-xs ${mutedCls}`}>cm</span>
                  {canWrite && suggestedMeta.suggestedPhysicalWidthCm ? (
                    <button
                      type="button"
                      onClick={() =>
                        onChange({
                          physicalWidthCm: String(
                            suggestedMeta.suggestedPhysicalWidthCm,
                          ),
                        })
                      }
                      className="rounded-full border border-violet-400/50 px-3 py-1 text-[10.5px] font-medium text-violet-800 hover:opacity-85 dark:text-violet-200"
                    >
                      Áp gợi ý {suggestedMeta.suggestedPhysicalWidthCm} cm
                    </button>
                  ) : null}
                </div>
              </label>

              <p className={`text-[11px] leading-relaxed ${mutedCls}`}>
                Hệ thống dùng <strong>Chiều rộng thực tế (cm)</strong> để căn tỷ lệ thật trên khung cơ thể Người mẫu Studio, giúp ghép phụ kiện chính xác và tức thì (&lt; 100ms).
              </p>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
