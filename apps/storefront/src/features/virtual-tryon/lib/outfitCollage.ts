'use client';

import {
  TryOnGarmentCategory,
  resolveYaMeTryOnCategory,
} from '@atelier/contracts';
import { scanPhysicalGarment } from '../vton/tryOnSynthesisClient';
import type {
  TryOnDragGarmentPayload,
  TryOnGarmentSlot,
  TryOnSynthesisGarmentInput,
} from '../vton/types';

export const OUTFIT_SHEET_WIDTH = 768 as const;
export const OUTFIT_SHEET_HEIGHT = 1024 as const;
export const CUSTOM_GARMENT_ID_PREFIX = 'custom-garment-' as const;

const MAX_CUSTOM_GARMENT_BYTES = 10 * 1024 * 1024;
const MAX_OUTFIT_COLLAGE_CACHE = 12;

export interface OutfitCollageResult {
  blob: Blob;
  dataUrl: string;
  width: typeof OUTFIT_SHEET_WIDTH;
  height: typeof OUTFIT_SHEET_HEIGHT;
  isMultiGarment: boolean;
  pieceCount: number;
  signature: string;
  summaryTitle: string;
  combinedPrompt: string;
  effectiveSlot: TryOnGarmentSlot;
}

interface DrawBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface LoadedGarmentDrawable {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

const OUTFIT_COLLAGE_CACHE = new Map<string, OutfitCollageResult>();

function putOutfitCollageCache(key: string, value: OutfitCollageResult): void {
  if (OUTFIT_COLLAGE_CACHE.has(key)) {
    OUTFIT_COLLAGE_CACHE.delete(key);
  } else if (OUTFIT_COLLAGE_CACHE.size >= MAX_OUTFIT_COLLAGE_CACHE) {
    const oldest = OUTFIT_COLLAGE_CACHE.keys().next().value;
    if (oldest !== undefined) {
      OUTFIT_COLLAGE_CACHE.delete(oldest);
    }
  }
  OUTFIT_COLLAGE_CACHE.set(key, value);
}

export function isCustomGarmentProductId(
  productId: string | null | undefined,
): boolean {
  return Boolean(productId && productId.startsWith(CUSTOM_GARMENT_ID_PREFIX));
}

export function buildOutfitSignature(
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>,
): string {
  if (garments.length === 0) return '';
  return garments
    .map(
      (g) =>
        `${g.slot}:${g.productId}:${g.variantId}:${g.garmentRgbaDataUrl ?? g.garmentImageUrl}:${g.colorName ?? ''}`,
    )
    .join('||');
}

function describePieceForPrompt(g: TryOnSynthesisGarmentInput): string {
  const color =
    g.colorName &&
    g.colorName.trim().length > 0 &&
    g.colorName.trim().toLowerCase() !== 'nguyên bản'
      ? `${g.colorName.trim()} `
      : '';
  const label = g.name.trim() || 'atelier garment';
  return `${color}${label}`;
}

/**
 * Builds a holistic multi-layer English prompt so Decart / fal Lucy Realtime VTON
 * transfers all pieces shown on the 768x1024 studio Outfit Sheet in a single pass.
 */
export function buildOutfitCollagePrompt(
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>,
): string {
  if (garments.length === 0) {
    return 'Keep the person wearing their outfit naturally with realistic studio lighting, preserving face, hair, hands and room background.';
  }

  if (garments.length === 1) {
    const single = garments[0]!;
    const desc = describePieceForPrompt(single);
    if (single.slot === 'onePiece') {
      return `Put on this ${desc} coordinated menswear set from the reference image with natural fabric drape and tailored fit, preserving face, hair, hands and room background.`;
    }
    if (single.slot === 'lower') {
      return `Put on these ${desc} bottoms from the reference image with realistic tailoring and folds, preserving face, upper top, hands and room background.`;
    }
    if (single.slot === 'outerwear') {
      return `Layer this ${desc} outerwear jacket from the reference image naturally over shoulders and arms, preserving face, hair, hands and room background.`;
    }
    return `Put on this ${desc} top from the reference image with natural sleeve drape and exact neckline, preserving face, hair, hands and room background.`;
  }

  const upper = garments.find((g) => g.slot === 'upper');
  const onePiece = garments.find((g) => g.slot === 'onePiece');
  const outerwear = garments.find((g) => g.slot === 'outerwear');
  const lower = garments.find((g) => g.slot === 'lower');

  if ((upper || onePiece) && outerwear && lower) {
    const innerDesc = describePieceForPrompt((upper ?? onePiece)!);
    const outerDesc = describePieceForPrompt(outerwear);
    const lowerDesc = describePieceForPrompt(lower);
    return `Put on this complete 3-piece outfit from the reference studio outfit sheet: wear the ${innerDesc} inner top underneath the layered ${outerDesc} outerwear on the upper body, paired with the ${lowerDesc} bottoms on the lower body, preserving face, hair, hands and room background.`;
  }

  if ((upper || onePiece) && outerwear) {
    const innerDesc = describePieceForPrompt((upper ?? onePiece)!);
    const outerDesc = describePieceForPrompt(outerwear);
    if (onePiece && !upper) {
      return `Put on both pieces from the reference studio outfit sheet together: wear the ${innerDesc} menswear set layered with the ${outerDesc} outerwear naturally over the shoulders and arms, preserving face, hair, hands and room background.`;
    }
    return `Put on both upper-body layers from the reference studio outfit sheet together: wear the ${innerDesc} inner top underneath the ${outerDesc} outerwear layered naturally over shoulders and arms, preserving face, hair, hands and room background.`;
  }

  if ((upper || outerwear || onePiece) && lower) {
    const topPiece = (upper ?? outerwear ?? onePiece)!;
    const topDesc = describePieceForPrompt(topPiece);
    const lowerDesc = describePieceForPrompt(lower);
    return `Put on this complete 2-piece outfit from the reference studio outfit sheet: wear the ${topDesc} on the upper body and the ${lowerDesc} bottoms on the lower body with natural tailoring and fabric drape, preserving face, hair, hands and room background.`;
  }

  const joined = garments.map(describePieceForPrompt).join(' and ');
  return `Put on the complete coordinated outfit (${joined}) from the reference studio outfit sheet with realistic multi-layer fabric drape, preserving face, hair, hands and room background.`;
}

function loadHtmlImageFromUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!url.startsWith('data:') && !url.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(new Error('Không thể tải ảnh trang phục để ghép Outfit Sheet.'));
    img.src = url;
  });
}

