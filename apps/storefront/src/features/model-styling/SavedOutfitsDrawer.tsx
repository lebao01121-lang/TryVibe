'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ModelGender,
  OUTFIT_OCCASION_LABELS_VI,
  type CustomerSavedOutfitDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { normalizeMediaUrl } from '@/lib/media-url';

export interface SavedOutfitsDrawerProps {
  open: boolean;
  savedOutfits: readonly CustomerSavedOutfitDto[];
  isLoading: boolean;
  error: string | null;
  onClose: () => void;
  onRefresh: () => Promise<unknown> | void;
  onApplySavedOutfit: (outfit: CustomerSavedOutfitDto) => Promise<void> | void;
  onDeleteSavedOutfit: (id: string) => Promise<boolean> | void;
}

const SAVED_OUTFITS_PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

function countSavedOutfitItems(outfit: CustomerSavedOutfitDto): number {
  if (Array.isArray(outfit.slots?.items) && outfit.slots.items.length > 0) {
    return outfit.slots.items.length;
  }
  const slotIds = [
    outfit.slots?.onePieceProductId,
    outfit.slots?.topProductId,
    outfit.slots?.bottomProductId,
    outfit.slots?.outerwearProductId,
    outfit.slots?.accessoryProductId,
  ];
  return slotIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
    .length;
}

