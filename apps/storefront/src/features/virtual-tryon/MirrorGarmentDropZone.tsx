'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GarmentLayerCategory,
  type CatalogSuggestionItem,
  type ParsedGarmentLayer,
} from '@atelier/contracts';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  cleanAndNormalizeCustomGarmentImage,
  extractDroppedOrPastedImageSource,
} from './lib/outfitCollage';
import {
  parseTryVibeGarmentDragData,
  parseMultilayerGarment,
  type TryOnDragGarmentPayload,
} from './vton';

export interface MirrorGarmentDropZoneProps {
  /** Called when a TryVibe product card (`application/x-tryvibe-garment`) is dropped directly */
  onGarmentPayloadDrop?: (payload: TryOnDragGarmentPayload) => void;
  /** Called when user clicks 1-click Try-On on a suggested catalog item from multilayer parsing */
  onSelectCatalogSuggestion?: (
    suggestion: CatalogSuggestionItem,
    layer: ParsedGarmentLayer,
  ) => void;
  /** Optional guest session headers for BFF parse-multilayer endpoint */
  headers?: Record<string, string>;
  /** Compact inline layout (for sidebar) vs airy full panel */
  compact?: boolean;
  /** Listen to window `paste` (`Ctrl+V`) events automatically when active */
  enableGlobalPaste?: boolean;
  /** Optional trigger to open `CameraGarmentScannerOverlay` (`📷 Quét áo thật qua Cam`) */
  onOpenCameraScanner?: () => void;
}

const LAYER_CATEGORY_VI: Record<string, string> = {
  [GarmentLayerCategory.UPPER]: 'Áo Nam',
  [GarmentLayerCategory.LOWER]: 'Quần Nam',
  [GarmentLayerCategory.OVERALL]: 'Set phối',
  [GarmentLayerCategory.OUTERWEAR]: 'Khoác ngoài',
  [GarmentLayerCategory.AO_DAI]: 'Áo Khoác Dài Nam',
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể đọc dữ liệu ảnh trang phục.'));
      }
    };
    reader.onerror = () => reject(new Error('Lỗi khi đọc tệp ảnh trang phục.'));
    reader.readAsDataURL(file);
  });
}

/**
 * Anywear-inspired translucent garment drop & paste zone (`video1.mp4` 00:00–00:07).
 * Accepts:
 *  1. Dragged TryVibe product/lookbook cards (`application/x-tryvibe-garment`)
 *  2. Local image file drops (JPEG/PNG/WebP <= 10MB)
 *  3. Clipboard `Ctrl+V` paste (`onPaste`)
 *
 * Calls `POST /bff/v1/storefront/tryon/garment/parse-multilayer` (offline SegFormer ONNX)
 * to extract discrete garment layers (`[Áo Nam]`, `[Quần Nam]`, `[Khoác ngoài]`, `[Set phối]`)
 * with `dominantColorHex` swatches and up to 3 in-stock TryVibe catalog matches.
 */
