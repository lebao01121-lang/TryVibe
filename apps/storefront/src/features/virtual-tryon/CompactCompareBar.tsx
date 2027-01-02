'use client';

import { useEffect, useState } from 'react';
import { FORMAT_VND } from '@/lib/catalog-data';

export interface SavedTryOnLook {
  id: string;
  title: string;
  subtitle: string;
  priceVnd: number;
  resultDataUrl: string;
  createdAt: number;
  garmentSummary: string;
  expiresAt?: number;
  source?: 'live_video' | 'static_tryon';
  productId?: string;
  variantId?: string;
  skuId?: string;
  slug?: string;
}

export interface CompactCompareBarProps {
  savedLooks: SavedTryOnLook[];
  activeLookId: string | null;
  canSaveCurrent: boolean;
  onSaveCurrent: () => void;
  onSelectLook: (look: SavedTryOnLook) => void;
  onRemoveLook: (id: string) => void;
  onRetakePhoto: () => void;
  onDownloadResult: () => void;
  canDownload: boolean;
  /** Optional direct conversion CTA inside side-by-side comparison modal */
  onAddLookToCart?: (look: SavedTryOnLook) => void;
}

const MAX_COMPARE_SLOTS = 3;

/**
 * Compact bottom-left control & comparison tray rendered directly below the 3:4
 * Smart Mirror / Result stage inside the 100svh studio layout.
 */