function formatSavedDateVi(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

export function SavedOutfitsDrawer({
  open,
  savedOutfits,
  isLoading,
  error,
  onClose,
  onRefresh,
  onApplySavedOutfit,
  onDeleteSavedOutfit,
}: SavedOutfitsDrawerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const listTopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const filteredOutfits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return savedOutfits;
    return savedOutfits.filter((outfit) => {
      const occasionLabel = outfit.occasion
        ? OUTFIT_OCCASION_LABELS_VI[outfit.occasion].toLowerCase()
        : '';
      return (
        outfit.titleVi.toLowerCase().includes(q) ||
        (outfit.noteVi?.toLowerCase().includes(q) ?? false) ||
        occasionLabel.includes(q)
      );
    });
  }, [savedOutfits, searchQuery]);

  const pagination = usePagination(filteredOutfits, {
    initialPageSize: 10,
    resetDeps: [open, searchQuery],
  });

  const handleApply = useCallback(
    async (outfit: CustomerSavedOutfitDto) => {
      setApplyingId(outfit.id);
      try {
        await onApplySavedOutfit(outfit);
        showAtelierToast(`Đã mặc lại bộ phối "${outfit.titleVi}".`, 'gold');
        onClose();
      } finally {
        setApplyingId(null);
      }
    },
    [onApplySavedOutfit, onClose],
  );

  const handleDelete = useCallback(
    async (outfit: CustomerSavedOutfitDto) => {
      setDeletingId(outfit.id);
      try {
        const deleted = await onDeleteSavedOutfit(outfit.id);
        if (deleted !== false) {
          showAtelierToast(`Đã xóa bộ phối "${outfit.titleVi}".`, 'gold');
        }
      } finally {
        setDeletingId(null);
      }
    },
    [onDeleteSavedOutfit],
  );

  if (!open) {
    return null;
  }

  return (
    <div
      data-testid="saved-outfits-drawer-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Bộ phối đã lưu của tôi"
        data-testid="saved-outfits-drawer"
        className="flex h-full w-full max-w-[440px] flex-col border-l border-[#FFFFFF]/40 bg-[#111214] text-[#FFFFFF] shadow-[-18px_0_48px_rgba(0,0,0,0.75)]"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#27272A] px-4 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-serif text-[18px] font-semibold text-[#FFFFFF]">
                Bộ phối đã lưu của tôi
              </h2>
              <span className="inline-flex items-center rounded-full border border-[#FFFFFF]/40 bg-[#18181B] px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap tabular-nums text-[#FFFFFF]">
                {savedOutfits.length.toLocaleString('vi-VN')}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#D4D4D8]/75">
              Chạm &ldquo;Mặc thử lại&rdquo; để khôi phục trọn bộ lên người mẫu
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={isLoading}
              onClick={() => {
                void onRefresh();
              }}
              aria-label="Tải lại danh sách bộ phối đã lưu"
              className="inline-flex h-8 items-center justify-center rounded-full border border-[#27272A] bg-[#18181B] px-2.5 text-[11px] text-[#D4D4D8] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF] disabled:opacity-50"
            >
              ↻
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng ngăn kéo bộ phối đã lưu"
              data-testid="saved-outfits-close-btn"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[#27272A] bg-[#18181B] text-sm text-[#D4D4D8] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
            >
              ×
            </button>
          </div>
        </div>

        {/* Search bar */}
        <div className="border-b border-[#27272A] bg-[#18181B] px-4 py-2.5">
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Tìm theo tên bộ phối, dịp mặc hoặc ghi chú..."
            aria-label="Tìm bộ phối đã lưu"
            data-testid="saved-outfits-search-input"
            className="w-full rounded-xl border border-[#27272A] bg-[#18181B] px-3 py-2 text-xs text-[#FFFFFF] placeholder-[#D4D4D8]/45 outline-none transition-colors focus:border-[#FFFFFF]"
          />
        </div>

        {/* Body */}
        <div
          ref={listTopRef}
          data-lenis-prevent=""
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3.5"
        >
          {error ? (
            <div className="rounded-xl border border-[#C81E1E]/55 bg-[#C81E1E]/18 p-3 text-xs text-[#FECACA]">
              <p>{error}</p>
              <button
                type="button"
                onClick={() => {
                  void onRefresh();
                }}
                className="mt-2 rounded-full border border-[#FFFFFF]/50 bg-[#111214] px-3 py-1 text-[11px] font-medium text-[#FFFFFF]"
              >
                Thử lại
              </button>
            </div>
          ) : isLoading && savedOutfits.length === 0 ? (
            <div className="space-y-3" aria-busy="true">
              {Array.from({ length: 4 }).map((_, idx) => (
                <div
                  key={idx}
                  className="flex animate-pulse gap-3 rounded-2xl border border-[#27272A] bg-[#18181B] p-3"
                >
                  <div className="aspect-[3/4] w-[62px] shrink-0 rounded-lg bg-[#27272A]" />
                  <div className="flex-1 space-y-2 py-1">
                    <div className="h-3.5 w-3/4 rounded bg-[#27272A]" />
                    <div className="h-2.5 w-1/2 rounded bg-[#27272A]" />
                    <div className="h-7 w-2/3 rounded-full bg-[#27272A]" />
                  </div>
                </div>
              ))}
            </div>
          ) : filteredOutfits.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#27272A] bg-[#18181B]/65 px-4 py-10 text-center">
              <p className="font-serif text-[16px] text-[#FFFFFF]">
                {savedOutfits.length === 0
                  ? 'Chưa có bộ tự phối nào được lưu'
                  : 'Không tìm thấy bộ phối phù hợp'}
              </p>
              <p className="mt-1.5 text-xs text-[#D4D4D8]/70">
                {savedOutfits.length === 0
                  ? 'Tùy biến trang phục trên người mẫu rồi bấm "♡ Lưu bộ tự phối" để giữ lại cho những lần sau.'
                  : 'Hãy thử từ khóa khác để tìm lại bộ phối yêu thích của bạn.'}
              </p>
            </div>
          ) : (
            <>
              <div className="space-y-2.5">
                {pagination.pageItems.map((outfit) => {
                  const itemCount = countSavedOutfitItems(outfit);
                  const dateLabel = formatSavedDateVi(outfit.createdAt);
                  const isApplying = applyingId === outfit.id;
                  const isDeleting = deletingId === outfit.id;
                  const occasionLabel = outfit.occasion
                    ? OUTFIT_OCCASION_LABELS_VI[outfit.occasion]
                    : null;
                  const previewImageSrc = normalizeMediaUrl(
                    outfit.previewImageUrl,
                  );

                  return (
                    <article
                      key={outfit.id}
                      data-testid={`saved-outfit-card-${outfit.id}`}
                      className="flex min-w-0 items-start gap-3 rounded-2xl border border-[#27272A] bg-[#18181B]/90 p-3 transition-colors hover:border-[#FFFFFF]/65"
                    >
                      <div className="relative aspect-[3/4] w-[60px] shrink-0 overflow-hidden rounded-lg border border-[#27272A] bg-[#111214]">
                        {previewImageSrc ? (
                          <img
                            src={previewImageSrc}
                            alt={outfit.titleVi}
                            loading="lazy"
                            className="h-full w-full object-cover object-top"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center text-[10px] text-[#D4D4D8]/45">
                            TryVibe
                          </div>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <h3
                            title={outfit.titleVi}
                            className="truncate text-[13px] font-semibold text-[#FFFFFF]"
                          >
                            {outfit.titleVi}
                          </h3>
                          {dateLabel ? (
                            <span className="shrink-0 font-mono text-[10px] whitespace-nowrap tabular-nums text-[#D4D4D8]/60">
                              {dateLabel}
                            </span>
                          ) : null}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-[#D4D4D8]/80">
                          <span className="rounded-full border border-[#FFFFFF]/35 bg-[#111214] px-2 py-0.5 whitespace-nowrap tabular-nums">
                            {itemCount} món
                          </span>
                          {occasionLabel ? (
                            <span className="rounded-full border border-[#27272A] bg-[#111214] px-2 py-0.5 whitespace-nowrap">
                              {occasionLabel}
                            </span>
                          ) : null}
                          {outfit.modelGender ? (
                            <span className="rounded-full border border-[#27272A] bg-[#111214] px-2 py-0.5 whitespace-nowrap">
                              {outfit.modelGender === ModelGender.MALE
                                ? 'Mẫu Nam'
                                : 'Mẫu Nam'}
                            </span>
                          ) : null}
                        </div>

                        {outfit.noteVi ? (
                          <p
                            title={outfit.noteVi}
                            className="mt-1 truncate text-[11px] text-[#D4D4D8]/70"
                          >
                            {outfit.noteVi}
                          </p>
                        ) : null}

                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isApplying || isDeleting}
                            data-testid={`apply-saved-outfit-btn-${outfit.id}`}
                            onClick={() => {
                              void handleApply(outfit);
                            }}
                            className="inline-flex items-center justify-center rounded-full bg-[#FFFFFF] px-3 py-1 text-[11px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:bg-[#E5E5E5] disabled:opacity-50"
                          >
                            {isApplying ? 'Đang mặc...' : 'Mặc thử lại'}
                          </button>

                          <button
                            type="button"
                            disabled={isApplying || isDeleting}
                            data-testid={`delete-saved-outfit-btn-${outfit.id}`}
                            onClick={() => {
                              void handleDelete(outfit);
                            }}
                            className="inline-flex items-center justify-center rounded-full border border-[#27272A] bg-transparent px-3 py-1 text-[11px] font-medium whitespace-nowrap text-[#D4D4D8]/85 transition-colors hover:border-[#C81E1E]/75 hover:text-[#FCA5A5] disabled:opacity-50"
                          >
                            {isDeleting ? 'Đang xóa...' : 'Xóa'}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              <PaginationBar
                page={pagination.page}
                totalPages={pagination.totalPages}
                totalItems={pagination.totalItems}
                pageSize={pagination.pageSize}
                onPageChange={pagination.setPage}
                onPageSizeChange={pagination.setPageSize}
                pageSizeOptions={SAVED_OUTFITS_PAGE_SIZE_OPTIONS}
                itemLabel="bộ phối"
                scrollTargetRef={listTopRef}
                tone="dark"
                compact
                alwaysShow
                ariaLabel="Phân trang bộ phối đã lưu"
                testId="saved-outfits-pagination"
              />
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