export function MirrorGarmentDropZone({
  onGarmentPayloadDrop,
  onSelectCatalogSuggestion,
  headers,
  compact = true,
  enableGlobalPaste = false,
  onOpenCameraScanner,
}: MirrorGarmentDropZoneProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [backendLabel, setBackendLabel] = useState<string | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [layers, setLayers] = useState<ParsedGarmentLayer[]>([]);
  const [activeLayerId, setActiveLayerId] = useState<string | null>(null);
  const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const analyzeCustomGarmentSource = useCallback(
    async (input: {
      file?: File;
      imageUrl?: string;
      suggestedName?: string;
    }) => {
      setErrorMsg(null);
      if (input.file) {
        if (input.file.size <= 0) {
          setErrorMsg('Tệp ảnh rỗng — vui lòng chọn ảnh trang phục hợp lệ.');
          return;
        }
        if (input.file.size > MAX_IMAGE_BYTES) {
          setErrorMsg('Ảnh vượt quá 10MB — vui lòng chọn ảnh nhẹ hơn.');
          return;
        }
        if (!input.file.type.startsWith('image/')) {
          setErrorMsg('Chỉ hỗ trợ định dạng ảnh JPEG, PNG hoặc WebP.');
          return;
        }
      }

      setParsing(true);
      try {
        const customPayload = await cleanAndNormalizeCustomGarmentImage(
          {
            file: input.file,
            imageUrl: input.imageUrl,
            suggestedName: input.suggestedName,
          },
          headers,
        );
        setPreviewDataUrl(
          customPayload.garmentRgbaDataUrl ?? customPayload.imageUrl,
        );
        // Immediately set & try the cleaned custom garment image in the mirror
        onGarmentPayloadDrop?.(customPayload);

        const parseReq = customPayload.imageUrl.startsWith('data:image/')
          ? { imageDataUrl: customPayload.imageUrl, maxSuggestions: 3 }
          : {
              imageUrl: customPayload.imageUrl,
              maxSuggestions: 3,
            };
        const parsed = await parseMultilayerGarment(parseReq, headers);

        if (!parsed.ok || parsed.layers.length === 0) {
          setLayers([]);
          setActiveLayerId(null);
          return;
        }

        setLayers(parsed.layers);
        setActiveLayerId(parsed.layers[0]?.layerId ?? null);
        setBackendLabel(parsed.backend);
        setLatencyMs(parsed.latencyMs);
      } catch (err) {
        if (input.file) {
          try {
            const fallbackDataUrl = await readFileAsDataUrl(input.file);
            setPreviewDataUrl(fallbackDataUrl);
          } catch {
            // Ignore preview read fallback error
          }
        }
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Không thể nạp ảnh trang phục lúc này.',
        );
      } finally {
        setParsing(false);
      }
    },
    [headers, onGarmentPayloadDrop],
  );

  const handleTransferSource = useCallback(
    (transfer: DataTransfer | null | undefined) => {
      const extracted = extractDroppedOrPastedImageSource(transfer);
      if (!extracted) return false;
      void analyzeCustomGarmentSource(extracted);
      return true;
    },
    [analyzeCustomGarmentSource],
  );

  // Optional global Ctrl+V paste handler when modal is active
  useEffect(() => {
    if (!enableGlobalPaste || typeof window === 'undefined') return undefined;
    const onWindowPaste = (event: ClipboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      if (handleTransferSource(event.clipboardData)) {
        event.preventDefault();
      }
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [enableGlobalPaste, handleTransferSource]);

  const activeLayer =
    layers.find((l) => l.layerId === activeLayerId) ?? layers[0] ?? null;

  return (
    <div
      data-testid="mirror-garment-dropzone"
      tabIndex={0}
      onPaste={(event) => {
        if (handleTransferSource(event.clipboardData)) {
          event.preventDefault();
        }
      }}
      onDragEnter={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragActive(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragActive(true);
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragActive(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragActive(false);

        const tryvibePayload = parseTryVibeGarmentDragData(event.dataTransfer);
        if (tryvibePayload) {
          setErrorMsg(null);
          onGarmentPayloadDrop?.(tryvibePayload);
          return;
        }

        handleTransferSource(event.dataTransfer);
      }}
      className={`rounded-xl border transition-all outline-none focus-visible:ring-1 focus-visible:ring-[#FFFFFF] ${
        dragActive
          ? 'border-[#FFFFFF] bg-[#27272A]/95 shadow-[0_0_24px_rgba(255,255,255,0.2)]'
          : 'border-dashed border-[#FFFFFF]/45 bg-[#111214]/80 hover:border-[#FFFFFF]/70'
      } ${compact ? 'px-3 py-2' : 'p-3.5'}`}
    >
      <input
        ref={fileInputRef}
        type="file"
        data-testid="mirror-garment-file-input"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked) {
            void analyzeCustomGarmentSource({ file: picked });
          }
        }}
      />

      {/* Compact prompt header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#FFFFFF]/45 bg-[#18181B] text-[11px] text-[#FFFFFF]"
          >
            {parsing ? (
              <span className="h-3 w-3 animate-spin rounded-full border border-[#FFFFFF]/35 border-t-[#FFFFFF]" />
            ) : (
              '✦'
            )}
          </span>
          <div className="min-w-0">
            <p className="truncate text-[10.5px] font-medium text-[#FFFFFF]">
              {parsing
                ? 'Đang tách lớp trang phục thông minh bằng AI...'
                : 'Kéo thả ảnh trang phục hoặc dán Ctrl+V'}
            </p>
            <p className="truncate text-[9.5px] text-[#E5E5E5]/68">
              Nhận thẻ sản phẩm TryVibe hoặc ảnh phối đồ đa lớp
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {layers.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setLayers([]);
                setActiveLayerId(null);
                setPreviewDataUrl(null);
                setErrorMsg(null);
              }}
              className="cursor-pointer rounded-full border border-[#FFFFFF]/35 px-2 py-0.5 text-[9.5px] text-[#E5E5E5]/75 hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
            >
              Xóa
            </button>
          ) : null}
          {onOpenCameraScanner ? (
            <button
              type="button"
              data-testid="mirror-garment-camera-scan-btn"
              disabled={parsing}
              onClick={onOpenCameraScanner}
              title="Giơ phẳng áo hoặc quần thật trước Camera để AI tự động tách nền & mặc thử"
              className="cursor-pointer rounded-full border border-[#FFFFFF]/65 bg-[#27272A] px-2.5 py-0.5 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111] disabled:opacity-50"
            >
              📷 Quét qua Cam
            </button>
          ) : null}
          <button
            type="button"
            data-testid="mirror-garment-browse-btn"
            disabled={parsing}
            onClick={() => fileInputRef.current?.click()}
            className="cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#18181B] px-2.5 py-0.5 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111] disabled:opacity-50"
          >
            Chọn ảnh
          </button>
        </div>
      </div>

      {errorMsg ? (
        <p
          role="alert"
          data-testid="mirror-garment-dropzone-error"
          className="mt-2 rounded-lg border border-[#C81E1E]/55 bg-[#C81E1E]/18 px-2.5 py-1.5 text-[10px] leading-snug text-[#E5E5E5]"
        >
          {errorMsg}
        </p>
      ) : null}

      {/* Parsed Multilayer Chips + Dominant Color Swatch + Up to 3 In-Stock TryVibe Matches */}
      {layers.length > 0 ? (
        <div
          data-testid="mirror-garment-parsed-layers"
          className="mt-2.5 space-y-2 border-t border-[#FFFFFF]/22 pt-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {layers.map((layer) => {
                const selected = layer.layerId === activeLayer?.layerId;
                const chipLabel =
                  LAYER_CATEGORY_VI[layer.category] ?? layer.label ?? layer.category;
                return (
                  <button
                    key={layer.layerId}
                    type="button"
                    data-testid={`parsed-layer-chip-${layer.category.toLowerCase()}`}
                    aria-pressed={selected}
                    onClick={() => setActiveLayerId(layer.layerId)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-medium transition-colors ${
                      selected
                        ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                        : 'border-[#FFFFFF]/40 bg-[#18181B] text-[#E5E5E5] hover:border-[#FFFFFF]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 rounded-full border border-black/30"
                      style={{ backgroundColor: layer.dominantColorHex }}
                    />
                    <span>[{chipLabel}]</span>
                    <span className="font-mono text-[9px] opacity-80">
                      {Math.round(layer.confidence * 100)}%
                    </span>
                  </button>
                );
              })}
            </div>

            {backendLabel ? (
              <span className="font-mono text-[9px] text-[#E5E5E5]/65">
                {backendLabel}
                {typeof latencyMs === 'number' && latencyMs > 0
                  ? ` · ${Math.round(latencyMs)}ms`
                  : ''}
              </span>
            ) : null}
          </div>

          {activeLayer ? (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                {activeLayer.cropDataUrl || previewDataUrl ? (
                  <img
                    src={activeLayer.cropDataUrl || previewDataUrl || ''}
                    alt={activeLayer.label}
                    className="h-10 w-8 shrink-0 rounded-md border border-[#FFFFFF]/40 object-cover"
                  />
                ) : null}
                <div className="min-w-0 flex-1 text-[10px] text-[#E5E5E5]/85">
                  <p className="truncate font-medium text-[#FFFFFF]">
                    Gợi ý tương đồng còn hàng TryVibe ({activeLayer.label})
                  </p>
                  <p className="font-mono text-[9px] text-[#FFFFFF]/80">
                    Sắc chủ đạo {activeLayer.dominantColorHex} · phủ{' '}
                    {Math.round(activeLayer.coverageRatio * 100)}%
                  </p>
                </div>
              </div>

              {activeLayer.suggestedCatalogProducts.length > 0 ? (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                  {activeLayer.suggestedCatalogProducts.slice(0, 3).map((item) => (
                    <div
                      key={`${activeLayer.layerId}-${item.spuId}`}
                      data-testid={`parsed-suggestion-${item.slug}`}
                      className="flex items-center gap-2 rounded-lg border border-[#FFFFFF]/30 bg-[#18181B] p-1.5"
                    >
                      <img
                        src={normalizeMediaUrl(item.imageUrl) ?? item.imageUrl}
                        alt={item.title}
                        className="h-11 w-8 shrink-0 rounded bg-[#F5F5F5] object-cover"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[10px] font-medium text-[#FFFFFF]">
                          {item.title}
                        </p>
                        <p className="font-mono text-[9px] text-[#FFFFFF]">
                          {FORMAT_VND(item.priceVnd)}
                        </p>
                        <button
                          type="button"
                          disabled={!item.inStock}
                          onClick={() =>
                            onSelectCatalogSuggestion?.(item, activeLayer)
                          }
                          className="mt-0.5 cursor-pointer rounded-full bg-[#FFFFFF] px-2 py-0.5 text-[9px] font-semibold text-[#111111] transition-colors hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {item.inStock ? '+ Thử ngay' : 'Hết hàng'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-[10px] text-[#E5E5E5]/70">
                  Chọn trực tiếp mẫu tương ứng trong Tủ đồ Atelier bên dưới để ướm thử.
                </p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
