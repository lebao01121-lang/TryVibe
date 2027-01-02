'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { OutfitSlot } from '@atelier/contracts';
import { usePrefersReducedMotion, useScrollLock } from '@atelier/motion-kit';
import { normalizeMediaUrl } from '@/lib/media-url';
import type { FabricInspectorItem } from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

export interface FabricMacroInspectorModalProps {
  open: boolean;
  items: readonly FabricInspectorItem[];
  initialSlot?: OutfitSlot | null;
  onClose: () => void;
}

const LOUPE_SIZE_PX = 168;
const LOUPE_RADIUS_PX = LOUPE_SIZE_PX / 2;
const LOUPE_ZOOM_FACTOR = 2;

export function FabricMacroInspectorModal({
  open,
  items,
  initialSlot = null,
  onClose,
}: FabricMacroInspectorModalProps) {
  const titleId = useId();
  const reducedMotion = usePrefersReducedMotion();

  useScrollLock(open);

  const [selectedSlot, setSelectedSlot] = useState<OutfitSlot | null>(
    initialSlot ?? items[0]?.slot ?? null,
  );
  const [naturalSize, setNaturalSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lensRef = useRef<HTMLDivElement | null>(null);

  // Sync active tab whenever modal opens or initialSlot/items change
  useEffect(() => {
    if (!open) return;
    if (initialSlot && items.some((item) => item.slot === initialSlot)) {
      setSelectedSlot(initialSlot);
      return;
    }
    setSelectedSlot((prev) => {
      if (prev && items.some((item) => item.slot === prev)) {
        return prev;
      }
      return items[0]?.slot ?? null;
    });
  }, [open, initialSlot, items]);

  const activeItem = useMemo(() => {
    if (items.length === 0) return null;
    if (selectedSlot) {
      const found = items.find((item) => item.slot === selectedSlot);
      if (found) return found;
    }
    return items[0] ?? null;
  }, [items, selectedSlot]);

  const activeImageUrl = normalizeMediaUrl(
    activeItem?.fabricCloseupUrl || activeItem?.imageUrl || null,
  );
  const isFallbackProductImage = Boolean(
    activeItem && !activeItem.fabricCloseupUrl && activeItem.imageUrl,
  );

  // Reset natural dimensions when switching garment image
  useEffect(() => {
    setNaturalSize(null);
  }, [activeImageUrl]);

  // Escape key closes cleanly
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  // Smooth 2x magnifying loupe tracking pointer & touch drag via rAF
  useEffect(() => {
    if (!open || !activeImageUrl) return;
    const viewportEl = viewportRef.current;
    const lensEl = lensRef.current;
    if (!viewportEl || !lensEl) return;

    let rafId = 0;
    let pointerActive = false;

    const initialRect = viewportEl.getBoundingClientRect();
    const current = {
      x: initialRect.width > 0 ? initialRect.width * 0.5 : 160,
      y: initialRect.height > 0 ? initialRect.height * 0.5 : 120,
    };
    const target = { x: current.x, y: current.y };

    const paintLens = (x: number, y: number) => {
      const rect = viewportEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const clampedX = Math.max(
        LOUPE_RADIUS_PX * 0.5,
        Math.min(rect.width - LOUPE_RADIUS_PX * 0.5, x),
      );
      const clampedY = Math.max(
        LOUPE_RADIUS_PX * 0.5,
        Math.min(rect.height - LOUPE_RADIUS_PX * 0.5, y),
      );

      lensEl.style.transform = `translate3d(${(clampedX - LOUPE_RADIUS_PX).toFixed(1)}px, ${(clampedY - LOUPE_RADIUS_PX).toFixed(1)}px, 0)`;

      // Compute exact object-fit: cover rendered dimensions for optically aligned 2x magnification
      let renderedW = rect.width;
      let renderedH = rect.height;
      let offsetX = 0;
      let offsetY = 0;

      if (naturalSize && naturalSize.width > 0 && naturalSize.height > 0) {
        const coverScale = Math.max(
          rect.width / naturalSize.width,
          rect.height / naturalSize.height,
        );
        renderedW = naturalSize.width * coverScale;
        renderedH = naturalSize.height * coverScale;
        offsetX = (rect.width - renderedW) * 0.5;
        offsetY = (rect.height - renderedH) * 0.5;
      }

      const u = clampedX - offsetX;
      const v = clampedY - offsetY;
      const bgW = renderedW * LOUPE_ZOOM_FACTOR;
      const bgH = renderedH * LOUPE_ZOOM_FACTOR;
      const bgX = LOUPE_RADIUS_PX - u * LOUPE_ZOOM_FACTOR;
      const bgY = LOUPE_RADIUS_PX - v * LOUPE_ZOOM_FACTOR;

      lensEl.style.backgroundSize = `${bgW.toFixed(1)}px ${bgH.toFixed(1)}px`;
      lensEl.style.backgroundPosition = `${bgX.toFixed(1)}px ${bgY.toFixed(1)}px`;
    };

    const scheduleTick = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(tick);
    };

    const tick = () => {
      rafId = 0;
      const ease = reducedMotion ? 1 : 0.3;
      const dx = target.x - current.x;
      const dy = target.y - current.y;

      if (Math.abs(dx) > 0.25 || Math.abs(dy) > 0.25) {
        current.x += dx * ease;
        current.y += dy * ease;
        paintLens(current.x, current.y);
        scheduleTick();
      } else {
        current.x = target.x;
        current.y = target.y;
        paintLens(current.x, current.y);
      }
    };

    paintLens(current.x, current.y);

    const updateTargetFromClient = (clientX: number, clientY: number) => {
      const rect = viewportEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      target.x = Math.max(0, Math.min(rect.width, clientX - rect.left));
      target.y = Math.max(0, Math.min(rect.height, clientY - rect.top));
      scheduleTick();
    };

    const handlePointerDown = (event: PointerEvent) => {
      pointerActive = true;
      updateTargetFromClient(event.clientX, event.clientY);
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch' && !pointerActive) return;
      updateTargetFromClient(event.clientX, event.clientY);
    };

    const handlePointerUp = () => {
      pointerActive = false;
    };

    const handlePointerLeave = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      pointerActive = false;
      const rect = viewportEl.getBoundingClientRect();
      target.x = rect.width * 0.5;
      target.y = rect.height * 0.5;
      scheduleTick();
    };

    const handleResize = () => {
      paintLens(current.x, current.y);
    };

    viewportEl.addEventListener('pointerdown', handlePointerDown, {
      passive: true,
    });
    viewportEl.addEventListener('pointermove', handlePointerMove, {
      passive: true,
    });
    viewportEl.addEventListener('pointerup', handlePointerUp, {
      passive: true,
    });
    viewportEl.addEventListener('pointercancel', handlePointerUp, {
      passive: true,
    });
    viewportEl.addEventListener('pointerleave', handlePointerLeave, {
      passive: true,
    });
    window.addEventListener('resize', handleResize, { passive: true });

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      viewportEl.removeEventListener('pointerdown', handlePointerDown);
      viewportEl.removeEventListener('pointermove', handlePointerMove);
      viewportEl.removeEventListener('pointerup', handlePointerUp);
      viewportEl.removeEventListener('pointercancel', handlePointerUp);
      viewportEl.removeEventListener('pointerleave', handlePointerLeave);
      window.removeEventListener('resize', handleResize);
    };
  }, [open, activeImageUrl, naturalSize, reducedMotion]);

  if (!open) {
    return null;
  }

  return (
    <div
      data-testid="fabric-macro-inspector-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className={styles.modalBackdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className={styles.fabricModalCard}>
        {/* Header */}
        <div className={styles.fabricModalHeader}>
          <div>
            <span className={styles.topBarEyebrow}>Kính lúp soi vải 2×</span>
            <h2 id={titleId} className={styles.fabricModalTitle}>
              Cận cảnh chất liệu bộ trang phục
            </h2>
          </div>

          <button
            type="button"
            data-testid="fabric-inspector-close-btn"
            aria-label="Đóng kính lúp soi vải"
            onClick={onClose}
            className={styles.modalCloseIconBtn}
          >
            ×
          </button>
        </div>

        {/* Horizontal Tab Strip of All Currently Worn Garments */}
        {items.length > 0 ? (
          <div
            role="tablist"
            aria-label="Chọn món đang mặc để soi vải"
            className={styles.fabricTabStrip}
          >
            {items.map((item) => {
              const isSelected = activeItem?.slot === item.slot;
              const thumbUrl = normalizeMediaUrl(
                item.fabricCloseupUrl || item.imageUrl,
              );
              return (
                <button
                  key={`${item.slot}-${item.productId}`}
                  type="button"
                  role="tab"
                  data-testid={`fabric-inspector-tab-${item.slot}`}
                  aria-selected={isSelected}
                  onClick={() => setSelectedSlot(item.slot)}
                  className={`${styles.fabricTabBtn} ${
                    isSelected ? styles.fabricTabBtnActive : ''
                  }`}
                >
                  {thumbUrl ? (
                    <img
                      src={thumbUrl}
                      alt={item.title}
                      decoding="async"
                      className={styles.fabricTabThumb}
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className={`${styles.fabricTabThumb} inline-flex items-center justify-center text-[11px] text-[#FFFFFF]`}
                    >
                      ◎
                    </span>
                  )}

                  <span className="min-w-0">
                    <span className="block text-[9.5px] font-semibold tracking-[0.14em] text-[#FFFFFF] uppercase">
                      {item.slotLabelVi}
                    </span>
                    <span
                      className="block max-w-[156px] truncate text-[12px] font-medium text-[#FFFFFF]"
                      title={item.title}
                    >
                      {item.title}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {/* Body: 2x Interactive Loupe Viewport + Fabric Composition Details */}
        {activeItem ? (
          <div className={styles.fabricModalBody}>
            <div className="flex flex-col gap-2.5">
              <div
                ref={viewportRef}
                data-testid="fabric-loupe-viewport"
                className={styles.fabricLoupeViewport}
              >
                {activeImageUrl ? (
                  <>
                    <img
                      src={activeImageUrl}
                      alt={`Cận cảnh chất liệu ${activeItem.title}`}
                      decoding="async"
                      draggable={false}
                      onLoad={(event) => {
                        const img = event.currentTarget;
                        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                          setNaturalSize({
                            width: img.naturalWidth,
                            height: img.naturalHeight,
                          });
                        }
                      }}
                      className={styles.fabricSourceImg}
                    />

                    {/* 2x Optical Magnifier Lens */}
                    <div
                      ref={lensRef}
                      data-testid="fabric-loupe-lens-2x"
                      aria-hidden="true"
                      className={styles.fabricLoupeLens}
                      style={{
                        backgroundImage: `url("${activeImageUrl}")`,
                      }}
                    >
                      <div className={styles.fabricLoupeGloss} />
                      <span className="pointer-events-none absolute top-1/2 left-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2">
                        <span className="absolute top-1/2 left-0 h-px w-full -translate-y-1/2 bg-[#FFFFFF]/75" />
                        <span className="absolute top-0 left-1/2 h-full w-px -translate-x-1/2 bg-[#FFFFFF]/75" />
                      </span>
                      <span className={styles.fabricLoupeBadge}>2× Macro</span>
                    </div>
                  </>
                ) : (
                  <div className="flex h-full w-full items-center justify-center p-6 text-center text-[13px] text-[#E5E5E5]/75">
                    Chưa có hình ảnh chất liệu cho món trang phục này.
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[#E5E5E5]/75">
                <span>
                  Di chuyển chuột hoặc chạm kéo trên bề mặt vải để soi cận 2×
                </span>
                {isFallbackProductImage ? (
                  <span className="rounded-full border border-[#FFFFFF]/30 bg-[#111214]/75 px-2.5 py-0.5 text-[10.5px] text-[#FFFFFF]">
                    Phóng đại từ ảnh sản phẩm (chưa có ảnh macro riêng)
                  </span>
                ) : activeItem.fabricCloseupUrl ? (
                  <span className="rounded-full border border-[#FFFFFF]/45 bg-[#FFFFFF]/14 px-2.5 py-0.5 text-[10.5px] text-[#FFFFFF]">
                    Ảnh chụp cận thớ vải chuẩn Studio
                  </span>
                ) : null}
              </div>
            </div>

            <div className={styles.fabricMetaPanel}>
              <div className={styles.fabricSpecBox}>
                <span className="text-[10px] font-semibold tracking-[0.18em] text-[#FFFFFF] uppercase">
                  {activeItem.slotLabelVi}
                </span>
                <h3 className="mt-1.5 font-editorial text-[1.35rem] leading-snug font-medium text-[#FFFFFF]">
                  {activeItem.title}
                </h3>

                {activeItem.selectedColorName ? (
                  <div className="mt-2 inline-flex items-center gap-2 rounded-full border border-[#FFFFFF]/25 bg-[#27272A]/80 px-3 py-1 text-[11.5px] text-[#E5E5E5]">
                    <span className="text-[#FFFFFF]/80">Màu đang chọn:</span>
                    <strong className="font-medium text-[#FFFFFF]">
                      {activeItem.selectedColorName}
                    </strong>
                  </div>
                ) : null}
              </div>

              <div className={styles.fabricSpecBox}>
                <div className="text-[10px] font-semibold tracking-[0.18em] text-[#FFFFFF] uppercase">
                  Thành phần sợi vải
                </div>
                <p
                  data-testid="fabric-inspector-composition"
                  className="mt-2 mb-0 text-[13.5px] leading-relaxed text-[#FFFFFF]"
                >
                  {activeItem.fabricCompositionVi?.trim() ||
                    'Đang cập nhật thông số thành phần sợi vải chi tiết từ nhà may.'}
                </p>
              </div>

              <div className="rounded-2xl border border-[#FFFFFF]/18 bg-[#27272A]/55 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-[#E5E5E5]/80">
                Chuyển giữa các tab phía trên để đối chiếu độ mịn, kết cấu dệt
                và độ hòa sắc giữa từng món đang mặc trên người mẫu. Nhấn{' '}
                <kbd className="rounded border border-[#FFFFFF]/35 bg-[#111214] px-1.5 py-0.5 text-[10px] text-[#FFFFFF]">
                  ESC
                </kbd>{' '}
                để đóng.
              </div>
            </div>
          </div>
        ) : (
          <div className="p-8 text-center text-[13.5px] text-[#E5E5E5]/80">
            Chưa có món trang phục nào trên người mẫu để soi chất liệu.
          </div>
        )}
      </div>
    </div>
  );
}