async function decodeBlobToDrawable(blob: Blob): Promise<LoadedGarmentDrawable> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => {
        try {
          bitmap.close();
        } catch {
          // Ignore bitmap close errors
        }
      },
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await loadHtmlImageFromUrl(objectUrl);
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

async function fetchGarmentDrawable(
  imageUrl: string,
): Promise<LoadedGarmentDrawable> {
  const trimmed = imageUrl.trim();
  if (!trimmed) {
    throw new Error('Thiếu đường dẫn ảnh trang phục.');
  }

  let blob: Blob;
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    const resp = await fetch(trimmed);
    blob = await resp.blob();
  } else {
    const resp = await fetch(trimmed, {
      mode: 'cors',
      credentials: trimmed.startsWith('/') ? 'same-origin' : 'omit',
    });
    if (!resp.ok) {
      throw new Error(`Không thể nạp ảnh trang phục (HTTP ${resp.status}).`);
    }
    blob = await resp.blob();
  }

  return decodeBlobToDrawable(blob);
}

function drawContainedInStudioBox(
  ctx: CanvasRenderingContext2D,
  drawable: LoadedGarmentDrawable,
  box: DrawBox,
): void {
  if (drawable.width <= 0 || drawable.height <= 0) return;
  const scale = Math.min(box.w / drawable.width, box.h / drawable.height);
  const drawW = Math.max(1, Math.round(drawable.width * scale));
  const drawH = Math.max(1, Math.round(drawable.height * scale));
  const drawX = Math.round(box.x + (box.w - drawW) * 0.5);
  const drawY = Math.round(box.y + (box.h - drawH) * 0.5);
  ctx.drawImage(drawable.source, drawX, drawY, drawW, drawH);
}

