import {
  ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
  AdminPrebakeBatchStatus,
  GenderAffinity,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelGender,
  OUTFIT_OCCASION_LABELS_VI,
  OUTFIT_SLOT_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  Role,
  computeModelComboHash,
  slugifyVi,
} from '@atelier/contracts';
import { formatVnd } from '@/lib/admin-format';

export { formatVnd };

/**
 * Polling interval for active Pre-bake batches.
 * Must always stay >= 5000ms to satisfy verify:ui / telemetry stability guardrails.
 */
export const STUDIO_PREBAKE_POLL_INTERVAL_MS = 6000 as const;

export const ALLOWED_MODEL_STYLING_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
]);

/**
 * Strict RBAC v9.0 check for the Model Styling Studio tab:
 * ONLY `SUPER_ADMIN` and `CATALOG_AI_OPERATOR` are allowed.
 * `ORDER_STAFF`, `WAREHOUSE_MANAGER`, `CUSTOMER`, and `SUPPLIER` are denied.
 */
export function canAccessModelStylingStudio(
  roles: readonly Role[] | null | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.some((role) => ALLOWED_MODEL_STYLING_ROLES.has(role));
}

/**
 * Clamps a percentage coordinate into `[min, max]` (default `[2, 98]`) rounded to 2 decimal places.
 */
export function clampPercent(value: number, min = 2, max = 98): number {
  const safeMin = Number.isFinite(min) ? min : 2;
  const safeMax = Number.isFinite(max) ? max : 98;
  const lo = Math.min(safeMin, safeMax);
  const hi = Math.max(safeMin, safeMax);
  if (!Number.isFinite(value)) {
    return Math.round(((lo + hi) / 2) * 100) / 100;
  }
  const clamped = Math.min(hi, Math.max(lo, value));
  return Math.round(clamped * 100) / 100;
}

export interface StageRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Converts pointer `(clientX, clientY)` relative to a stage bounding rect into clamped `(xPct, yPct)` in `[2, 98]`.
 */
export function computePointerPercent(
  clientX: number,
  clientY: number,
  rect: StageRectLike,
  min = 2,
  max = 98,
): { xPct: number; yPct: number } {
  if (
    !rect ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return { xPct: 50, yPct: 50 };
  }
  const rawX = ((clientX - rect.left) / rect.width) * 100;
  const rawY = ((clientY - rect.top) / rect.height) * 100;
  return {
    xPct: clampPercent(rawX, min, max),
    yPct: clampPercent(rawY, min, max),
  };
}

export interface PresetSlotsDraft {
  topProductId: string | null;
  bottomProductId: string | null;
  onePieceProductId: string | null;
  outerwearProductId: string | null;
  footwearProductId?: string | null;
  accessoryProductId: string | null;
}

export function createEmptyPresetSlotsDraft(): PresetSlotsDraft {
  return {
    topProductId: null,
    bottomProductId: null,
    onePieceProductId: null,
    outerwearProductId: null,
    footwearProductId: null,
    accessoryProductId: null,
  };
}

/**
 * Enforces 6-slot mutual exclusion rules for Men's Lookbook Presets:
 * - Selecting `ONE_PIECE` automatically clears `TOP` and `BOTTOM`.
 * - Selecting `TOP` or `BOTTOM` automatically clears `ONE_PIECE`.
 * - Selecting `OUTERWEAR`, `FOOTWEAR`, or `ACCESSORY` never clears other slots.
 */
