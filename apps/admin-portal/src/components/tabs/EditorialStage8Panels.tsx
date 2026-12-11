'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import {
  LookbookCollectionType,
  type LookbookHotspotDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchText,
  extractList,
  getBffBaseUrl,
} from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';

export interface EditorialPanelNotify {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface EditorialCollectionSummary {
  id: string;
  slug: string;
  name: string;
  collectionType: LookbookCollectionType;
  imageUrl: string;
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

interface DraftHotspotPin {
  localId: string;
  productId: string;
  skuId: string | null;
  pinXPct: number;
  pinYPct: number;
  label: string;
  slotLabel: string;
}

export interface LookbookHotspotEditorPanelProps {
  collections: readonly EditorialCollectionSummary[];
  products: readonly ProductSpuDto[];
  canWrite: boolean;
  darkMode: boolean;
  onNotify: (payload: EditorialPanelNotify) => void;
}

function clampPct(val: number): number {
  return Math.round(Math.min(100, Math.max(0, val)) * 10) / 10;
}

export function LookbookHotspotEditorPanel({
  collections,
  products,
  canWrite,
  darkMode,
  onNotify,
}: LookbookHotspotEditorPanelProps) {
  const [selectedCollectionKey, setSelectedCollectionKey] = useState<string>('');
  const [pins, setPins] = useState<DraftHotspotPin[]>([]);
  const [selectedPinLocalId, setSelectedPinLocalId] = useState<string | null>(null);
  const [loadingPins, setLoadingPins] = useState(false);
  const [savingPins, setSavingPins] = useState(false);
  const [draggingLocalId, setDraggingLocalId] = useState<string | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const selectedCollection = useMemo(() => {
    if (collections.length === 0) return null;
    return (
      collections.find((c) => `${c.collectionType}:${c.id}` === selectedCollectionKey) ??
      collections[0] ??
      null
    );
  }, [collections, selectedCollectionKey]);

  useEffect(() => {
    if (!selectedCollectionKey && collections.length > 0) {
      setSelectedCollectionKey(`${collections[0]!.collectionType}:${collections[0]!.id}`);
    }
  }, [collections, selectedCollectionKey]);

  const loadHotspots = useCallback(async (col: EditorialCollectionSummary | null) => {
    if (!col) {
      setPins([]);
      return;
    }
    setLoadingPins(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/lookbooks/${encodeURIComponent(col.id)}/hotspots?collectionType=${encodeURIComponent(col.collectionType)}`,
    );
    if (res.ok) {
      const list = extractList<LookbookHotspotDto>(res.data, ['hotspots', 'items', 'list']);
      const mapped = list.map((h, idx) => ({
        localId: h.id || `pin-${idx}-${Date.now()}`,
        productId: h.productId,
        skuId: h.skuId ?? null,
        pinXPct: clampPct(Number(h.pinXPct ?? 50)),
        pinYPct: clampPct(Number(h.pinYPct ?? 50)),
        label: h.labelVi ?? h.label ?? '',
        slotLabel: h.slotLabel ?? '',
      }));
      setPins(mapped);
      setSelectedPinLocalId(mapped[0]?.localId ?? null);
    } else {
      setPins([]);
      setSelectedPinLocalId(null);
    }
    setLoadingPins(false);
  }, []);

  useEffect(() => {
    void loadHotspots(selectedCollection);
  }, [loadHotspots, selectedCollection]);

  const productById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    products.forEach((p) => map.set(p.id, p));
    return map;
  }, [products]);

  const indexedPins = useMemo(
    () => pins.map((pin, idx) => ({ pin, idx })),
    [pins],
  );
  const pinsPag = usePagination(indexedPins, {
    defaultPageSize: 10,
    resetDeps: [selectedCollectionKey],
  });

  const handleCanvasClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!canWrite || draggingLocalId || !canvasRef.current) return;
    // Ignore clicks directly on pin buttons
    if ((event.target as HTMLElement).closest('[data-hotspot-pin="true"]')) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = clampPct(((event.clientX - rect.left) / rect.width) * 100);
    const yPct = clampPct(((event.clientY - rect.top) / rect.height) * 100);
    const defaultProd = products[0];
    const newLocalId = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nextPin: DraftHotspotPin = {
      localId: newLocalId,
      productId: defaultProd?.id ?? '',
      skuId: null,
      pinXPct: xPct,
      pinYPct: yPct,
      label: defaultProd?.name ?? 'Sản phẩm Lookbook',
      slotLabel: `Điểm #${pins.length + 1}`,
    };
    setPins((prev) => [...prev, nextPin]);
    setSelectedPinLocalId(newLocalId);
    const nextPage = Math.floor(pins.length / pinsPag.pageSize) + 1;
    pinsPag.setPage(nextPage);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingLocalId || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = clampPct(((event.clientX - rect.left) / rect.width) * 100);
    const yPct = clampPct(((event.clientY - rect.top) / rect.height) * 100);
    setPins((prev) =>
      prev.map((p) =>
        p.localId === draggingLocalId ? { ...p, pinXPct: xPct, pinYPct: yPct } : p,
      ),
    );
  };

  const handleSaveHotspots = async () => {
    if (!selectedCollection || !canWrite) return;
    const validPins = pins.filter((p) => p.productId.trim().length > 0);
    if (validPins.length !== pins.length) {
      onNotify({
        kind: 'error',
        title: 'THIẾU SẢN PHẨM GẮN KẾT',
        message: 'Mỗi điểm ghim Hotspot cần được gán một sản phẩm SPU hợp lệ trước khi lưu.',
      });
      return;
    }

    setSavingPins(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/lookbooks/${encodeURIComponent(selectedCollection.id)}/hotspots`,
      {
        method: 'PUT',
        body: JSON.stringify({
          collectionType: selectedCollection.collectionType,
          hotspots: validPins.map((p, idx) => ({
            productId: p.productId,
            skuId: p.skuId,
            pinXPct: p.pinXPct,
            pinYPct: p.pinYPct,
            label: p.label.trim() || null,
            labelVi: p.label.trim() || null,
            slotLabel: p.slotLabel.trim() || null,
            sortOrder: idx,
          })),
        }),
      },
    );
    setSavingPins(false);

    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'LƯU LOOKBOOK HOTSPOTS',
        message: `Đã lưu ${validPins.length} điểm ghim Shoppable cho "${selectedCollection.name}".`,
      });
      await loadHotspots(selectedCollection);
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU HOTSPOTS THẤT BẠI',
        message: res.error?.message || 'Không thể lưu tọa độ Hotspot Lookbook.',
      });
    }
  };

  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410]';

  return (
    <section data-testid="editorial-hotspots-panel" className={`rounded-3xl border p-6 ${cardCls}`}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
        <div>
          <p className={`ledger-eyebrow ${goldTextCls}`}>
            Shoppable Lookbook Hotspot Editor · PUT /api/v1/admin/lookbooks/:id/hotspots
          </p>
          <h3 className="font-editorial mt-0.5 text-2xl">
            Ghim Điểm Sản phẩm trên Ảnh Lookbook (Click / Kéo thả tọa độ %)
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedCollectionKey}
            onChange={(e) => setSelectedCollectionKey(e.target.value)}
            aria-label="Chọn bộ sưu tập Lookbook"
            className={`rounded-full border px-4 py-1.5 text-xs ${inputCls}`}
          >
            {collections.map((col) => (
              <option
                key={`${col.collectionType}:${col.id}`}
                value={`${col.collectionType}:${col.id}`}
              >
                [{col.collectionType}] {col.name}
              </option>
            ))}
          </select>

          {canWrite && selectedCollection ? (
            <button
              type="button"
              data-testid="hotspot-save-btn"
              disabled={savingPins}
              onClick={() => void handleSaveHotspots()}
              className={`rounded-full px-5 py-1.5 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
              }`}
            >
              {savingPins ? 'Đang lưu...' : `Lưu ${pins.length} Hotspot`}
            </button>
          ) : null}
        </div>
      </div>

      {!selectedCollection ? (
        <p className={`py-8 text-center text-xs ${mutedCls}`}>
          Chưa có bộ sưu tập Mùa hoặc Dịp mặc nào để gắn Hotspot.
        </p>
      ) : (
        <div className="mt-5 grid gap-6 lg:grid-cols-[1.25fr_1fr]">
          {/* Interactive Image Canvas */}
          <div>
            <p className={`mb-2 text-[11px] ${mutedCls}`}>
              Nhấn vào bất kỳ vị trí nào trên ảnh để đặt ghim mới, hoặc kéo thả ghim để căn tọa độ{' '}
              <code>(pin_x_pct, pin_y_pct)</code>.
            </p>
            <div
              ref={canvasRef}
              data-testid="hotspot-interactive-canvas"
              onClick={handleCanvasClick}
              onPointerMove={handlePointerMove}
              onPointerUp={() => setDraggingLocalId(null)}
              onPointerLeave={() => setDraggingLocalId(null)}
              className="relative aspect-[4/3] w-full cursor-crosshair select-none overflow-hidden rounded-2xl border border-[#B08A4A]/40 bg-gradient-to-br from-[#231912] via-[#3A2A1E] to-[#16100C]"
            >
              {selectedCollection.imageUrl ? (
                <img
                  src={selectedCollection.imageUrl}
                  alt={selectedCollection.name}
                  draggable={false}
                  className="pointer-events-none h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-[#EBCF8F]/75">
                  <p className="font-editorial text-2xl">{selectedCollection.name}</p>
                  <p className="mt-1 font-mono text-[11px]">
                    Chưa có ảnh Hero URL — vẫn có thể căn đặt tọa độ % trên khung tỷ lệ 4:3
                  </p>
                </div>
              )}

              {/* Draggable Hotspot Pins */}
              {pins.map((pin, idx) => {
                const isSelected = pin.localId === selectedPinLocalId;
                return (
                  <button
                    key={pin.localId}
                    type="button"
                    data-hotspot-pin="true"
                    data-testid={`hotspot-pin-${idx + 1}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setSelectedPinLocalId(pin.localId);
                      if (canWrite) setDraggingLocalId(pin.localId);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedPinLocalId(pin.localId);
                      const targetPage = Math.floor(idx / pinsPag.pageSize) + 1;
                      if (targetPage !== pinsPag.page) {
                        pinsPag.setPage(targetPage);
                      }
                    }}
                    style={{
                      left: `${pin.pinXPct}%`,
                      top: `${pin.pinYPct}%`,
                    }}
                    title={`${pin.label || 'Hotspot'} (${pin.pinXPct}%, ${pin.pinYPct}%)`}
                    className={`absolute -translate-x-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-full border-2 font-mono text-xs font-bold shadow-lg transition-transform ${
                      isSelected
                        ? 'z-20 scale-115 border-white bg-[#B08A4A] text-[#16100C] ring-4 ring-[#EBCF8F]/45'
                        : 'z-10 border-[#EBCF8F] bg-[#1C1410]/90 text-[#EBCF8F] hover:scale-105'
                    }`}
                  >
                    {idx + 1}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Inspector List */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                Danh sách Ghim ({pins.length})
              </p>
              {loadingPins ? (
                <span className={`font-mono text-[10px] ${mutedCls}`}>Đang tải...</span>
              ) : null}
            </div>

            {pins.length === 0 ? (
              <div className={`rounded-2xl border p-5 text-center text-xs ${subCardCls} ${mutedCls}`}>
                Chưa có điểm ghim nào. Nhấn trực tiếp lên khung ảnh bên trái để tạo Hotspot đầu tiên.
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="max-h-[430px] space-y-2.5 overflow-y-auto pr-1">
                  {pinsPag.paginatedItems.map(({ pin, idx }) => {
                    const isSelected = pin.localId === selectedPinLocalId;
                    const linkedProd = productById.get(pin.productId);
                    return (
                      <div
                        key={pin.localId}
                        onClick={() => setSelectedPinLocalId(pin.localId)}
                        className={`rounded-2xl border p-3.5 text-xs transition-colors ${subCardCls} ${
                          isSelected ? 'ring-2 ring-[#B08A4A]' : ''
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-bold">
                            #{idx + 1} · ({pin.pinXPct}%, {pin.pinYPct}%)
                          </span>
                          {canWrite ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPins((prev) => prev.filter((p) => p.localId !== pin.localId));
                              }}
                              className="rounded-full border border-[#8B2E2E]/45 px-2.5 py-0.5 text-[10px] text-[#8B2E2E] dark:text-rose-300"
                            >
                              Xóa
                            </button>
                          ) : null}
                        </div>

                        <div className="mt-2.5 space-y-2">
                          <label className="block text-[11px]">
                            <span className={mutedCls}>Sản phẩm SPU gắn kết *</span>
                            <select
                              disabled={!canWrite}
                              value={pin.productId}
                              onChange={(e) => {
                                const nextProdId = e.target.value;
                                const prod = productById.get(nextProdId);
                                setPins((prev) =>
                                  prev.map((row) =>
                                    row.localId === pin.localId
                                      ? {
                                          ...row,
                                          productId: nextProdId,
                                          label: row.label || prod?.name || '',
                                        }
                                      : row,
                                  ),
                                );
                              }}
                              className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 text-xs ${inputCls}`}
                            >
                              <option value="">— Chọn sản phẩm SPU —</option>
                              {products.map((prod) => (
                                <option key={prod.id} value={prod.id}>
                                  {prod.name}
                                </option>
                              ))}
                            </select>
                          </label>

                          <div className="grid grid-cols-2 gap-2">
                            <label className="text-[11px]">
                              <span className={mutedCls}>Nhãn hiển thị (Label)</span>
                              <input
                                type="text"
                                disabled={!canWrite}
                                value={pin.label}
                                onChange={(e) =>
                                  setPins((prev) =>
                                    prev.map((row) =>
                                      row.localId === pin.localId
                                        ? { ...row, label: e.target.value }
                                        : row,
                                    ),
                                  )
                                }
                                placeholder={linkedProd?.name || 'VD: Áo Khoác Lụa'}
                                className={`mt-1 w-full rounded-xl border px-2.5 py-1 text-xs ${inputCls}`}
                              />
                            </label>
                            <label className="text-[11px]">
                              <span className={mutedCls}>Nhóm phối (Slot)</span>
                              <input
                                type="text"
                                disabled={!canWrite}
                                value={pin.slotLabel}
                                onChange={(e) =>
                                  setPins((prev) =>
                                    prev.map((row) =>
                                      row.localId === pin.localId
                                        ? { ...row, slotLabel: e.target.value }
                                        : row,
                                    ),
                                  )
                                }
                                placeholder="Áo ngoài / Đầm chính"
                                className={`mt-1 w-full rounded-xl border px-2.5 py-1 text-xs ${inputCls}`}
                              />
                            </label>
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <label className="text-[10.5px]">
                              <span className={mutedCls}>Tọa độ X (0–100%)</span>
                              <input
                                type="number"
                                step="0.5"
                                min={0}
                                max={100}
                                disabled={!canWrite}
                                value={pin.pinXPct}
                                onChange={(e) =>
                                  setPins((prev) =>
                                    prev.map((row) =>
                                      row.localId === pin.localId
                                        ? { ...row, pinXPct: clampPct(Number(e.target.value)) }
                                        : row,
                                    ),
                                  )
                                }
                                className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                              />
                            </label>
                            <label className="text-[10.5px]">
                              <span className={mutedCls}>Tọa độ Y (0–100%)</span>
                              <input
                                type="number"
                                step="0.5"
                                min={0}
                                max={100}
                                disabled={!canWrite}
                                value={pin.pinYPct}
                                onChange={(e) =>
                                  setPins((prev) =>
                                    prev.map((row) =>
                                      row.localId === pin.localId
                                        ? { ...row, pinYPct: clampPct(Number(e.target.value)) }
                                        : row,
                                    ),
                                  )
                                }
                                className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                              />
                            </label>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                  <PaginationBar
                    page={pinsPag.page}
                    pageSize={pinsPag.pageSize}
                    totalItems={pinsPag.totalItems}
                    onPageChange={pinsPag.setPage}
                    onPageSizeChange={pinsPag.setPageSize}
                    pageSizeOptions={pinsPag.pageSizeOptions}
                    itemLabel="điểm ghim"
                    compact
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

// ============================================================================
// SEO 2.0 Metadata Editor Panel (Products & Collections)
// ============================================================================

export interface SeoMetadataEditorPanelProps {
  products: readonly ProductSpuDto[];
  collections: readonly EditorialCollectionSummary[];
  canWrite: boolean;
  darkMode: boolean;
  onNotify: (payload: EditorialPanelNotify) => void;
  onSaved: () => void;
}

type SeoTargetKind = 'PRODUCT' | 'OCCASION' | 'SEASON';

export function SeoMetadataEditorPanel({
  products,
  collections,
  canWrite,
  darkMode,
  onNotify,
  onSaved,
}: SeoMetadataEditorPanelProps) {
  const [kind, setKind] = useState<SeoTargetKind>('PRODUCT');
  const [selectedId, setSelectedId] = useState<string>('');
  const [seoTitle, setSeoTitle] = useState('');
  const [seoDescription, setSeoDescription] = useState('');
  const [ogImageUrl, setOgImageUrl] = useState('');
  const [saving, setSaving] = useState(false);

  const items = useMemo(() => {
    if (kind === 'PRODUCT') {
      return products.map((p) => {
        const raw = p as unknown as Record<string, unknown>;
        return {
          id: p.id,
          slug: p.slug,
          name: p.name,
          urlPath: `/san-pham/${p.slug}`,
          seoTitle: typeof raw.seoTitle === 'string' ? raw.seoTitle : '',
          seoDescription: typeof raw.seoDescription === 'string' ? raw.seoDescription : '',
          ogImageUrl: typeof raw.ogImageUrl === 'string' ? raw.ogImageUrl : '',
          fallbackDesc: p.subtitle || p.description || '',
        };
      });
    }
    const targetType =
      kind === 'OCCASION'
        ? LookbookCollectionType.OCCASION
        : LookbookCollectionType.SEASONAL;
    return collections
      .filter((c) => c.collectionType === targetType)
      .map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        urlPath: kind === 'OCCASION' ? `/dip-mac/${c.slug}` : `/bo-suu-tap?season=${c.slug}`,
        seoTitle: c.seoTitle ?? '',
        seoDescription: c.seoDescription ?? '',
        ogImageUrl: c.ogImageUrl ?? c.imageUrl ?? '',
        fallbackDesc: `Khám phá bộ sưu tập ${c.name} tại TryVibe Fashion Atelier.`,
      }));
  }, [collections, kind, products]);

  const currentItem = useMemo(
    () => items.find((it) => it.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  );

  useEffect(() => {
    if (currentItem) {
      setSelectedId(currentItem.id);
      setSeoTitle(currentItem.seoTitle);
      setSeoDescription(currentItem.seoDescription);
      setOgImageUrl(currentItem.ogImageUrl);
    }
  }, [currentItem]);

  const handleSaveSeo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!currentItem || !canWrite) return;
    setSaving(true);
    const endpoint =
      kind === 'PRODUCT'
        ? `/api/v1/admin/products/${encodeURIComponent(currentItem.id)}`
        : kind === 'OCCASION'
          ? `/api/v1/admin/occasions/${encodeURIComponent(currentItem.id)}`
          : `/api/v1/admin/seasons/${encodeURIComponent(currentItem.id)}`;

    const res = await adminFetch<unknown>(endpoint, {
      method: 'PATCH',
      body: JSON.stringify({
        seoTitle: seoTitle.trim() || null,
        seoDescription: seoDescription.trim() || null,
        ogImageUrl: ogImageUrl.trim() || null,
      }),
    });
    setSaving(false);

    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'CẬP NHẬT SEO 2.0 METADATA',
        message: `Đã lưu thẻ SEO / OpenGraph cho "${currentItem.name}".`,
      });
      onSaved();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU SEO THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật SEO metadata.',
      });
    }
  };

  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410]';

  return (
    <section data-testid="editorial-seo-panel" className={`rounded-3xl border p-6 ${cardCls}`}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
        <div>
          <p className={`ledger-eyebrow ${goldTextCls}`}>
            SEO 2.0 Metadata · OpenGraph &amp; Search Snippet Governance
          </p>
          <h3 className="font-editorial mt-0.5 text-2xl">
            Quản trị Thẻ SEO (seo_title, seo_description, og_image_url)
          </h3>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ['PRODUCT', `Sản phẩm SPU (${products.length})`],
              ['OCCASION', 'Dịp mặc'],
              ['SEASON', '6 Mùa Lookbook'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setKind(k);
                setSelectedId('');
              }}
              className={`rounded-full px-3.5 py-1.5 text-xs font-medium ${
                kind === k
                  ? darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                  : 'border border-[#B08A4A]/35'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {!currentItem ? (
        <p className={`py-8 text-center text-xs ${mutedCls}`}>
          Chưa có dữ liệu đối tượng để cấu hình SEO.
        </p>
      ) : (
        <div className="mt-5 grid gap-6 lg:grid-cols-2">
          <form onSubmit={handleSaveSeo} className="space-y-4">
            <label className="block text-xs">
              <span className={mutedCls}>Chọn đối tượng chỉnh sửa SEO</span>
              <select
                value={currentItem.id}
                onChange={(e) => setSelectedId(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
              >
                {items.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.name} ({it.urlPath})
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <div className="flex items-center justify-between">
                <span className={mutedCls}>Tiêu đề SEO (seo_title)</span>
                <span
                  className={`font-mono text-[10px] ${
                    seoTitle.length > 65 ? 'text-amber-500' : mutedCls
                  }`}
                >
                  {seoTitle.length}/60 ký tự khuyến nghị
                </span>
              </div>
              <input
                type="text"
                maxLength={200}
                disabled={!canWrite}
                value={seoTitle}
                onChange={(e) => setSeoTitle(e.target.value)}
                placeholder={`${currentItem.name} | TryVibe Fashion Atelier`}
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <div className="flex items-center justify-between">
                <span className={mutedCls}>Mô tả SEO (seo_description)</span>
                <span
                  className={`font-mono text-[10px] ${
                    seoDescription.length > 165 ? 'text-amber-500' : mutedCls
                  }`}
                >
                  {seoDescription.length}/160 ký tự khuyến nghị
                </span>
              </div>
              <textarea
                rows={3}
                maxLength={500}
                disabled={!canWrite}
                value={seoDescription}
                onChange={(e) => setSeoDescription(e.target.value)}
                placeholder={currentItem.fallbackDesc}
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={mutedCls}>Ảnh chia sẻ Mạng xã hội (og_image_url · 1200x630)</span>
              <input
                type="text"
                disabled={!canWrite}
                value={ogImageUrl}
                onChange={(e) => setOgImageUrl(e.target.value)}
                placeholder="https://..."
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            {canWrite ? (
              <button
                type="submit"
                disabled={saving}
                data-testid="seo-save-btn"
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {saving ? 'Đang lưu SEO...' : 'Lưu SEO Metadata'}
              </button>
            ) : null}
          </form>

          {/* Live Google SERP & OG Preview */}
          <div className="space-y-4">
            <div className={`rounded-2xl border p-4 ${subCardCls}`}>
              <p className={`font-mono text-[10px] uppercase ${goldTextCls}`}>
                Xem trước Kết quả Tìm kiếm (Google SERP)
              </p>
              <p className={`mt-2 font-mono text-[11px] ${mutedCls}`}>
                https://tryvibe.atelier{currentItem.urlPath}
              </p>
              <p className="mt-1 text-base font-semibold text-sky-600 dark:text-sky-300">
                {seoTitle.trim() || `${currentItem.name} | TryVibe Fashion Atelier`}
              </p>
              <p className={`mt-1 line-clamp-2 text-xs leading-relaxed ${mutedCls}`}>
                {seoDescription.trim() || currentItem.fallbackDesc}
              </p>
            </div>

            <div className={`overflow-hidden rounded-2xl border ${subCardCls}`}>
              <p className={`border-b border-[#B08A4A]/20 px-4 py-2 font-mono text-[10px] uppercase ${goldTextCls}`}>
                Xem trước Thẻ OpenGraph (Facebook / Zalo / TikTok)
              </p>
              <div className="aspect-[1200/630] w-full bg-[#1C1410]/10">
                {ogImageUrl.trim() ? (
                  <img
                    src={ogImageUrl.trim()}
                    alt="OG Preview"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className={`flex h-full items-center justify-center text-xs ${mutedCls}`}>
                    Chưa có og_image_url (sẽ tự dùng OpenGraph động của Storefront)
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// ============================================================================
// Social Product Feeds Preview & Live Health Validation Panel
// ============================================================================

export interface SocialProductFeedsHealthPanelProps {
  darkMode: boolean;
  onNotify: (payload: EditorialPanelNotify) => void;
}

interface FeedCheckState {
  status: 'IDLE' | 'CHECKING' | 'HEALTHY' | 'ERROR';
  itemCount: number | null;
  summary: string;
  previewSnippet: string;
  checkedAt: string | null;
}

const INITIAL_FEED_STATE: FeedCheckState = {
  status: 'IDLE',
  itemCount: null,
  summary: 'Chưa kiểm tra — nhấn "Kiểm tra Feed" để xác thực trực tiếp từ BFF.',
  previewSnippet: '',
  checkedAt: null,
};

export function SocialProductFeedsHealthPanel({
  darkMode,
  onNotify,
}: SocialProductFeedsHealthPanelProps) {
  const bffBase = useMemo(() => getBffBaseUrl(), []);
  const feedConfigs = useMemo(
    () =>
      [
        {
          key: 'google',
          name: 'Google Shopping XML (RSS 2.0)',
          format: 'XML',
          path: '/bff/v1/storefront/feeds/google-shopping.xml',
          url: `${bffBase}/bff/v1/storefront/feeds/google-shopping.xml`,
          spec: 'xmlns:g · g:id, g:title, g:price, g:sale_price, g:availability',
        },
        {
          key: 'meta',
          name: 'Meta Commerce Catalog (Facebook / IG)',
          format: 'CSV',
          path: '/bff/v1/storefront/feeds/meta-catalog.csv',
          url: `${bffBase}/bff/v1/storefront/feeds/meta-catalog.csv`,
          spec: 'UTF-8 CSV · id,title,description,availability,condition,price,link,image_link,brand',
        },
        {
          key: 'tiktok',
          name: 'TikTok Shop / Catalog Feed',
          format: 'JSON',
          path: '/bff/v1/storefront/feeds/tiktok-catalog.json',
          url: `${bffBase}/bff/v1/storefront/feeds/tiktok-catalog.json`,
          spec: 'JSON · { generatedAt, totalActiveProducts, currency: VND, items }',
        },
      ] as const,
    [bffBase],
  );

  const [checks, setChecks] = useState<Record<string, FeedCheckState>>({
    google: INITIAL_FEED_STATE,
    meta: INITIAL_FEED_STATE,
    tiktok: INITIAL_FEED_STATE,
  });

  const validateFeed = useCallback(async (key: 'google' | 'meta' | 'tiktok', path: string) => {
    setChecks((prev) => ({
      ...prev,
      [key]: { ...INITIAL_FEED_STATE, status: 'CHECKING', summary: 'Đang tải & kiểm định...' },
    }));

    const res = await adminFetchText(path, { timeoutMs: 12000 });
    const nowLabel = new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date());

    if (!res.ok || !res.data) {
      setChecks((prev) => ({
        ...prev,
        [key]: {
          status: 'ERROR',
          itemCount: null,
          summary: res.error?.message || `Lỗi kết nối HTTP ${res.status}`,
          previewSnippet: '',
          checkedAt: nowLabel,
        },
      }));
      return;
    }

    const raw = res.data;
    try {
      if (key === 'google') {
        const hasRss = raw.includes('<rss') && raw.includes('base.google.com/ns/1.0');
        const matches = raw.match(/<item[\s>]/g);
        const count = matches ? matches.length : 0;
        setChecks((prev) => ({
          ...prev,
          google: {
            status: hasRss ? 'HEALTHY' : 'ERROR',
            itemCount: count,
            summary: hasRss
              ? `Hợp lệ RSS 2.0 Google Merchant · ${count} sản phẩm ACTIVE.`
              : 'Thiếu thẻ <rss> hoặc namespace xmlns:g.',
            previewSnippet: raw.slice(0, 800),
            checkedAt: nowLabel,
          },
        }));
      } else if (key === 'meta') {
        const lines = raw
          .replace(/^\uFEFF/, '')
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0);
        const header = (lines[0] ?? '').toLowerCase();
        const headerValid = header.includes('id') && header.includes('title') && header.includes('price');
        const rowCount = Math.max(0, lines.length - 1);
        setChecks((prev) => ({
          ...prev,
          meta: {
            status: headerValid ? 'HEALTHY' : 'ERROR',
            itemCount: rowCount,
            summary: headerValid
              ? `Hợp lệ Meta CSV · ${rowCount} dòng sản phẩm ACTIVE.`
              : 'Thiếu cột tiêu chuẩn Meta Catalog CSV.',
            previewSnippet: lines.slice(0, 8).join('\n'),
            checkedAt: nowLabel,
          },
        }));
      } else {
        const parsed = JSON.parse(raw) as {
          totalActiveProducts?: number;
          currency?: string;
          items?: unknown[];
        };
        const itemsArr = Array.isArray(parsed.items) ? parsed.items : [];
        const count =
          typeof parsed.totalActiveProducts === 'number'
            ? parsed.totalActiveProducts
            : itemsArr.length;
        setChecks((prev) => ({
          ...prev,
          tiktok: {
            status: 'HEALTHY',
            itemCount: count,
            summary: `Hợp lệ TikTok JSON (${parsed.currency || 'VND'}) · ${count} sản phẩm ACTIVE.`,
            previewSnippet: JSON.stringify(
              {
                totalActiveProducts: count,
                currency: parsed.currency || 'VND',
                sampleItems: itemsArr.slice(0, 2),
              },
              null,
              2,
            ),
            checkedAt: nowLabel,
          },
        }));
      }
    } catch (err) {
      setChecks((prev) => ({
        ...prev,
        [key]: {
          status: 'ERROR',
          itemCount: null,
          summary: err instanceof Error ? `Lỗi phân tích dữ liệu: ${err.message}` : 'Dữ liệu không hợp lệ',
          previewSnippet: raw.slice(0, 400),
          checkedAt: nowLabel,
        },
      }));
    }
  }, []);

  const handleValidateAll = () => {
    feedConfigs.forEach((f) => {
      void validateFeed(f.key, f.path);
    });
  };

  const handleCopyUrl = async (url: string, label: string) => {
    try {
      await navigator.clipboard.writeText(url);
      onNotify({
        kind: 'success',
        title: `ĐÃ SAO CHÉP URL ${label}`,
        message: url,
      });
    } catch {
      onNotify({ kind: 'info', title: label, message: url });
    }
  };

  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';

  return (
    <section data-testid="editorial-feeds-panel" className={`rounded-3xl border p-6 ${cardCls}`}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
        <div>
          <p className={`ledger-eyebrow ${goldTextCls}`}>
            Social Commerce Product Feeds · Live Flash Sale &amp; Stock Merged
          </p>
          <h3 className="font-editorial mt-0.5 text-2xl">
            Nguồn cấp Sản phẩm Google Shopping, Meta &amp; TikTok Catalog
          </h3>
        </div>
        <button
          type="button"
          data-testid="feeds-validate-all-btn"
          onClick={handleValidateAll}
          className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] ${
            darkMode
              ? 'bg-[#EBCF8F] text-[#1C1410]'
              : 'bg-[#1C1410] text-[#EBCF8F]'
          }`}
        >
          Kiểm tra Sức khỏe cả 3 Feed
        </button>
      </div>

      <div className="mt-5 space-y-4">
        {feedConfigs.map((feed) => {
          const st = checks[feed.key] ?? INITIAL_FEED_STATE;
          return (
            <article key={feed.key} className={`rounded-2xl border p-4 ${subCardCls}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] font-bold text-[#EBCF8F]">
                      {feed.format}
                    </span>
                    <h4 className="font-semibold">{feed.name}</h4>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                        st.status === 'HEALTHY'
                          ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-500'
                          : st.status === 'ERROR'
                            ? 'border-rose-500/45 bg-rose-500/15 text-rose-500'
                            : 'border-[#B08A4A]/40 text-[#B08A4A]'
                      }`}
                    >
                      {st.status === 'HEALTHY'
                        ? `✓ HEALTHY (${st.itemCount ?? 0} SP)`
                        : st.status === 'CHECKING'
                          ? 'ĐANG KIỂM TRA...'
                          : st.status === 'ERROR'
                            ? '✕ LỖI FEED'
                            : 'SẴN SÀNG'}
                    </span>
                  </div>
                  <p className={`mt-1 font-mono text-[10.5px] ${mutedCls}`}>{feed.spec}</p>
                  <p className="mt-1.5 break-all font-mono text-[11px] text-[#8A672C] dark:text-[#EBCF8F]">
                    {feed.url}
                  </p>
                  <p className={`mt-1 text-xs ${mutedCls}`}>
                    {st.summary}
                    {st.checkedAt ? ` · Kiểm tra lúc ${st.checkedAt}` : ''}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl(feed.url, feed.format)}
                    className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px]"
                  >
                    Sao chép URL
                  </button>
                  <a
                    href={feed.url}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px]"
                  >
                    Mở Preview ↗
                  </a>
                  <button
                    type="button"
                    onClick={() => void validateFeed(feed.key, feed.path)}
                    className={`rounded-full px-3.5 py-1 text-[11px] font-medium ${
                      darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    Kiểm tra Feed
                  </button>
                </div>
              </div>

              {st.previewSnippet ? (
                <pre className="mt-3 max-h-44 overflow-auto rounded-xl bg-[#16100C] p-3 font-mono text-[10.5px] text-[#EBCF8F]">
                  {st.previewSnippet}
                </pre>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

export {
  EditorialArticlesPublisherPanel,
  SocialPostKitStationPanel,
  type EditorialArticlesPublisherPanelProps,
  type SocialPostKitStationPanelProps,
} from './editorial/EditorialArticlesAndSocialPanels';