function resolveEffectiveOutfitSlot(
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>,
): TryOnGarmentSlot {
  if (garments.some((g) => g.slot === 'onePiece')) return 'onePiece';
  const hasLower = garments.some((g) => g.slot === 'lower');
  const hasUpperLike = garments.some(
    (g) => g.slot === 'upper' || g.slot === 'outerwear',
  );
  if (hasLower && hasUpperLike) return 'onePiece';
  if (hasLower) return 'lower';
  if (garments.some((g) => g.slot === 'outerwear') && !garments.some((g) => g.slot === 'upper')) {
    return 'outerwear';
  }
  return 'upper';
}

/**
 * Dynamically composites all active garments (`upper + lower`, `upper + outerwear`,
 * or all 3 `upper + outerwear + lower`) onto a clean `768x1024` `#FFFFFF` studio
 * `Outfit Sheet` canvas, anatomically arranged with upper/outerwear on the upper zone
 * and lower garments below so WebRTC Live Video transfers multi-piece outfits in one pass.
 */
export async function buildOutfitCollageSheet(
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>,
): Promise<OutfitCollageResult> {
  const validGarments = garments.filter(
    (g) => Boolean(g.garmentImageUrl && g.garmentImageUrl.trim().length > 0),
  );
  if (validGarments.length === 0) {
    throw new Error('Chưa có ảnh trang phục hợp lệ để ghép Outfit Sheet.');
  }

  const signature = buildOutfitSignature(validGarments);
  const cached = OUTFIT_COLLAGE_CACHE.get(signature);
  if (cached) {
    return cached;
  }

  if (typeof document === 'undefined') {
    throw new Error('Outfit Sheet canvas chỉ khả dụng trên trình duyệt.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = OUTFIT_SHEET_WIDTH;
  canvas.height = OUTFIT_SHEET_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Không thể khởi tạo khung vẽ Studio Outfit Sheet.');
  }

  // Crisp #FFFFFF studio background so diffusion models cleanly segment every piece
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, OUTFIT_SHEET_WIDTH, OUTFIT_SHEET_HEIGHT);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const upperItem =
    validGarments.find((g) => g.slot === 'upper') ??
    validGarments.find((g) => g.slot === 'onePiece') ??
    null;
  const outerwearItem =
    validGarments.find(
      (g) => g.slot === 'outerwear' && g !== upperItem,
    ) ?? null;
  const lowerItem =
    validGarments.find(
      (g) => g.slot === 'lower' && g !== upperItem && g !== outerwearItem,
    ) ?? null;

  const assignments: Array<{ item: TryOnSynthesisGarmentInput; box: DrawBox }> = [];

  if (validGarments.length === 1) {
    assignments.push({
      item: validGarments[0]!,
      box: { x: 48, y: 48, w: 672, h: 928 },
    });
  } else if (upperItem && outerwearItem && lowerItem) {
    // 3-piece anatomical layout: inner top + outerwear on upper zone, bottoms centered below
    assignments.push(
      { item: upperItem, box: { x: 28, y: 28, w: 344, h: 468 } },
      { item: outerwearItem, box: { x: 396, y: 28, w: 344, h: 468 } },
      { item: lowerItem, box: { x: 134, y: 516, w: 500, h: 480 } },
    );
  } else if (upperItem && outerwearItem && !lowerItem) {
    // 2-piece upper layering (inner top + outerwear side-by-side on studio sheet)
    assignments.push(
      { item: upperItem, box: { x: 28, y: 92, w: 344, h: 840 } },
      { item: outerwearItem, box: { x: 396, y: 92, w: 344, h: 840 } },
    );
  } else if ((upperItem || outerwearItem) && lowerItem) {
    // 2-piece top + bottom vertical anatomical layout
    const topPiece = (upperItem ?? outerwearItem)!;
    assignments.push(
      { item: topPiece, box: { x: 114, y: 28, w: 540, h: 468 } },
      { item: lowerItem, box: { x: 134, y: 516, w: 500, h: 480 } },
    );
  } else {
    // Generic fallback for any 2–3 garments
    const slice = validGarments.slice(0, 3);
    if (slice.length === 2) {
      assignments.push(
        { item: slice[0]!, box: { x: 114, y: 28, w: 540, h: 468 } },
        { item: slice[1]!, box: { x: 114, y: 516, w: 540, h: 480 } },
      );
    } else {
      assignments.push(
        { item: slice[0]!, box: { x: 28, y: 28, w: 344, h: 468 } },
        { item: slice[1]!, box: { x: 396, y: 28, w: 344, h: 468 } },
        { item: slice[2]!, box: { x: 134, y: 516, w: 500, h: 480 } },
      );
    }
  }

  const loadedResults = await Promise.allSettled(
    assignments.map(async ({ item, box }) => {
      const drawable = await fetchGarmentDrawable(item.garmentImageUrl);
      return { drawable, box };
    }),
  );

  let drawnCount = 0;
  for (const entry of loadedResults) {
    if (entry.status === 'fulfilled') {
      try {
        drawContainedInStudioBox(ctx, entry.value.drawable, entry.value.box);
        drawnCount += 1;
      } finally {
        entry.value.drawable.cleanup();
      }
    }
  }

  if (drawnCount === 0) {
    throw new Error('Không thể dựng ảnh trang phục lên Studio Outfit Sheet.');
  }

  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  const outBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b && b.size > 0) {
          resolve(b);
        } else {
          reject(new Error('Không thể đóng gói ảnh Outfit Sheet.'));
        }
      },
      'image/jpeg',
      0.92,
    );
  });

  const summaryTitle =
    validGarments.length > 1
      ? `Bộ phối ${validGarments.length} món (${validGarments.map((g) => g.name).join(' + ')})`
      : validGarments[0]!.name;

  const result: OutfitCollageResult = {
    blob: outBlob,
    dataUrl,
    width: OUTFIT_SHEET_WIDTH,
    height: OUTFIT_SHEET_HEIGHT,
    isMultiGarment: validGarments.length > 1,
    pieceCount: validGarments.length,
    signature,
    summaryTitle,
    combinedPrompt: buildOutfitCollagePrompt(validGarments),
    effectiveSlot: resolveEffectiveOutfitSlot(validGarments),
  };

  putOutfitCollageCache(signature, result);
  return result;
}