export function applyPresetSlotSelection(
  currentSlots: PresetSlotsDraft,
  slot: OutfitSlot,
  productId: string | null | undefined,
): PresetSlotsDraft {
  const normalized =
    typeof productId === 'string' && productId.trim().length > 0
      ? productId.trim()
      : null;

  const next: PresetSlotsDraft = {
    topProductId: currentSlots.topProductId ?? null,
    bottomProductId: currentSlots.bottomProductId ?? null,
    onePieceProductId: currentSlots.onePieceProductId ?? null,
    outerwearProductId: currentSlots.outerwearProductId ?? null,
    footwearProductId: currentSlots.footwearProductId ?? null,
    accessoryProductId: currentSlots.accessoryProductId ?? null,
  };

  switch (slot) {
    case OutfitSlot.ONE_PIECE:
      next.onePieceProductId = normalized;
      if (normalized) {
        next.topProductId = null;
        next.bottomProductId = null;
      }
      return next;

    case OutfitSlot.TOP:
      next.topProductId = normalized;
      if (normalized) {
        next.onePieceProductId = null;
      }
      return next;

    case OutfitSlot.BOTTOM:
      next.bottomProductId = normalized;
      if (normalized) {
        next.onePieceProductId = null;
      }
      return next;

    case OutfitSlot.OUTERWEAR:
      next.outerwearProductId = normalized;
      return next;

    case OutfitSlot.FOOTWEAR:
      next.footwearProductId = normalized;
      return next;

    case OutfitSlot.ACCESSORY:
      next.accessoryProductId = normalized;
      return next;

    default:
      return next;
  }
}

/**
 * Filters products so only garments matching `modelGender` or `UNISEX` are offered for a Studio Model.
 */
export function filterGenderCompatibleProducts<
  T extends { genderAffinity: GenderAffinity },
>(products: readonly T[], modelGender: ModelGender): T[] {
  return products.filter(
    (product) =>
      product.genderAffinity === modelGender ||
      product.genderAffinity === GenderAffinity.UNISEX,
  );
}

export interface ComputePrebakeMatrixPreviewInput {
  studioModelId: string;
  baseSlots?: {
    topProductId?: string | null;
    bottomProductId?: string | null;
    onePieceProductId?: string | null;
    outerwearProductId?: string | null;
  } | null;
  candidateTopIds?: readonly string[];
  candidateBottomIds?: readonly string[];
  candidateOnePieceIds?: readonly string[];
  candidateOuterwearIds?: readonly string[];
  existingComboHashes?: ReadonlySet<string> | readonly string[];
  maxCombos?: number;
}

export interface PrebakeMatrixComboEntry {
  comboHash: string;
  topProductId: string | null;
  bottomProductId: string | null;
  onePieceProductId: string | null;
  outerwearProductId: string | null;
  alreadyCached: boolean;
}

export interface PrebakeMatrixPreviewResult {
  rawTotalCombos: number;
  totalValidCombos: number;
  alreadyCachedCount: number;
  newQueueCount: number;
  cappedByLimit: boolean;
  truncatedCount: number;
  maxCombosLimit: number;
  combos: PrebakeMatrixComboEntry[];
}

function dedupeStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function dedupeNullableStrings(
  values: readonly (string | null | undefined)[],
): (string | null)[] {
  const seen = new Set<string>();
  const out: (string | null)[] = [];
  for (const val of values) {
    const normalized =
      typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
    const key = normalized ?? '__NULL__';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/**
 * Pure deterministic Cartesian preview calculator for Admin Pre-bake Matrix (`P3_ADMIN_PREBAKE_BATCH`).
 * - Deduplicates combinations by canonical SHA-256 `comboHash` (`@atelier/contracts`).
 * - Counts existing cache hits (`alreadyCachedCount`, 0 GPU) vs newly queued renders (`newQueueCount`).
 * - Strictly enforces `ADMIN_PREBAKE_MAX_COMBOS_LIMIT` (60).
 */
export function computePrebakeMatrixPreview(
  input: ComputePrebakeMatrixPreviewInput,
): PrebakeMatrixPreviewResult {
  const maxCombosLimit = Math.min(
    ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
    Math.max(1, Math.floor(input.maxCombos ?? ADMIN_PREBAKE_MAX_COMBOS_LIMIT)),
  );

  const modelId = input.studioModelId?.trim();
  if (!modelId) {
    return {
      rawTotalCombos: 0,
      totalValidCombos: 0,
      alreadyCachedCount: 0,
      newQueueCount: 0,
      cappedByLimit: false,
      truncatedCount: 0,
      maxCombosLimit,
      combos: [],
    };
  }

  const existingSet = new Set<string>();
  if (input.existingComboHashes) {
    for (const hash of input.existingComboHashes) {
      if (typeof hash === 'string' && hash.trim().length > 0) {
        existingSet.add(hash.trim().toLowerCase());
      }
    }
  }

  const baseTop = input.baseSlots?.topProductId?.trim() || null;
  const baseBottom = input.baseSlots?.bottomProductId?.trim() || null;
  const baseOnePiece = input.baseSlots?.onePieceProductId?.trim() || null;
  const baseOuterwear = input.baseSlots?.outerwearProductId?.trim() || null;

  const extraTops = dedupeStrings(input.candidateTopIds ?? []);
  const extraBottoms = dedupeStrings(input.candidateBottomIds ?? []);
  const extraOnePieces = dedupeStrings(input.candidateOnePieceIds ?? []);
  const extraOuterwears = dedupeStrings(input.candidateOuterwearIds ?? []);

  const outerwearOptions: (string | null)[] = dedupeNullableStrings([
    baseOuterwear,
    ...extraOuterwears,
  ]);
  if (outerwearOptions.length === 0) {
    outerwearOptions.push(null);
  }

  const uniqueByHash = new Map<string, PrebakeMatrixComboEntry>();

  const registerCombo = (combo: {
    topProductId: string | null;
    bottomProductId: string | null;
    onePieceProductId: string | null;
    outerwearProductId: string | null;
  }): void => {
    if (
      !combo.topProductId &&
      !combo.bottomProductId &&
      !combo.onePieceProductId &&
      !combo.outerwearProductId
    ) {
      return;
    }
    const comboHash = computeModelComboHash({
      studioModelId: modelId,
      topProductId: combo.topProductId,
      bottomProductId: combo.bottomProductId,
      onePieceProductId: combo.onePieceProductId,
      outerwearProductId: combo.outerwearProductId,
    });
    if (uniqueByHash.has(comboHash)) return;
    uniqueByHash.set(comboHash, {
      comboHash,
      ...combo,
      alreadyCached: existingSet.has(comboHash.toLowerCase()),
    });
  };

  // Branch 1: One-piece combinations (when base preset is ONE_PIECE or candidateOnePieceIds chosen)
  const onePiecePool = dedupeStrings([baseOnePiece, ...extraOnePieces]);
  if (onePiecePool.length > 0) {
    for (const onePieceId of onePiecePool) {
      for (const outerwearId of outerwearOptions) {
        registerCombo({
          topProductId: null,
          bottomProductId: null,
          onePieceProductId: onePieceId,
          outerwearProductId: outerwearId,
        });
      }
    }
  }

  // Branch 2: Separates combinations (TOP x BOTTOM x OUTERWEAR)
  const hasSeparatesSignal =
    Boolean(baseTop || baseBottom) ||
    extraTops.length > 0 ||
    extraBottoms.length > 0 ||
    (onePiecePool.length === 0 && extraOuterwears.length > 0);

  if (hasSeparatesSignal) {
    const topPool: (string | null)[] = dedupeStrings([baseTop, ...extraTops]);
    const bottomPool: (string | null)[] = dedupeStrings([
      baseBottom,
      ...extraBottoms,
    ]);
    const effectiveTops: (string | null)[] =
      topPool.length > 0 ? topPool : [null];
    const effectiveBottoms: (string | null)[] =
      bottomPool.length > 0 ? bottomPool : [null];

    for (const topId of effectiveTops) {
      for (const bottomId of effectiveBottoms) {
        for (const outerwearId of outerwearOptions) {
          registerCombo({
            topProductId: topId,
            bottomProductId: bottomId,
            onePieceProductId: null,
            outerwearProductId: outerwearId,
          });
        }
      }
    }
  }

  const allCombos = Array.from(uniqueByHash.values());
  const rawTotalCombos = allCombos.length;
  const cappedByLimit = rawTotalCombos > maxCombosLimit;
  const combos = cappedByLimit ? allCombos.slice(0, maxCombosLimit) : allCombos;
  const truncatedCount = Math.max(0, rawTotalCombos - combos.length);

  let alreadyCachedCount = 0;
  let newQueueCount = 0;
  for (const combo of combos) {
    if (combo.alreadyCached) alreadyCachedCount += 1;
    else newQueueCount += 1;
  }

  return {
    rawTotalCombos,
    totalValidCombos: combos.length,
    alreadyCachedCount,
    newQueueCount,
    cappedByLimit,
    truncatedCount,
    maxCombosLimit,
    combos,
  };
}

export interface PublishGateErrorInput {
  code?: string | null;
  errorCode?: string | null;
  message?: string | null;
  details?: unknown;
}

/**
 * Translates Model Styling Publish Gate & GPU guard domain error codes into clear Vietnamese messages.
 */
export function formatPublishGateErrorVi(
  error: PublishGateErrorInput | string | null | undefined,
): string {
  if (!error) {
    return 'Không thể xuất bản bộ phối mẫu. Vui lòng kiểm tra lại cấu hình.';
  }

  const code =
    typeof error === 'string'
      ? error.trim().toUpperCase()
      : (error.code ?? error.errorCode ?? '').trim().toUpperCase();
  const message = typeof error === 'string' ? '' : (error.message ?? '').trim();
  const details =
    typeof error === 'object' && error !== null && typeof error.details === 'object'
      ? (error.details as Record<string, unknown>)
      : null;

  const extractListDetail = (keys: readonly string[]): string => {
    if (!details) return '';
    for (const key of keys) {
      const val = details[key];
      if (Array.isArray(val) && val.length > 0) {
        return val
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') {
              const rec = item as Record<string, unknown>;
              return String(rec.title ?? rec.name ?? rec.productId ?? '');
            }
            return '';
          })
          .filter(Boolean)
          .join(', ');
      }
    }
    return '';
  };

  if (
    code === 'LICENSE_EXPIRED_IN_PRESET' ||
    message.includes('LICENSE_EXPIRED_IN_PRESET')
  ) {
    const expiredDetail = extractListDetail([
      'expiredProducts',
      'expiredProductIds',
    ]);
    return expiredDetail
      ? `Chặn xuất bản (Bản quyền hết hạn): Bộ phối chứa sản phẩm đã quá hạn bản quyền (${expiredDetail}). Vui lòng gia hạn bản quyền hoặc thay thế sản phẩm khác.`
      : 'Chặn xuất bản (Bản quyền hết hạn): Bộ phối đang chứa sản phẩm có giấy phép bản quyền đã hết hạn. Vui lòng thay thế sản phẩm hoặc gia hạn bản quyền trước khi xuất bản.';
  }

  if (
    code === 'MODEL_GARMENT_GENDER_MISMATCH' ||
    message.includes('MODEL_GARMENT_GENDER_MISMATCH')
  ) {
    return 'Chặn xuất bản (Sai giới tính người mẫu): Bộ phối đang chứa trang phục trái giới tính với Người mẫu Studio đã chọn. Vui lòng chỉ chọn sản phẩm cùng giới tính hoặc Phi giới tính (UNISEX).';
  }

  if (
    code === 'PRESET_PRODUCT_NOT_PUBLISHED' ||
    message.includes('PRESET_PRODUCT_NOT_PUBLISHED')
  ) {
    const unpublishedDetail = extractListDetail([
      'unpublishedProducts',
      'unpublishedProductIds',
    ]);
    return unpublishedDetail
      ? `Chặn xuất bản (Sản phẩm chưa mở bán): Các sản phẩm thành phần chưa ở trạng thái Đã xuất bản (${unpublishedDetail}). Vui lòng xuất bản toàn bộ sản phẩm trước.`
      : 'Chặn xuất bản (Sản phẩm chưa mở bán): Bộ phối đang chứa sản phẩm chưa ở trạng thái Đã xuất bản (PUBLISHED). Vui lòng xuất bản các sản phẩm thành phần trước khi đưa bộ phối lên Storefront.';
  }

  if (
    code === 'CONFLICTING_ONE_PIECE_AND_SEPARATES' ||
    message.includes('CONFLICTING_ONE_PIECE_AND_SEPARATES')
  ) {
    return 'Chặn xuất bản (Xung đột khe trang phục): Không thể phối đồng thời Bộ phối/Set Nam (ONE_PIECE) cùng Áo Nam (TOP) hoặc Quần Nam (BOTTOM).';
  }

  if (
    code === 'PRESET_MISSING_FRONT_IMAGE' ||
    message.includes('PRESET_MISSING_FRONT_IMAGE')
  ) {
    return 'Chặn xuất bản (Thiếu ảnh mặt trước): Vui lòng tải ảnh chụp Studio hoặc kết xuất ảnh bộ phối bằng CatVTON trước khi xuất bản.';
  }

  if (
    code === 'ACCESSORY_NOT_ALLOWED_ON_GPU' ||
    message.includes('ACCESSORY_NOT_ALLOWED_ON_GPU')
  ) {
    return 'Phụ kiện (ACCESSORY) được ghép tức thì bằng Composite 2D (0 GPU) — hãy chọn ít nhất một trang phục chính để kết xuất CatVTON.';
  }

  if (
    code === 'INVALID_COMPANION_GARMENT' ||
    message.includes('INVALID_COMPANION_GARMENT')
  ) {
    return 'Cặp đồ nền mặc định không hợp lệ: Áo nền phải thuộc khe TOP, Quần nền phải thuộc khe BOTTOM và tương thích giới tính với Người mẫu.';
  }

  return (
    message ||
    'Không thể hoàn tất kiểm duyệt xuất bản bộ phối. Vui lòng kiểm tra lại cấu hình.'
  );
}