export function CompactCompareBar({
  savedLooks,
  activeLookId,
  canSaveCurrent,
  onSaveCurrent,
  onSelectLook,
  onRemoveLook,
  onRetakePhoto,
  onDownloadResult,
  canDownload,
  onAddLookToCart,
}: CompactCompareBarProps) {
  const [compareOpen, setCompareOpen] = useState(false);
  const [leftCompareId, setLeftCompareId] = useState<string | null>(null);
  const [rightCompareId, setRightCompareId] = useState<string | null>(null);

  // Keep side-by-side comparison selections synced when savedLooks change
  useEffect(() => {
    if (savedLooks.length < 2) {
      setCompareOpen(false);
      setLeftCompareId(savedLooks[0]?.id ?? null);
      setRightCompareId(null);
      return;
    }

    const leftValid = savedLooks.some((l) => l.id === leftCompareId);
    const rightValid =
      savedLooks.some((l) => l.id === rightCompareId) &&
      rightCompareId !== leftCompareId;

    if (!leftValid) {
      setLeftCompareId(savedLooks[0].id);
    }
    if (!rightValid) {
      const nextRight =
        savedLooks.find((l) => l.id !== (leftValid ? leftCompareId : savedLooks[0].id)) ??
        savedLooks[1];
      setRightCompareId(nextRight.id);
    }
  }, [savedLooks, leftCompareId, rightCompareId]);

  useEffect(() => {
    if (!compareOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setCompareOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [compareOpen]);

  const slots = Array.from(
    { length: MAX_COMPARE_SLOTS },
    (_, idx) => savedLooks[idx] ?? null,
  );
  const isFull = savedLooks.length >= MAX_COMPARE_SLOTS;
  const saveDisabled = !canSaveCurrent || isFull;

  const leftLook =
    savedLooks.find((l) => l.id === leftCompareId) ?? savedLooks[0] ?? null;
  const rightLook =
    savedLooks.find((l) => l.id === rightCompareId && l.id !== leftLook?.id) ??
    savedLooks.find((l) => l.id !== leftLook?.id) ??
    null;

  return (
    <>
      <div
        data-testid="tryon-compact-compare-bar"
        className="flex w-full flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[#27272A] bg-[#18181B] px-3 py-2 text-[#FFFFFF] shadow-lg"
      >
        {/* Left: Primary Save + Retake + Download Controls */}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <button
            type="button"
            data-testid="tryon-save-look-btn"
            disabled={saveDisabled}
            onClick={onSaveCurrent}
            title={
              isFull
                ? 'Khay đã đủ 3/3 bộ — xóa bớt 1 bộ để lưu thêm'
                : 'Lưu chân dung thử đồ hiện tại vào khay so sánh'
            }
            className="inline-flex w-fit max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E5E3]/35 bg-[#27272A] px-3 py-1.5 text-[11px] font-medium text-[#FFFFFF] transition-all hover:border-[#FFFFFF] hover:bg-[#3F3F46] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span aria-hidden="true">✦</span>
            <span className="truncate">
              Lưu vào khay so sánh ({savedLooks.length}/{MAX_COMPARE_SLOTS})
            </span>
          </button>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="tryon-retake-btn"
              onClick={onRetakePhoto}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#27272A] bg-[#111214] px-2.5 py-1 text-[10px] font-medium text-[#E5E5E3] transition-colors hover:border-[#FFFFFF]/60 hover:text-[#FFFFFF]"
            >
              <span aria-hidden="true">↺</span>
              <span>Chụp / Đổi ảnh khác</span>
            </button>

            <button
              type="button"
              data-testid="tryon-download-btn"
              disabled={!canDownload}
              onClick={onDownloadResult}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#27272A] bg-[#111214] px-2.5 py-1 text-[10px] font-medium text-[#E5E5E3] transition-colors hover:border-[#FFFFFF]/60 hover:text-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span aria-hidden="true">⬇</span>
              <span>Tải ảnh</span>
            </button>

            {savedLooks.length >= 2 ? (
              <button
                type="button"
                data-testid="tryon-compare-two-btn"
                onClick={() => setCompareOpen(true)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#FFFFFF] px-2.5 py-1 text-[10px] font-semibold text-[#111111] shadow-sm transition-all hover:bg-[#E5E5E3]"
              >
                <span>Đối chiếu 2 bộ</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Right: 3 Compact 52×68px Thumbnails (01, 02, 03) */}
        <ul
          data-testid="tryon-saved-thumbnails"
          aria-label="3 khe lưu đối chiếu dáng thử"
          className="flex shrink-0 items-center gap-1.5"
        >
          {slots.map((look, idx) => {
            if (!look) {
              return (
                <li
                  key={`compare-empty-${idx}`}
                  data-testid={`tryon-saved-empty-${idx}`}
                  className="flex h-[68px] w-[52px] flex-col items-center justify-center rounded-lg border border-dashed border-[#27272A] bg-[#111214]/85 text-center"
                >
                  <span className="font-editorial text-xs text-[#E5E5E3]/50">
                    0{idx + 1}
                  </span>
                </li>
              );
            }

            const isSelected = look.id === activeLookId;
            return (
              <li
                key={look.id}
                data-testid={`tryon-saved-look-${idx}`}
                className={`group relative h-[68px] w-[52px] overflow-hidden rounded-lg border bg-[#111214] transition-all ${
                  isSelected
                    ? 'border-[#FFFFFF] ring-1 ring-[#FFFFFF]'
                    : 'border-[#27272A] hover:border-[#E5E5E3]/80'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectLook(look)}
                  title={`Xem lại: ${look.title}`}
                  className="block h-full w-full cursor-pointer"
                >
                  <img
                    src={look.resultDataUrl}
                    alt={look.title}
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                  />
                  {look.source === 'live_video' ? (
                    <span className="pointer-events-none absolute top-0.5 left-0.5 rounded bg-[#111214]/88 px-1 py-[1px] font-mono text-[7px] font-semibold tracking-wider uppercase text-[#FFFFFF]">
                      LIVE
                    </span>
                  ) : null}
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#111214]/95 to-transparent px-1 pt-2 pb-0.5 text-left font-mono text-[8px] text-[#FFFFFF]">
                    0{idx + 1}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid={`tryon-remove-look-${idx}`}
                  aria-label={`Xóa bộ 0${idx + 1} (${look.title})`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRemoveLook(look.id);
                  }}
                  className="absolute top-0.5 right-0.5 z-10 flex h-4 w-4 cursor-pointer items-center justify-center rounded-full border border-[#E5E5E3]/40 bg-[#111214]/90 text-[10px] leading-none text-[#FFFFFF] transition-colors hover:border-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Side-by-Side 2-Look Comparison Modal Overlay */}
      {compareOpen && leftLook && rightLook ? (
        <div
          data-testid="tryon-compare-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Đối chiếu trực tiếp 2 bộ trang phục"
          className="fixed inset-0 z-[1300] flex items-center justify-center bg-[#111214]/88 p-4 backdrop-blur-md"
          onClick={() => setCompareOpen(false)}
        >
          <div
            className="flex max-h-[92svh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[#27272A] bg-[#18181B] text-[#FFFFFF] shadow-[0_32px_96px_-20px_rgba(0,0,0,0.9)]"
            onClick={(event) => event.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-[#27272A] bg-[#111214] px-5 py-3.5">
              <div>
                <p className="text-[10px] font-medium tracking-[0.22em] uppercase text-[#A1A1AA]">
                  Đối Chiếu Trực Tiếp · TryVibe AI
                </p>
                <h3 className="mt-0.5 font-editorial text-xl text-[#FFFFFF]">
                  So sánh 2 bộ trang phục đã lưu
                </h3>
              </div>

              <button
                type="button"
                data-testid="tryon-compare-close-btn"
                onClick={() => setCompareOpen(false)}
                className="cursor-pointer rounded-full border border-[#27272A] bg-[#27272A] px-3.5 py-1.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#3F3F46]"
              >
                ✕ Đóng đối chiếu
              </button>
            </div>

            {/* Optional selector pills when all 3 slots are filled */}
            {savedLooks.length === 3 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#27272A] bg-[#18181B] px-5 py-2 text-[11px]">
                <div className="flex items-center gap-1.5">
                  <span className="text-[#A1A1AA]">Khung Trái:</span>
                  {savedLooks.map((look, i) => (
                    <button
                      key={`pick-left-${look.id}`}
                      type="button"
                      disabled={look.id === rightLook.id}
                      onClick={() => setLeftCompareId(look.id)}
                      className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                        look.id === leftLook.id
                          ? 'bg-[#FFFFFF] text-[#111111]'
                          : 'border border-[#27272A] text-[#E5E5E3]/80 hover:border-[#FFFFFF]'
                      }`}
                    >
                      Bộ 0{i + 1}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-[#A1A1AA]">Khung Phải:</span>
                  {savedLooks.map((look, i) => (
                    <button
                      key={`pick-right-${look.id}`}
                      type="button"
                      disabled={look.id === leftLook.id}
                      onClick={() => setRightCompareId(look.id)}
                      className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                        look.id === rightLook.id
                          ? 'bg-[#FFFFFF] text-[#111111]'
                          : 'border border-[#27272A] text-[#E5E5E3]/80 hover:border-[#FFFFFF]'
                      }`}
                    >
                      Bộ 0{i + 1}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Side-by-side 2-look 3:4 portrait comparison grid */}
            <div className="grid flex-1 grid-cols-2 gap-4 overflow-y-auto p-4 sm:p-5">
              {[
                { label: 'Lựa chọn A', look: leftLook, testId: 'compare-card-left' },
                { label: 'Lựa chọn B', look: rightLook, testId: 'compare-card-right' },
              ].map(({ label, look, testId }) => (
                <div
                  key={look.id}
                  data-testid={testId}
                  className="flex flex-col overflow-hidden rounded-xl border border-[#27272A] bg-[#111214]"
                >
                  <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#09090B]">
                    <img
                      src={look.resultDataUrl}
                      alt={look.title}
                      className="h-full w-full object-cover"
                    />
                    <span className="absolute top-2.5 left-2.5 rounded-full border border-[#E5E5E3]/30 bg-[#111214]/85 px-2.5 py-0.5 text-[10px] tracking-[0.14em] uppercase text-[#FFFFFF] backdrop-blur-sm">
                      {label}
                    </span>
                  </div>

                  <div className="flex flex-1 flex-col justify-between gap-2 p-3">
                    <div>
                      <p className="truncate text-sm font-medium text-[#FFFFFF]">
                        {look.title}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] text-[#A1A1AA]">
                        {look.garmentSummary || look.subtitle}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="font-mono text-xs font-semibold text-[#FFFFFF]">
                        {FORMAT_VND(look.priceVnd)}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            onSelectLook(look);
                            setCompareOpen(false);
                          }}
                          className="cursor-pointer rounded-full border border-[#E5E5E3]/35 bg-[#27272A] px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#3F3F46]"
                        >
                          Xem Size
                        </button>
                        {onAddLookToCart ? (
                          <button
                            type="button"
                            data-testid={`compare-add-to-cart-${testId}`}
                            onClick={() => {
                              onAddLookToCart(look);
                              setCompareOpen(false);
                            }}
                            className="cursor-pointer rounded-full bg-[#FFFFFF] px-3 py-1 text-[10px] font-semibold tracking-[0.06em] uppercase text-[#111111] transition-all hover:bg-[#E5E5E3]"
                          >
                            Thêm vào giỏ
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectLook(look);
                              setCompareOpen(false);
                            }}
                            className="cursor-pointer rounded-full bg-[#FFFFFF] px-3 py-1 text-[10px] font-semibold tracking-[0.08em] uppercase text-[#111111] transition-all hover:bg-[#E5E5E3]"
                          >
                            Chọn bộ này
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