// ============================================================================
// C1-c: Drag & Drop / Paste / Upload Any Custom Product Image Helpers
// ============================================================================

export interface ExtractedCustomImageInput {
  file?: File;
  imageUrl?: string;
  suggestedName: string;
}

function unescapeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function isAllowedImageUrlCandidate(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('data:image/')) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return false;
}

function deriveNameFromUrl(url: string): string {
  if (url.startsWith('data:image/')) {
    return 'Ảnh trang phục tùy chọn';
  }
  try {
    const parsed = new URL(url, 'https://tryvibe.local');
    const lastSeg = decodeURIComponent(
      parsed.pathname.split('/').filter(Boolean).pop() ?? '',
    );
    const cleaned = lastSeg
      .replace(/\.(jpe?g|png|webp|avif|gif)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.slice(0, 48);
    }
  } catch {
    // Ignore URL parse error
  }
  return 'Ảnh trang phục vừa thả';
}

/**
 * Extracts an image File or image URL (`text/html` `<img src>`, `text/uri-list`,
 * or `text/plain` image link) from a DragEvent `dataTransfer` or ClipboardEvent `clipboardData`.
 */
export function extractDroppedOrPastedImageSource(
  transfer: DataTransfer | null | undefined,
): ExtractedCustomImageInput | null {
  if (!transfer) return null;

  // 1. Direct image File (drag-drop from OS or file clipboard)
  if (transfer.files && transfer.files.length > 0) {
    for (let i = 0; i < transfer.files.length; i += 1) {
      const f = transfer.files[i];
      if (f && f.type.startsWith('image/')) {
        const cleanName = f.name
          .replace(/\.(jpe?g|png|webp|avif|gif)$/i, '')
          .replace(/[-_]+/g, ' ')
          .trim();
        return {
          file: f,
          suggestedName: cleanName.slice(0, 48) || 'Ảnh trang phục tải lên',
        };
      }
    }
  }

  // 2. Clipboard DataTransferItemList file items (e.g. screenshot / Copy Image -> Ctrl+V)
  if (transfer.items && transfer.items.length > 0) {
    for (let i = 0; i < transfer.items.length; i += 1) {
      const item = transfer.items[i];
      if (item && item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) {
          const cleanName = f.name
            .replace(/\.(jpe?g|png|webp|avif|gif)$/i, '')
            .replace(/[-_]+/g, ' ')
            .trim();
          return {
            file: f,
            suggestedName: cleanName.slice(0, 48) || 'Ảnh trang phục vừa dán',
          };
        }
      }
    }
  }

  // 3. HTML snippet `<img src="..." alt="...">` dragged from another browser tab (Pinterest, Uniqlo, Lookbook)
  try {
    const html = transfer.getData('text/html');
    if (html) {
      const srcMatch = /<img[^>]+src=["']([^"']+)["']/i.exec(html);
      if (srcMatch?.[1]) {
        const candidateUrl = unescapeHtmlEntities(srcMatch[1].trim());
        if (isAllowedImageUrlCandidate(candidateUrl)) {
          const altMatch = /<img[^>]+alt=["']([^"']+)["']/i.exec(html);
          const altText = altMatch?.[1]
            ? unescapeHtmlEntities(altMatch[1].trim()).slice(0, 48)
            : '';
          return {
            imageUrl: candidateUrl,
            suggestedName: altText || deriveNameFromUrl(candidateUrl),
          };
        }
      }
    }
  } catch {
    // Ignore restricted getData access
  }

  // 4. Standard `text/uri-list` dragged image link
  try {
    const uriList = transfer.getData('text/uri-list');
    if (uriList) {
      const firstUri = uriList
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith('#'));
      if (firstUri && isAllowedImageUrlCandidate(firstUri)) {
        return {
          imageUrl: firstUri,
          suggestedName: deriveNameFromUrl(firstUri),
        };
      }
    }
  } catch {
    // Ignore restricted getData access
  }

  // 5. Plain text image URL (`Ctrl+V` or dragged URL string)
  try {
    const plain = transfer.getData('text/plain')?.trim();
    if (
      plain &&
      !/\s/.test(plain) &&
      (plain.startsWith('data:image/') ||
        (/\.(jpe?g|png|webp|avif)(\?.*)?$/i.test(plain) &&
          isAllowedImageUrlCandidate(plain)) ||
        (/^https?:\/\/[^\s]+(image|img|photo|media|pinimg|uniqlo|cdn)/i.test(
          plain,
        ) &&
          isAllowedImageUrlCandidate(plain)))
    ) {
      return {
        imageUrl: plain,
        suggestedName: deriveNameFromUrl(plain),
      };
    }
  } catch {
    // Ignore restricted getData access
  }

  return null;
}