export function slugifyPresetTitleVi(title: string): string {
  return slugifyVi(title).slice(0, 110) || 'bo-lookbook-atelier';
}

export function formatRenderSourceVi(source: ModelComboRenderSource): string {
  switch (source) {
    case ModelComboRenderSource.STUDIO_PHOTO:
      return 'Ảnh chụp xưởng';
    case ModelComboRenderSource.ADMIN_PREBAKE:
      return 'Kết xuất sẵn tự động';
    case ModelComboRenderSource.USER_ONDEMAND_CACHE:
      return 'Khách tự phối ngoài cửa hàng';
    default:
      return String(source);
  }
}

export function formatPresetStatusVi(status: LookbookPresetStatus): string {
  switch (status) {
    case LookbookPresetStatus.PUBLISHED:
      return 'Đang hiển thị';
    case LookbookPresetStatus.ARCHIVED:
      return 'Đã lưu trữ';
    case LookbookPresetStatus.DRAFT:
    default:
      return 'Bản nháp';
  }
}

export function formatPrebakeStatusVi(status: AdminPrebakeBatchStatus): string {
  switch (status) {
    case AdminPrebakeBatchStatus.QUEUED:
      return 'Đang chờ xử lý';
    case AdminPrebakeBatchStatus.RUNNING:
      return 'Đang kết xuất nền';
    case AdminPrebakeBatchStatus.COMPLETED:
      return 'Hoàn tất';
    case AdminPrebakeBatchStatus.PARTIAL_FAILED:
      return 'Hoàn tất một phần';
    case AdminPrebakeBatchStatus.FAILED:
      return 'Thất bại';
    case AdminPrebakeBatchStatus.CANCELLED:
      return 'Đã hủy';
    default:
      return String(status);
  }
}

export function isActivePrebakeBatchStatus(
  status: AdminPrebakeBatchStatus,
): boolean {
  return (
    status === AdminPrebakeBatchStatus.QUEUED ||
    status === AdminPrebakeBatchStatus.RUNNING
  );
}

export const ALL_OCCASION_OPTIONS: readonly {
  value: OutfitOccasion;
  label: string;
}[] = [
  { value: OutfitOccasion.CONG_SO, label: OUTFIT_OCCASION_LABELS_VI.CONG_SO },
  { value: OutfitOccasion.TIEC_TOI, label: OUTFIT_OCCASION_LABELS_VI.TIEC_TOI },
  { value: OutfitOccasion.DAO_PHO, label: OUTFIT_OCCASION_LABELS_VI.DAO_PHO },
  { value: OutfitOccasion.RESORT, label: OUTFIT_OCCASION_LABELS_VI.RESORT },
  {
    value: OutfitOccasion.THUONG_NGAY,
    label: OUTFIT_OCCASION_LABELS_VI.THUONG_NGAY,
  },
] as const;

export const SLOT_DISPLAY_ORDER: readonly OutfitSlot[] = [
  OutfitSlot.TOP,
  OutfitSlot.BOTTOM,
  OutfitSlot.ONE_PIECE,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
] as const;

export function getSlotLabelVi(slot: OutfitSlot | string): string {
  if (slot in OUTFIT_SLOT_LABELS_VI) {
    return OUTFIT_SLOT_LABELS_VI[slot as OutfitSlot];
  }
  return slot;
}