const OUTERWEAR_TEXT_RE =
  /\b(?:ao[-_\s]?khoac|blazer|trench|bomber|varsity|cardigan|jacket|coat|mang[-_\s]?to|outerwear|vest|puffer|ao[-_\s]?phao|phao|gile)\b/i;
const ONE_PIECE_TEXT_RE =
  /\b(?:set[-_\s]?phoi|bo[-_\s]?phoi|jumpsuit|one[-_\s]?piece|overall|ao[-_\s]?dai)\b/i;

function foldVietnameseForSlot(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

export function inferSlotFromGarmentText(
  text: string,
  fallbackSlot: TryOnGarmentSlot = 'upper',
): { slot: TryOnGarmentSlot; garmentCategory: TryOnGarmentCategory } {
  const folded = foldVietnameseForSlot(text);
  if (ONE_PIECE_TEXT_RE.test(folded)) {
    return { slot: 'onePiece', garmentCategory: TryOnGarmentCategory.OVERALL };
  }
  if (OUTERWEAR_TEXT_RE.test(folded)) {
    return { slot: 'outerwear', garmentCategory: TryOnGarmentCategory.UPPER };
  }
  if (/\bsuit\b/i.test(folded)) {
    return { slot: 'onePiece', garmentCategory: TryOnGarmentCategory.OVERALL };
  }
  if (resolveYaMeTryOnCategory(text) === TryOnGarmentCategory.LOWER) {
    return { slot: 'lower', garmentCategory: TryOnGarmentCategory.LOWER };
  }
  const resolvedCategory =
    fallbackSlot === 'onePiece'
      ? TryOnGarmentCategory.OVERALL
      : fallbackSlot === 'lower'
        ? TryOnGarmentCategory.LOWER
        : TryOnGarmentCategory.UPPER;
  return { slot: fallbackSlot, garmentCategory: resolvedCategory };
}

async function renderDrawableToStudioDataUrl(
  drawable: LoadedGarmentDrawable,
): Promise<string> {
  if (typeof document === 'undefined') {
    throw new Error('Cần trình duyệt để chuẩn hóa ảnh trang phục.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = OUTFIT_SHEET_WIDTH;
  canvas.height = OUTFIT_SHEET_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Không thể khởi tạo canvas chuẩn hóa ảnh trang phục.');
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, OUTFIT_SHEET_WIDTH, OUTFIT_SHEET_HEIGHT);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  drawContainedInStudioBox(ctx, drawable, {
    x: 36,
    y: 36,
    w: OUTFIT_SHEET_WIDTH - 72,
    h: OUTFIT_SHEET_HEIGHT - 72,
  });

  return canvas.toDataURL('image/jpeg', 0.91);
}

let customGarmentSequence = 0;

/**
 * Normalizes any custom dropped/pasted/uploaded product image File or URL into
 * a ready-to-wear `TryOnDragGarmentPayload` (EXIF-stripped `768x1024` `#FFFFFF`
 * JPEG DataURL whenever readable on client, with graceful external URL fallback
 * when cross-origin servers block client fetch).
 */
export async function normalizeCustomGarmentImage(params: {
  file?: File;
  imageUrl?: string;
  suggestedName?: string;
  preferredSlot?: TryOnGarmentSlot;
}): Promise<TryOnDragGarmentPayload> {
  const { file, imageUrl, suggestedName, preferredSlot = 'upper' } = params;

  const rawLabel =
    (suggestedName ?? file?.name ?? '').trim() || 'Ảnh trang phục tùy chọn';
  const cleanLabel =
    rawLabel
      .replace(/\.(jpe?g|png|webp|avif|gif)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim()
      .slice(0, 48) || 'Ảnh trang phục tùy chọn';

  const { slot, garmentCategory } = inferSlotFromGarmentText(
    cleanLabel,
    preferredSlot,
  );
  customGarmentSequence += 1;
  const uniqueSuffix = `${Date.now()}-${customGarmentSequence.toString(36)}`;
  const productId = `${CUSTOM_GARMENT_ID_PREFIX}${uniqueSuffix}`;

  if (file) {
    if (file.size <= 0) {
      throw new Error('Tệp ảnh trang phục rỗng — vui lòng chọn ảnh hợp lệ.');
    }
    if (file.size > MAX_CUSTOM_GARMENT_BYTES) {
      throw new Error('Ảnh trang phục vượt quá 10MB — vui lòng chọn ảnh nhẹ hơn.');
    }
    if (!file.type.startsWith('image/')) {
      throw new Error('Chỉ hỗ trợ ảnh trang phục định dạng JPEG, PNG hoặc WebP.');
    }

    const drawable = await decodeBlobToDrawable(file);
    try {
      const normalizedDataUrl = await renderDrawableToStudioDataUrl(drawable);
      return {
        productId,
        variantId: `${productId}-v1`,
        name: cleanLabel,
        imageUrl: normalizedDataUrl,
        colorName: 'Ảnh tùy chọn',
        colorHex: '#EBCF8F',
        slot,
        garmentCategory,
      };
    } finally {
      drawable.cleanup();
    }
  }

  const trimmedUrl = (imageUrl ?? '').trim();
  if (!trimmedUrl || !isAllowedImageUrlCandidate(trimmedUrl)) {
    throw new Error('Đường dẫn ảnh trang phục không hợp lệ.');
  }

  try {
    const drawable = await fetchGarmentDrawable(trimmedUrl);
    try {
      const normalizedDataUrl = await renderDrawableToStudioDataUrl(drawable);
      return {
        productId,
        variantId: `${productId}-v1`,
        name: cleanLabel,
        imageUrl: normalizedDataUrl,
        colorName: 'Ảnh tùy chọn',
        colorHex: '#EBCF8F',
        slot,
        garmentCategory,
      };
    } finally {
      drawable.cleanup();
    }
  } catch {
    if (/^https?:\/\//i.test(trimmedUrl) || trimmedUrl.startsWith('/')) {
      return {
        productId,
        variantId: `${productId}-v1`,
        name: cleanLabel,
        imageUrl: trimmedUrl,
        colorName: 'Ảnh tùy chọn',
        colorHex: '#EBCF8F',
        slot,
        garmentCategory,
      };
    }
    throw new Error(
      'Không thể đọc ảnh trang phục từ liên kết này — hãy tải ảnh về máy hoặc dán trực tiếp (Ctrl+V).',
    );
  }
}

export function mapSlotToTryOnCategory(
  slot: TryOnGarmentSlot,
): TryOnGarmentCategory {
  if (slot === 'onePiece') return TryOnGarmentCategory.OVERALL;
  if (slot === 'lower') return TryOnGarmentCategory.LOWER;
  return TryOnGarmentCategory.UPPER;
}

/**
 * Normalizes a dropped/pasted/uploaded external lookbook or garment photo AND
 * runs `POST /bff/v1/storefront/tryon/garment/scan` as an automatic background/hand/skin
 * cleaner (`garmentRgbaDataUrl` + `garmentStudioDataUrl`), falling back gracefully to
 * client-side `normalizeCustomGarmentImage` if `/garment/scan` returns 422 or is offline.
 */
export async function cleanAndNormalizeCustomGarmentImage(
  params: {
    file?: File;
    imageUrl?: string;
    suggestedName?: string;
    preferredSlot?: TryOnGarmentSlot;
  },
  headers?: Record<string, string>,
): Promise<TryOnDragGarmentPayload> {
  const clientNormalized = await normalizeCustomGarmentImage(params);
  if (!clientNormalized.imageUrl.startsWith('data:image/')) {
    return clientNormalized;
  }

  try {
    const scanned = await scanPhysicalGarment(
      {
        imageBase64: clientNormalized.imageUrl,
        hintSlot: clientNormalized.slot ?? params.preferredSlot,
      },
      headers,
    );
    if (!scanned) {
      return clientNormalized;
    }

    return {
      ...clientNormalized,
      imageUrl: scanned.garmentStudioDataUrl || scanned.garmentRgbaDataUrl,
      garmentRgbaDataUrl: scanned.garmentRgbaDataUrl,
      garmentStudioDataUrl: scanned.garmentStudioDataUrl,
      slot: scanned.detectedSlot,
      garmentCategory: mapSlotToTryOnCategory(scanned.detectedSlot),
      sleeveStyle: scanned.sleeveStyle,
      garmentBounds: scanned.garmentBounds,
      colorName: 'Tách nền AI sạch',
    };
  } catch {
    return clientNormalized;
  }
}
