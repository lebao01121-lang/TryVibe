'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type PointerEvent,
} from 'react';
import {
  HERO_VIDEO_ALLOWED_MIME_TYPES,
  HERO_VIDEO_MAX_SIZE_BYTES,
  MediaAssetType,
  canForceDeleteActiveAsset,
  type DeleteMediaAssetResultDto,
  type MediaAssetDto,
  type ProductSpuDto,
  type Role,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { adminFetch, type AdminStoredSession } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';

export interface MediaStudioNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface MediaStudioTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNotify?: (payload: MediaStudioNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type AttachSlotKey =
  | 'RACK_FRONT'
  | 'RACK_BACK'
  | 'TRYON_FLAT'
  | 'STUDIO_LAYER'
  | 'LOOKBOOK_MAIN';

interface PixelBoundingBoxView {
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  normalizedX: number | null;
  normalizedY: number | null;
  normalizedWidth: number | null;
  normalizedHeight: number | null;
  imageWidth: number | null;
  imageHeight: number | null;
  computedFromPixels: boolean;
}

interface ActiveCampaignLockDetail {
  assetId: string;
  assetKey: string;
  campaignId: string | null;
  campaignName: string;
  endsAt: string | null;
  slotIds: string[];
  policies: string[];
  message: string;
}

type MediaLibraryFilter = 'RACK_ONLY' | 'HERO_MEDIA' | 'EDITORIAL_UNC' | 'ALL';

const MEDIA_ASSET_TYPE_LABELS: Readonly<Record<string, string>> = {
  [MediaAssetType.RACK_CUTOUT_2_3]: 'RACK_CUTOUT_2_3 (720×1080 WebP Alpha · 3D Rack)',
  [MediaAssetType.TRYON_FLAT_3_4]: 'TRYON_FLAT_3_4 (768×1024 Flat-Lay · AI Try-On)',
  [MediaAssetType.STUDIO_LAYER_2_3]: 'STUDIO_LAYER_2_3 (Lớp Mix & Match 2:3 Alpha)',
  [MediaAssetType.LOOKBOOK_PHOTO]: 'LOOKBOOK_PHOTO (960w / 1600w Lookbook)',
  [MediaAssetType.HERO_VIDEO]: 'HERO_VIDEO (Video Trailer MP4/WebM ≤ 25MB · Hero Stage)',
  [MediaAssetType.HERO_POSTER]: 'HERO_POSTER (Ảnh Poster Sân khấu Hero)',
  [MediaAssetType.EDITORIAL_PHOTO]: 'EDITORIAL_PHOTO (Ảnh Tạp chí / Lookbook Editorial)',
  [MediaAssetType.PROMO_POSTER]: 'PROMO_POSTER (Poster Khuyến mãi + QR)',
  [MediaAssetType.PAYMENT_ADVICE]: 'PAYMENT_ADVICE (Ảnh Ủy nhiệm chi UNC KOL)',
};

function isVideoAsset(asset: Pick<MediaAssetDto, 'assetType' | 'mimeType'> | null): boolean {
  if (!asset) return false;
  return (
    asset.assetType === MediaAssetType.HERO_VIDEO ||
    (typeof asset.mimeType === 'string' && asset.mimeType.toLowerCase().startsWith('video/'))
  );
}

function formatBytesVi(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '0 B';
  if (sizeBytes >= 1024 * 1024) {
    return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (sizeBytes >= 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }
  return `${sizeBytes} B`;
}

function formatVnDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Không giới hạn';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(parsed);
}

function parseActiveCampaignLockError(
  asset: MediaAssetDto,
  status: number,
  error: { code?: string; message?: string; details?: unknown } | null,
): ActiveCampaignLockDetail | null {
  const details =
    error?.details && typeof error.details === 'object' && !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : null;
  const code =
    error?.code ||
    (typeof details?.code === 'string' ? details.code : undefined);
  if (status !== 409 && code !== 'ASSET_IN_ACTIVE_CAMPAIGN') {
    return null;
  }

  const rawSlots = Array.isArray(details?.usages)
    ? details.usages
    : Array.isArray(details?.slots)
      ? details.slots
      : [];
  const policies = Array.from(
    new Set(
      rawSlots
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const rec = item as Record<string, unknown>;
          return typeof rec.onVideoMissingPolicy === 'string'
            ? rec.onVideoMissingPolicy
            : typeof rec.on_video_missing_policy === 'string'
              ? rec.on_video_missing_policy
              : null;
        })
        .filter((v): v is string => Boolean(v)),
    ),
  );
  const slotIds = Array.isArray(details?.slotIds)
    ? details.slotIds.filter((s): s is string => typeof s === 'string')
    : rawSlots
        .map((item) =>
          item && typeof item === 'object' && typeof (item as Record<string, unknown>).slotId === 'string'
            ? String((item as Record<string, unknown>).slotId)
            : null,
        )
        .filter((v): v is string => Boolean(v));

  const firstSlot =
    rawSlots[0] && typeof rawSlots[0] === 'object'
      ? (rawSlots[0] as Record<string, unknown>)
      : null;

  const campaignName =
    (typeof details?.campaignName === 'string' && details.campaignName.trim()) ||
    (typeof firstSlot?.campaignName === 'string' && firstSlot.campaignName.trim()) ||
    'Chiến dịch đang phát sóng';
  const campaignId =
    typeof details?.campaignId === 'string'
      ? details.campaignId
      : typeof firstSlot?.campaignId === 'string'
        ? firstSlot.campaignId
        : null;
  const endsAt =
    typeof details?.endsAt === 'string'
      ? details.endsAt
      : typeof firstSlot?.endsAt === 'string'
        ? firstSlot.endsAt
        : null;

  return {
    assetId: asset.id,
    assetKey: asset.originalKey,
    campaignId,
    campaignName,
    endsAt,
    slotIds,
    policies,
    message:
      error?.message ||
      `Tài nguyên đang được sử dụng trong chiến dịch "${campaignName}".`,
  };
}

function getAssetPreviewUrl(asset: MediaAssetDto): string | null {
  if (asset.publicUrl) return asset.publicUrl;
  const variants = asset.variants ?? {};
  for (const key of ['720w', 'preview_url', '480w', 'flat_768x1024', '960w']) {
    const entry = variants[key];
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && 'url' in entry) {
      return entry.url;
    }
  }
  return null;
}

function parseBoundingBox(
  raw: Record<string, unknown> | null | undefined,
): PixelBoundingBoxView | null {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  const x = num(raw.x);
  const y = num(raw.y);
  const width = num(raw.width);
  const height = num(raw.height);
  const normalizedX = num(raw.normalizedX);
  const normalizedY = num(raw.normalizedY);
  const normalizedWidth = num(raw.normalizedWidth);
  const normalizedHeight = num(raw.normalizedHeight);
  const imageWidth = num(raw.imageWidth);
  const imageHeight = num(raw.imageHeight);

  if (
    x === null &&
    y === null &&
    width === null &&
    height === null &&
    normalizedX === null &&
    normalizedY === null
  ) {
    return null;
  }

  return {
    x,
    y,
    width,
    height,
    normalizedX,
    normalizedY,
    normalizedWidth,
    normalizedHeight,
    imageWidth,
    imageHeight,
    computedFromPixels: Boolean(raw.computedFromPixels),
  };
}

function defaultSlotForAssetType(assetType: MediaAssetType): AttachSlotKey {
  if (assetType === MediaAssetType.RACK_CUTOUT_2_3) return 'RACK_FRONT';
  if (assetType === MediaAssetType.TRYON_FLAT_3_4) return 'TRYON_FLAT';
  if (assetType === MediaAssetType.STUDIO_LAYER_2_3) return 'STUDIO_LAYER';
  return 'LOOKBOOK_MAIN';
}

function extractList<T>(data: unknown, keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as T[];
    }
  }
  return [];
}

export function MediaStudioTab({
  roles = [],
  mfaVerified = false,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: MediaStudioTabProps) {
  const canForceDelete = useMemo(() => canForceDeleteActiveAsset(roles), [roles]);

  const notify = useCallback(
    (payload: MediaStudioNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [assets, setAssets] = useState<MediaAssetDto[]>([]);
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [libraryFilter, setLibraryFilter] = useState<MediaLibraryFilter>('ALL');
  const [librarySearch, setLibrarySearch] = useState('');
  const [assetType, setAssetType] = useState<MediaAssetType>(
    MediaAssetType.HERO_VIDEO,
  );
  const [isDragActive, setIsDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadFeedback, setUploadFeedback] = useState<{
    kind: 'success' | 'error';
    code?: string;
    message: string;
    isrConfirmed?: boolean;
  } | null>(null);

  // 409 Reference Lock & SUPER_ADMIN Force Delete state
  const [activeCampaignLock, setActiveCampaignLock] =
    useState<ActiveCampaignLockDetail | null>(null);
  const [forceDeleteAcknowledged, setForceDeleteAcknowledged] = useState(false);
  const [forceDeleting, setForceDeleting] = useState(false);

  // Interactive Visual Anchor Calibrator state
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [anchorX, setAnchorX] = useState(0.5);
  const [anchorY, setAnchorY] = useState(0.06);
  const [layerZHint, setLayerZHint] = useState(10);
  const [dragging, setDragging] = useState(false);
  const [draggingPreview, setDraggingPreview] = useState(false);
  const [savingAnchor, setSavingAnchor] = useState(false);
  const [swayPreviewEnabled, setSwayPreviewEnabled] = useState(true);
  const [swayAngleDeg, setSwayAngleDeg] = useState(0);
  const [showBboxOverlay, setShowBboxOverlay] = useState(true);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const brassPreviewRef = useRef<HTMLDivElement | null>(null);

  // Delete Asset state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Quick 1-click Attach to SPU / Variant state
  const [attachProductId, setAttachProductId] = useState('');
  const [attachVariantId, setAttachVariantId] = useState('');
  const [attachSlot, setAttachSlot] = useState<AttachSlotKey>('RACK_FRONT');
  const [attaching, setAttaching] = useState(false);

  const selectedAsset = useMemo(
    () => assets.find((a) => a.id === selectedAssetId) ?? null,
    [assets, selectedAssetId],
  );

  const selectedBoundingBox = useMemo(
    () => parseBoundingBox(selectedAsset?.spatialMetadata?.boundingBoxJsonb),
    [selectedAsset],
  );

  const selectedAttachProduct = useMemo(
    () => products.find((p) => p.id === attachProductId) ?? null,
    [products, attachProductId],
  );

  const rackAssetsCount = useMemo(
    () =>
      assets.filter((a) => a.assetType === MediaAssetType.RACK_CUTOUT_2_3)
        .length,
    [assets],
  );

  const heroMediaCount = useMemo(
    () =>
      assets.filter(
        (a) =>
          a.assetType === MediaAssetType.HERO_VIDEO ||
          a.assetType === MediaAssetType.HERO_POSTER,
      ).length,
    [assets],
  );

  const editorialUncCount = useMemo(
    () =>
      assets.filter(
        (a) =>
          a.assetType === MediaAssetType.EDITORIAL_PHOTO ||
          a.assetType === MediaAssetType.PROMO_POSTER ||
          a.assetType === MediaAssetType.PAYMENT_ADVICE,
      ).length,
    [assets],
  );

  const visibleAssets = useMemo(() => {
    const q = librarySearch.trim().toLowerCase();
    return assets.filter((a) => {
      if (libraryFilter === 'RACK_ONLY' && a.assetType !== MediaAssetType.RACK_CUTOUT_2_3) {
        return false;
      }
      if (
        libraryFilter === 'HERO_MEDIA' &&
        a.assetType !== MediaAssetType.HERO_VIDEO &&
        a.assetType !== MediaAssetType.HERO_POSTER
      ) {
        return false;
      }
      if (
        libraryFilter === 'EDITORIAL_UNC' &&
        a.assetType !== MediaAssetType.EDITORIAL_PHOTO &&
        a.assetType !== MediaAssetType.PROMO_POSTER &&
        a.assetType !== MediaAssetType.PAYMENT_ADVICE
      ) {
        return false;
      }
      if (q) {
        return (
          a.originalKey.toLowerCase().includes(q) ||
          a.assetType.toLowerCase().includes(q) ||
          a.mimeType.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [assets, libraryFilter, librarySearch]);

  const assetsPag = usePagination(visibleAssets, {
    defaultPageSize: 10,
    resetDeps: [libraryFilter, librarySearch],
  });

  const selectAssetForCalibration = useCallback((asset: MediaAssetDto) => {
    setSelectedAssetId(asset.id);
    setAnchorX(asset.spatialMetadata?.hangerAnchorX ?? 0.5);
    setAnchorY(asset.spatialMetadata?.hangerAnchorY ?? 0.06);
    setLayerZHint(asset.spatialMetadata?.layerZHint ?? 10);
    setAttachSlot(defaultSlotForAssetType(asset.assetType));
    setConfirmDeleteId(null);
    setActiveCampaignLock(null);
    setForceDeleteAcknowledged(false);
  }, []);

  const loadAssets = useCallback(async () => {
    const [mediaRes, prodRes] = await Promise.all([
      adminFetch<MediaAssetDto[] | { items: MediaAssetDto[] }>(
        '/api/v1/admin/media?limit=100',
      ),
      adminFetch<unknown>('/api/v1/admin/products?limit=100'),
    ]);

    if (mediaRes.ok && mediaRes.data) {
      const list = Array.isArray(mediaRes.data)
        ? mediaRes.data
        : (mediaRes.data.items ?? []);
      setAssets(list);
      setSelectedAssetId((currentId) => {
        if (currentId && list.some((a) => a.id === currentId)) {
          return currentId;
        }
        const firstRack =
          list.find((a) => a.assetType === MediaAssetType.RACK_CUTOUT_2_3) ??
          list[0];
        if (firstRack) {
          setAnchorX(firstRack.spatialMetadata?.hangerAnchorX ?? 0.5);
          setAnchorY(firstRack.spatialMetadata?.hangerAnchorY ?? 0.06);
          setLayerZHint(firstRack.spatialMetadata?.layerZHint ?? 10);
          setAttachSlot(defaultSlotForAssetType(firstRack.assetType));
          return firstRack.id;
        }
        return null;
      });
    }

    if (prodRes.ok) {
      const prodList = extractList<ProductSpuDto>(prodRes.data, [
        'items',
        'products',
        'list',
      ]);
      setProducts(prodList);
      setAttachProductId((cur) => {
        if (cur && prodList.some((p) => p.id === cur)) return cur;
        return prodList[0]?.id ?? '';
      });
    }
  }, []);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  // Keep variant dropdown synced when selected SPU changes
  useEffect(() => {
    const variants = selectedAttachProduct?.variants ?? [];
    if (variants.length === 0) {
      setAttachVariantId('');
    } else if (!variants.some((v) => v.id === attachVariantId)) {
      setAttachVariantId(variants[0]?.id ?? '');
    }
  }, [selectedAttachProduct, attachVariantId]);

  // Subtle pendulum sway preview around exact calibrated (anchorX, anchorY) pivot
  useEffect(() => {
    if (!swayPreviewEnabled) {
      setSwayAngleDeg(0);
      return;
    }
    let rafId = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const elapsedSec = (now - start) / 1000;
      setSwayAngleDeg(Math.sin(elapsedSec * 1.45) * 2.2);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [swayPreviewEnabled]);

  const uploadFileToMinio = useCallback(
    async (file: File) => {
      const lowerName = file.name.toLowerCase();
      const inferredMime =
        file.type ||
        (lowerName.endsWith('.mp4')
          ? 'video/mp4'
          : lowerName.endsWith('.webm')
            ? 'video/webm'
            : lowerName.endsWith('.webp')
              ? 'image/webp'
              : lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')
                ? 'image/jpeg'
                : 'image/png');

      const isVideoUpload =
        assetType === MediaAssetType.HERO_VIDEO ||
        inferredMime.startsWith('video/');

      if (isVideoUpload) {
        if (
          !(HERO_VIDEO_ALLOWED_MIME_TYPES as readonly string[]).includes(
            inferredMime,
          )
        ) {
          setUploadFeedback({
            kind: 'error',
            code: 'INVALID_VIDEO_MIME',
            message: `Video Hero chỉ hỗ trợ định dạng MP4 hoặc WebM (tệp hiện tại: ${inferredMime || 'không xác định'}).`,
          });
          return;
        }
        if (file.size > HERO_VIDEO_MAX_SIZE_BYTES) {
          setUploadFeedback({
            kind: 'error',
            code: 'FILE_TOO_LARGE',
            message: `Dung lượng video (${formatBytesVi(file.size)}) vượt quá giới hạn tối đa 25 MB.`,
          });
          return;
        }
      } else if (file.size > HERO_VIDEO_MAX_SIZE_BYTES) {
        setUploadFeedback({
          kind: 'error',
          code: 'FILE_TOO_LARGE',
          message: `Dung lượng tệp (${formatBytesVi(file.size)}) vượt quá giới hạn tối đa 25 MB.`,
        });
        return;
      }

      setUploading(true);
      setUploadFeedback(null);

      try {
        const effectiveType =
          isVideoUpload && assetType !== MediaAssetType.HERO_VIDEO
            ? MediaAssetType.HERO_VIDEO
            : assetType;

        const formData = new FormData();
        formData.append('file', file, file.name);
        formData.append('assetType', effectiveType);
        formData.append('fileName', file.name);
        formData.append('mimeType', inferredMime);

        const res = await adminFetch<MediaAssetDto>('/api/v1/admin/media/upload', {
          method: 'POST',
          body: formData,
          timeoutMs: 60_000,
        });

        if (res.ok && res.data) {
          const isUploadedVideo = isVideoAsset(res.data);
          const msg = isUploadedVideo
            ? `Đã tải Video Hero (${res.data.mimeType}, ${formatBytesVi(res.data.sizeBytes)}) lên MinIO thành công · Sẵn sàng gắn vào Dynamic Hero Stage.`
            : `Đã chuẩn hóa thành công (${res.data.assetType}) · ${res.data.width ?? '?'}×${res.data.height ?? '?'} · ${formatBytesVi(res.data.sizeBytes)} · Alpha: ${res.data.hasAlpha ? 'Có' : 'Không'} · Màu chủ đạo: ${res.data.dominantHex ?? '—'}`;
          setUploadFeedback({
            kind: 'success',
            message: msg,
          });
          notify({
            kind: 'success',
            title: isUploadedVideo ? 'TẢI VIDEO HERO THÀNH CÔNG' : 'TẢI MEDIA THÀNH CÔNG',
            message: msg,
          });
          selectAssetForCalibration(res.data);
          await loadAssets();
          onRefreshOverview?.();
        } else {
          setUploadFeedback({
            kind: 'error',
            code: res.error?.code,
            message:
              res.error?.message ||
              'Tệp không đạt quy chuẩn kiểm định (Magic Bytes / Video MP4-WebM ≤ 25MB / Ảnh 2:3 Alpha / 3:4 Flat-Lay).',
          });
        }
      } catch (err) {
        setUploadFeedback({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Lỗi tải tệp lên MinIO.',
        });
      } finally {
        setUploading(false);
      }
    },
    [assetType, loadAssets, notify, onRefreshOverview, selectAssetForCalibration],
  );

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    await uploadFileToMinio(file);
    event.target.value = '';
  };

  const handleDropFile = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragActive(false);
    if (uploading) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    await uploadFileToMinio(file);
  };

  const updateCrosshairFromPointer = (
    event: PointerEvent<HTMLDivElement>,
    targetEl: HTMLDivElement | null = stageRef.current,
  ) => {
    const rect = targetEl?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    );
    const ny = Math.min(
      1,
      Math.max(0, (event.clientY - rect.top) / rect.height),
    );
    setAnchorX(Number(nx.toFixed(4)));
    setAnchorY(Number(ny.toFixed(4)));
  };

  const handleSaveSpatialMetadata = async () => {
    if (!selectedAsset) return;
    setSavingAnchor(true);
    setUploadFeedback(null);

    const existingBbox = selectedAsset.spatialMetadata?.boundingBoxJsonb ?? null;

    const res = await adminFetch<unknown>(
      `/api/v1/admin/media/${encodeURIComponent(selectedAsset.id)}/spatial-metadata`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          hangerAnchorX: anchorX,
          hangerAnchorY: anchorY,
          layerZHint,
          ...(existingBbox ? { boundingBoxJsonb: existingBbox } : {}),
        }),
      },
    );

    if (res.ok) {
      const msg = `Đã đồng bộ spatial-metadata (x=${anchorX.toFixed(4)}, y=${anchorY.toFixed(4)}, z=${layerZHint}) lên catalog-lookbook:4002 · Xóa Redis storefront:rack:v1 & storefront:bootstrap:v1 · Kích hoạt /api/revalidate cho <ClothingRack3D />`;
      setUploadFeedback({
        kind: 'success',
        isrConfirmed: true,
        message: msg,
      });
      notify({ kind: 'success', title: 'ANCHOR 3D SYNCED', message: msg });
      await loadAssets();
    } else {
      setUploadFeedback({
        kind: 'error',
        code: res.error?.code,
        message: res.error?.message || 'Lưu spatial-metadata thất bại.',
      });
    }
    setSavingAnchor(false);
  };

  const handleDeleteAsset = async (asset: MediaAssetDto, force = false) => {
    if (force) {
      setForceDeleting(true);
    } else {
      setDeletingId(asset.id);
    }
    const querySuffix = force ? '?force=true' : '';
    const res = await adminFetch<DeleteMediaAssetResultDto>(
      `/api/v1/admin/media/${encodeURIComponent(asset.id)}${querySuffix}`,
      { method: 'DELETE' },
    );
    setDeletingId(null);
    setForceDeleting(false);
    setConfirmDeleteId(null);

    if (res.ok) {
      const affectedCount = res.data?.affectedSlotIds?.length ?? 0;
      const pausedCount = res.data?.pausedSlotIds?.length ?? 0;
      const fallbackCount = res.data?.fallbackPosterSlotIds?.length ?? 0;
      const extraPolicyMsg =
        force && affectedCount > 0
          ? ` · Đã áp dụng chính sách trên ${affectedCount} Hero Slot (tạm dừng: ${pausedCount}, lùi Poster: ${fallbackCount}) & xóa cache Storefront tức thì.`
          : '';
      const msg = `Đã ${force ? 'xóa cưỡng bức (Force Delete)' : 'xóa'} asset ${asset.originalKey} khỏi Media Pipeline${extraPolicyMsg}`;
      setActiveCampaignLock(null);
      setForceDeleteAcknowledged(false);
      setUploadFeedback({
        kind: 'success',
        isrConfirmed: Boolean(res.data?.invalidateHomeStageCache || force),
        message: msg,
      });
      notify({
        kind: 'success',
        title: force ? 'FORCE DELETE THÀNH CÔNG' : 'XÓA ASSET MEDIA',
        message: msg,
      });
      if (selectedAssetId === asset.id) {
        setSelectedAssetId(null);
      }
      await loadAssets();
      onRefreshOverview?.();
    } else {
      const lockDetail = parseActiveCampaignLockError(
        asset,
        res.status,
        res.error,
      );
      if (lockDetail && !force) {
        setActiveCampaignLock(lockDetail);
        setForceDeleteAcknowledged(false);
        const lockMsg = `Tài nguyên đang gắn chiến dịch "${lockDetail.campaignName}" (kết thúc: ${formatVnDateTime(lockDetail.endsAt)}). Không thể xóa thường.`;
        setUploadFeedback({
          kind: 'error',
          code: 'ASSET_IN_ACTIVE_CAMPAIGN',
          message: lockMsg,
        });
        notify({
          kind: 'error',
          title: 'KHÓA THAM CHIẾU CHIẾN DỊCH (409)',
          message: lockMsg,
        });
        return;
      }

      const msg = res.error?.message || 'Không thể xóa asset Media này.';
      setUploadFeedback({
        kind: 'error',
        code: res.error?.code,
        message: msg,
      });
      notify({ kind: 'error', title: 'XÓA THẤT BẠI', message: msg });
    }
  };

  const handleAttachToProduct = async () => {
    if (!selectedAsset || !attachProductId) return;
    const url = getAssetPreviewUrl(selectedAsset);
    setAttaching(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/media/${encodeURIComponent(selectedAsset.id)}/attach`,
      {
        method: 'POST',
        body: JSON.stringify({
          productId: attachProductId,
          variantId: attachVariantId || null,
          assetId: selectedAsset.id,
          url: url ?? undefined,
          slot: attachSlot,
        }),
      },
    );
    setAttaching(false);

    if (res.ok) {
      const prodName = selectedAttachProduct?.name ?? attachProductId;
      const msg = `Đã gắn nhanh asset ${selectedAsset.originalKey} vào "${prodName}" (${attachSlot}) và xóa cache Storefront.`;
      setUploadFeedback({ kind: 'success', isrConfirmed: true, message: msg });
      notify({ kind: 'success', title: 'GẮN MEDIA THÀNH CÔNG', message: msg });
      onRefreshOverview?.();
    } else {
      const msg =
        res.error?.message || 'Không thể gắn asset vào SPU / Variant.';
      setUploadFeedback({
        kind: 'error',
        code: res.error?.code,
        message: msg,
      });
      notify({ kind: 'error', title: 'GẮN MEDIA THẤT BẠI', message: msg });
    }
  };

  const previewUrl = selectedAsset ? getAssetPreviewUrl(selectedAsset) : null;

  // Theme tokens
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/30 bg-white text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] focus:border-[#1C1410]';

  return (
    <div data-testid="media-studio-tab" className="space-y-8">
      {/* Dual Upload Pipeline Panel */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <p className={`ledger-eyebrow ${goldTextCls}`}>
          Media Studio v9.0 · Video Trailer MP4/WebM (≤ 25MB), Poster Hero, Editorial, UNC &amp; 3D Rack
        </p>
        <h2 className="font-editorial mt-1 flex flex-wrap items-center gap-2.5 text-3xl">
          <span>Tải lên trực tiếp MinIO · Video Hero, Poster, Editorial &amp; Cutout 3D</span>
          <span className="rounded-full border border-[#B08A4A]/35 px-2.5 py-0.5 font-mono text-xs text-[#8A672C] dark:text-[#EBCF8F]">
            <AnimatedTelemetryNumber value={assets.length} /> assets ·{' '}
            <AnimatedTelemetryNumber value={products.length} /> SPU
          </span>
        </h2>
        <div className="mt-2.5 max-w-md">
          <LiveStreamProgressBar
            percent={uploading ? 68 : assets.length > 0 ? 100 : 12}
            tone={uploading ? 'amber' : 'emerald'}
            height="xs"
            isDark={darkMode}
            label={
              uploading
                ? 'Đang tải trực tiếp lên MinIO & kiểm định Magic Bytes...'
                : 'Pipeline Video MP4/WebM ≤ 25MB, Sharp WebP & MinIO sẵn sàng'
            }
          />
        </div>
        <p className={`mt-1 text-xs ${mutedCls}`}>
          Hỗ trợ kéo-thả trực tiếp Video ngắn (<code>video/mp4</code>, <code>video/webm</code>, tối đa{' '}
          <strong>25 MB</strong>), Poster Hero (<code>HERO_POSTER</code>), ảnh Tạp chí Editorial (
          <code>EDITORIAL_PHOTO</code>), ảnh Ủy nhiệm chi (<code>PAYMENT_ADVICE</code>) và ảnh 2:3 Alpha / 3:4 Flat-Lay.
          Mọi tệp được kiểm định <code>Magic Bytes</code> và bảo vệ khóa tham chiếu <code>409 ASSET_IN_ACTIVE_CAMPAIGN</code>.
        </p>

        <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,360px)_1fr]">
          <div className="space-y-3">
            <label className="block text-xs">
              <span className={`font-medium uppercase tracking-[0.14em] ${goldTextCls}`}>
                Phân loại tài nguyên Media
              </span>
              <select
                value={assetType}
                onChange={(e) => setAssetType(e.target.value as MediaAssetType)}
                aria-label="Chọn loại tài nguyên Media"
                className={`mt-1.5 w-full rounded-2xl border px-3.5 py-2.5 text-xs font-medium outline-none ${inputCls}`}
              >
                <option value={MediaAssetType.HERO_VIDEO}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.HERO_VIDEO]}
                </option>
                <option value={MediaAssetType.HERO_POSTER}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.HERO_POSTER]}
                </option>
                <option value={MediaAssetType.EDITORIAL_PHOTO}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.EDITORIAL_PHOTO]}
                </option>
                <option value={MediaAssetType.PAYMENT_ADVICE}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.PAYMENT_ADVICE]}
                </option>
                <option value={MediaAssetType.PROMO_POSTER}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.PROMO_POSTER]}
                </option>
                <option value={MediaAssetType.RACK_CUTOUT_2_3}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.RACK_CUTOUT_2_3]}
                </option>
                <option value={MediaAssetType.TRYON_FLAT_3_4}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.TRYON_FLAT_3_4]}
                </option>
                <option value={MediaAssetType.STUDIO_LAYER_2_3}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.STUDIO_LAYER_2_3]}
                </option>
                <option value={MediaAssetType.LOOKBOOK_PHOTO}>
                  {MEDIA_ASSET_TYPE_LABELS[MediaAssetType.LOOKBOOK_PHOTO]}
                </option>
              </select>
            </label>

            <div className="flex flex-wrap gap-1.5 text-[10.5px]">
              {[
                { type: MediaAssetType.HERO_VIDEO, label: 'Video Hero ≤25MB' },
                { type: MediaAssetType.HERO_POSTER, label: 'Poster Hero' },
                { type: MediaAssetType.EDITORIAL_PHOTO, label: 'Ảnh Editorial' },
                { type: MediaAssetType.PAYMENT_ADVICE, label: 'Ủy nhiệm chi UNC' },
                { type: MediaAssetType.RACK_CUTOUT_2_3, label: 'Cutout 3D' },
              ].map((preset) => (
                <button
                  key={preset.type}
                  type="button"
                  onClick={() => setAssetType(preset.type)}
                  className={`rounded-full border px-2.5 py-1 transition-colors ${
                    assetType === preset.type
                      ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                      : 'border-[#B08A4A]/35 hover:border-[#B08A4A]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {/* Drag-and-Drop Direct Upload Dropzone */}
          <div
            data-testid="media-dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragActive(true);
            }}
            onDragLeave={() => setIsDragActive(false)}
            onDrop={(e) => void handleDropFile(e)}
            className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed p-5 text-center transition-colors ${
              isDragActive
                ? 'border-[#B08A4A] bg-[#B08A4A]/15'
                : darkMode
                  ? 'border-[#B08A4A]/35 bg-[#140E0A]/70'
                  : 'border-[#B08A4A]/40 bg-[#FBF7EF]/75'
            }`}
          >
            <p className="text-xs font-semibold">
              {assetType === MediaAssetType.HERO_VIDEO
                ? 'Kéo-thả Video Trailer MP4 / WebM (≤ 25 MB) vào đây'
                : `Kéo-thả tệp ảnh (${assetType}) trực tiếp lên MinIO`}
            </p>
            <p className={`mt-1 text-[11px] ${mutedCls}`}>
              {assetType === MediaAssetType.HERO_VIDEO
                ? 'Định dạng hỗ trợ: video/mp4, video/webm · Tối đa 25 MB · Tự động kiểm tra Magic Bytes'
                : 'Định dạng hỗ trợ: JPG, PNG, WebP (hoặc kéo-thả Video MP4/WebM để tự nhận HERO_VIDEO)'}
            </p>
            <label
              className={`mt-3 inline-flex cursor-pointer items-center gap-2 rounded-full px-5 py-2 text-xs uppercase tracking-[0.16em] hover:opacity-90 ${
                darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410] font-semibold'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
              }`}
            >
              {uploading
                ? 'Đang tải lên MinIO...'
                : assetType === MediaAssetType.HERO_VIDEO
                  ? 'Chọn tệp Video MP4 / WebM'
                  : 'Chọn tệp Media để tải lên'}
              <input
                type="file"
                accept={
                  assetType === MediaAssetType.HERO_VIDEO
                    ? 'video/mp4,video/webm,.mp4,.webm'
                    : 'image/*,video/mp4,video/webm,.jpg,.jpeg,.png,.webp,.mp4,.webm'
                }
                disabled={uploading}
                onChange={(e) => void handleFileChange(e)}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {/* 409 ASSET_IN_ACTIVE_CAMPAIGN Reference Lock & SUPER_ADMIN Force Delete Panel */}
        {activeCampaignLock ? (
          <div
            role="alert"
            data-testid="media-active-campaign-lock-alert"
            className={`mt-5 rounded-2xl border-2 p-5 text-xs ${
              darkMode
                ? 'border-rose-500/60 bg-rose-950/50 text-rose-100'
                : 'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#5B1C1C]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-[#8B2E2E] px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase text-white">
                  HTTP 409 · ASSET_IN_ACTIVE_CAMPAIGN
                </span>
                <strong className="text-sm">
                  Tài nguyên đang được sử dụng trong chiến dịch đang phát sóng
                </strong>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveCampaignLock(null);
                  setForceDeleteAcknowledged(false);
                }}
                className="rounded-full border border-current/30 px-2.5 py-0.5 text-[11px] hover:opacity-80"
              >
                Đóng cảnh báo
              </button>
            </div>

            <div className="mt-3 grid gap-2 rounded-xl border border-current/20 bg-black/5 p-3 sm:grid-cols-3 dark:bg-black/25">
              <div>
                <span className="block text-[10px] uppercase opacity-75">
                  Chiến dịch đang sử dụng
                </span>
                <strong className="text-xs">{activeCampaignLock.campaignName}</strong>
              </div>
              <div>
                <span className="block text-[10px] uppercase opacity-75">
                  Thời điểm kết thúc (endsAt · Giờ VN)
                </span>
                <strong className="whitespace-nowrap tabular-nums text-xs">
                  {formatVnDateTime(activeCampaignLock.endsAt)}
                </strong>
              </div>
              <div>
                <span className="block text-[10px] uppercase opacity-75">
                  Hero Slot / Chính sách khi mất video
                </span>
                <strong className="font-mono text-[11px]">
                  {activeCampaignLock.slotIds.length > 0
                    ? `${activeCampaignLock.slotIds.length} slot`
                    : 'Đang gắn Hero Stage'}
                  {activeCampaignLock.policies.length > 0
                    ? ` · ${activeCampaignLock.policies.join(', ')}`
                    : ''}
                </strong>
              </div>
            </div>

            <p className="mt-2.5 leading-relaxed">
              {activeCampaignLock.message} Khi thực hiện xóa cưỡng bức, hệ thống sẽ kích hoạt
              chính sách <code>on_video_missing_policy</code>:{' '}
              <code>AUTO_UNPUBLISH_HERO</code> (tự động gỡ Hero chiến dịch về Sân khấu Mặc định)
              hoặc <code>FALLBACK_TO_POSTER</code> (tự động chuyển sang ảnh Poster tĩnh), đồng thời
              xóa tức thì bộ nhớ đệm <code>storefront:home-stage*</code> và ghi vết{' '}
              <code>FORCE_DELETE_ACTIVE_ASSET</code> vào Audit Logs.
            </p>

            {canForceDelete ? (
              <div className="mt-4 space-y-2.5 border-t border-current/20 pt-3">
                <label className="flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={forceDeleteAcknowledged}
                    onChange={(e) => setForceDeleteAcknowledged(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-[#8B2E2E]"
                  />
                  <span>
                    Tôi (<strong>SUPER_ADMIN</strong>) đã hiểu rõ tác động của{' '}
                    <code>on_video_missing_policy</code> tới Trang chủ Storefront và xác nhận
                    cưỡng bức xóa asset <code>{activeCampaignLock.assetKey}</code>.
                  </span>
                </label>

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    data-testid="media-force-delete-btn"
                    disabled={
                      !forceDeleteAcknowledged ||
                      !mfaVerified ||
                      forceDeleting ||
                      !selectedAsset
                    }
                    onClick={() => {
                      if (selectedAsset) {
                        void handleDeleteAsset(selectedAsset, true);
                      }
                    }}
                    className="shrink-0 rounded-full bg-[#8B2E2E] px-4 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {forceDeleting
                      ? 'Đang cưỡng bức xóa (?force=true)...'
                      : 'Xóa cưỡng bức (Force Delete + 2FA)'}
                  </button>
                  {!mfaVerified ? (
                    <span className="text-[11px] font-semibold">
                      Yêu cầu phiên SUPER_ADMIN đã xác thực 2FA (mfaVerified: true).
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="mt-3 rounded-xl border border-current/20 bg-black/5 px-3 py-2 text-[11px] font-medium dark:bg-black/25">
                Quyền hiện tại không đủ để Xóa cưỡng bức. Chỉ <strong>SUPER_ADMIN + 2FA</strong> mới
                được phép gửi <code>?force=true</code> khi tài nguyên đang thuộc chiến dịch đang hoạt động.
              </p>
            )}
          </div>
        ) : null}

        {uploadFeedback ? (
          <div
            role="status"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              uploadFeedback.kind === 'success'
                ? darkMode
                  ? 'border-emerald-500/45 bg-emerald-950/50 text-emerald-200'
                  : 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                : darkMode
                  ? 'border-rose-500/45 bg-rose-950/50 text-rose-200'
                  : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {uploadFeedback.isrConfirmed ? (
              <span className="mr-2 inline-flex items-center rounded-full bg-[#1E4B32] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-white">
                Redis + On-Demand ISR OK
              </span>
            ) : null}
            {uploadFeedback.code ? (
              <strong className="mr-2 font-mono">[{uploadFeedback.code}]</strong>
            ) : null}
            {uploadFeedback.message}
          </div>
        ) : null}
      </section>

      {/* Interactive Visual Anchor Calibrator + Live Brass Rack Hanger Preview */}
      <section
        data-testid="visual-anchor-calibrator"
        className={`rounded-3xl border p-6 ${cardCls}`}
      >
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#B08A4A]/20 pb-5">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Visual Anchor Calibrator (2:3) · Đồng bộ Sào Treo 3D &amp; Pixel BoundingBox
            </p>
            <h3 className="font-editorial mt-1 text-3xl">
              Hiệu chỉnh tâm móc treo, Tọa độ BoundingBox &amp; Gắn nhanh SPU
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              Kéo thả tâm đồng thau bên trái để định vị{' '}
              <code>(hangerAnchorX, hangerAnchorY)</code>, kiểm tra vùng pixel{' '}
              <code>boundingBoxJsonb</code> và gắn trực tiếp vào SPU / Variant.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowBboxOverlay((prev) => !prev)}
              className={`rounded-full border px-3.5 py-1.5 text-xs transition-colors ${
                showBboxOverlay
                  ? 'border-[#B08A4A] bg-[#B08A4A]/18 text-[#8A672C] dark:text-[#EBCF8F]'
                  : 'border-[#B08A4A]/35'
              }`}
            >
              {showBboxOverlay ? 'Đang hiện khung BBox' : 'Hiện khung BBox'}
            </button>

            <button
              type="button"
              onClick={() => setSwayPreviewEnabled((prev) => !prev)}
              className={`rounded-full border px-4 py-1.5 text-xs transition-colors ${
                swayPreviewEnabled
                  ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                  : 'border-[#B08A4A]/40'
              }`}
            >
              {swayPreviewEnabled
                ? 'Đang bật mô phỏng đung đưa'
                : 'Bật mô phỏng đung đưa'}
            </button>
          </div>
        </div>

        <div className="mt-6 grid gap-6 lg:grid-cols-2 xl:grid-cols-[290px_290px_minmax(0,1fr)]">
          {/* Column 1: Interactive 2:3 Crosshair Calibration Stage */}
          <div>
            <p className={`text-[11px] font-medium uppercase tracking-[0.16em] ${goldTextCls}`}>
              1. Khung căn chỉnh tâm (Kéo thả)
            </p>

            <div
              ref={stageRef}
              data-testid="visual-anchor-stage"
              tabIndex={0}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 0.02 : 0.005;
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  setAnchorX((x) => Number(Math.max(0, x - step).toFixed(4)));
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  setAnchorX((x) => Number(Math.min(1, x + step).toFixed(4)));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setAnchorY((y) => Number(Math.max(0, y - step).toFixed(4)));
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setAnchorY((y) => Number(Math.min(1, y + step).toFixed(4)));
                }
              }}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setDragging(true);
                updateCrosshairFromPointer(e, stageRef.current);
              }}
              onPointerMove={(e) => {
                if (!dragging) return;
                updateCrosshairFromPointer(e, stageRef.current);
              }}
              onPointerUp={(e) => {
                e.currentTarget.releasePointerCapture(e.pointerId);
                setDragging(false);
              }}
              className="relative mt-3 aspect-[2/3] w-full cursor-crosshair select-none overflow-hidden rounded-2xl border border-[#B08A4A]/45 bg-[#1C1410] focus:outline-none focus:ring-2 focus:ring-[#EBCF8F]"
              style={{
                backgroundImage:
                  'radial-gradient(rgba(235,207,143,0.16) 1px, transparent 1px)',
                backgroundSize: '18px 18px',
              }}
            >
              <div
                className="pointer-events-none absolute right-0 left-0 top-[6%] z-10 h-1 opacity-75"
                style={{
                  background:
                    'linear-gradient(180deg, #F8E5B8 0%, #C59B56 60%, #735420 100%)',
                }}
              />
              {previewUrl ? (
                isVideoAsset(selectedAsset) ? (
                  <video
                    src={previewUrl}
                    controls
                    muted
                    playsInline
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <img
                    src={previewUrl}
                    alt="Garment cutout calibration canvas"
                    draggable={false}
                    className="pointer-events-none h-full w-full object-contain"
                  />
                )
              ) : (
                <div className="flex h-full items-center justify-center p-6 text-center text-xs text-[#EBCF8F]/70">
                  Chọn hoặc tải lên 1 ảnh 2:3 hoặc Video Hero để xem trước
                </div>
              )}

              {/* Pixel-Computed BoundingBox Visual Overlay */}
              {showBboxOverlay &&
              selectedBoundingBox &&
              selectedBoundingBox.normalizedX !== null &&
              selectedBoundingBox.normalizedY !== null &&
              selectedBoundingBox.normalizedWidth !== null &&
              selectedBoundingBox.normalizedHeight !== null ? (
                <div
                  data-testid="media-bbox-overlay"
                  className="pointer-events-none absolute z-10 rounded-sm border border-dashed border-emerald-400/90 bg-emerald-400/10"
                  style={{
                    left: `${selectedBoundingBox.normalizedX * 100}%`,
                    top: `${selectedBoundingBox.normalizedY * 100}%`,
                    width: `${selectedBoundingBox.normalizedWidth * 100}%`,
                    height: `${selectedBoundingBox.normalizedHeight * 100}%`,
                  }}
                />
              ) : null}

              {/* Brass Crosshair Overlay */}
              <div
                className="pointer-events-none absolute top-0 bottom-0 w-px bg-[#EBCF8F]/75"
                style={{ left: `${anchorX * 100}%` }}
              />
              <div
                className="pointer-events-none absolute right-0 left-0 h-px bg-[#EBCF8F]/75"
                style={{ top: `${anchorY * 100}%` }}
              />
              <div
                className="pointer-events-none absolute -ml-3 -mt-3 flex h-6 w-6 items-center justify-center rounded-full border-2 border-[#EBCF8F] bg-[#1C1410]/85 text-[10px] text-[#EBCF8F] shadow"
                style={{ left: `${anchorX * 100}%`, top: `${anchorY * 100}%` }}
              >
                +
              </div>
            </div>
          </div>

          {/* Column 2: Live 2:3 Brass Rack Hanger Preview */}
          <div>
            <p className={`text-[11px] font-medium uppercase tracking-[0.16em] ${goldTextCls}`}>
              2. Xem trước trên Sào Treo Đồng Thau
            </p>

            <div
              ref={brassPreviewRef}
              data-testid="visual-anchor-brass-preview"
              aria-label="Xem trước trang phục treo trên sào đồng thau 2:3"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setDraggingPreview(true);
                updateCrosshairFromPointer(e, brassPreviewRef.current);
              }}
              onPointerMove={(e) => {
                if (!draggingPreview) return;
                updateCrosshairFromPointer(e, brassPreviewRef.current);
              }}
              onPointerUp={(e) => {
                e.currentTarget.releasePointerCapture(e.pointerId);
                setDraggingPreview(false);
              }}
              className="relative mt-3 aspect-[2/3] w-full cursor-grab select-none overflow-hidden rounded-2xl border border-[#B08A4A]/45 bg-[#1C1410] active:cursor-grabbing"
              style={{
                backgroundImage:
                  'radial-gradient(circle at 50% 24%, rgba(235,207,143,0.22), rgba(28,20,16,0.96) 68%)',
              }}
            >
              <div
                className="pointer-events-none absolute right-0 left-0 top-[7%] z-20 h-2.5 shadow-[0_3px_12px_rgba(0,0,0,0.55)]"
                style={{
                  background:
                    'linear-gradient(180deg, #F8E5B8 0%, #C59B56 48%, #735420 100%)',
                }}
              />
              <svg
                viewBox="0 0 120 70"
                aria-hidden="true"
                className="pointer-events-none absolute left-1/2 top-[4.5%] z-20 h-14 w-24 -translate-x-1/2"
              >
                <ellipse
                  cx="60"
                  cy="14"
                  rx="7"
                  ry="9"
                  fill="none"
                  stroke="#EBCF8F"
                  strokeWidth="3.2"
                />
                <path
                  d="M 60 22 L 60 39 C 60 44, 65 47, 65 51 C 65 56, 55 56, 55 51"
                  fill="none"
                  stroke="#EBCF8F"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                />
                <path
                  d="M 60 46 L 26 62 M 60 46 L 94 62"
                  fill="none"
                  stroke="#B08A4A"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                />
                <circle cx="60" cy="49" r="3" fill="#F8E5B8" />
              </svg>

              {previewUrl ? (
                isVideoAsset(selectedAsset) ? (
                  <div className="flex h-full flex-col items-center justify-center p-5 text-center text-xs text-[#EBCF8F]">
                    <span className="rounded-full border border-[#EBCF8F]/40 bg-[#B08A4A]/20 px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em]">
                      HERO VIDEO ASSET
                    </span>
                    <p className="mt-3 font-mono text-[11px] opacity-90">
                      {selectedAsset?.mimeType} · {formatBytesVi(selectedAsset?.sizeBytes ?? 0)}
                    </p>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-[#EBCF8F]/75">
                      Video Hero được gắn trong <strong>Chiến dịch &amp; Flash Sale → Dynamic Hero Stage</strong>.
                      Khi xóa video đang phát sóng sẽ kích hoạt khóa 409 bảo vệ chiến dịch.
                    </p>
                  </div>
                ) : (
                  <div
                    className="pointer-events-none absolute left-1/2 top-[17.5%] z-10 aspect-[2/3] w-[76%]"
                    style={{
                      transformOrigin: `${anchorX * 100}% ${anchorY * 100}%`,
                      transform: `translate(${-anchorX * 100}%, ${-anchorY * 100}%) rotate(${swayAngleDeg.toFixed(2)}deg)`,
                    }}
                  >
                    <img
                      src={previewUrl}
                      alt="Xem trước móc treo sào đồng thau"
                      draggable={false}
                      className="h-full w-full object-contain drop-shadow-[0_14px_24px_rgba(0,0,0,0.65)]"
                    />
                  </div>
                )
              ) : (
                <div className="flex h-full items-center justify-center p-6 text-center text-xs text-[#EBCF8F]/65">
                  Chọn ảnh 2:3 để xem mô phỏng treo thực tế trên thanh đồng thau
                </div>
              )}

              <div className="pointer-events-none absolute right-2.5 bottom-2.5 left-2.5 z-30 flex items-center justify-between rounded-xl border border-[#EBCF8F]/25 bg-[#1C1410]/80 px-3 py-1.5 font-mono text-[10px] text-[#EBCF8F] backdrop-blur-sm">
                <span>X: {anchorX.toFixed(3)}</span>
                <span>Y: {anchorY.toFixed(3)}</span>
                <span>Z: {layerZHint}</span>
              </div>
            </div>
          </div>

          {/* Column 3: Controls, Pixel BoundingBox Telemetry, Quick Attach & Asset Library */}
          <div className="flex flex-col justify-between space-y-5 lg:col-span-2 xl:col-span-1">
            <div className="space-y-4">
              {/* Anchor Inputs */}
              <div className="grid gap-3 sm:grid-cols-3">
                <label className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <span className={`block text-[10px] uppercase tracking-[0.16em] ${goldTextCls}`}>
                    hangerAnchorX
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    value={anchorX}
                    onChange={(e) =>
                      setAnchorX(
                        Math.min(1, Math.max(0, Number(e.target.value) || 0)),
                      )
                    }
                    className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-sm font-semibold outline-none ${inputCls}`}
                  />
                </label>

                <label className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <span className={`block text-[10px] uppercase tracking-[0.16em] ${goldTextCls}`}>
                    hangerAnchorY
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    value={anchorY}
                    onChange={(e) =>
                      setAnchorY(
                        Math.min(1, Math.max(0, Number(e.target.value) || 0)),
                      )
                    }
                    className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-sm font-semibold outline-none ${inputCls}`}
                  />
                </label>

                <label className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <span className={`block text-[10px] uppercase tracking-[0.16em] ${goldTextCls}`}>
                    layerZHint
                  </span>
                  <input
                    type="number"
                    value={layerZHint}
                    onChange={(e) => setLayerZHint(Number(e.target.value))}
                    className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-sm font-semibold outline-none ${inputCls}`}
                  />
                </label>
              </div>

              {/* Save Anchor + Delete Selected Asset */}
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  data-testid="visual-anchor-save-btn"
                  disabled={!selectedAsset || savingAnchor}
                  onClick={() => void handleSaveSpatialMetadata()}
                  className={`rounded-full px-5 py-2.5 text-xs font-medium uppercase tracking-[0.14em] transition-opacity hover:opacity-90 disabled:opacity-40 ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410] font-semibold'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  {savingAnchor
                    ? 'Đang lưu & làm mới ISR...'
                    : 'Lưu tọa độ neo & Làm mới Storefront'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAnchorX(0.5);
                    setAnchorY(0.06);
                    setLayerZHint(10);
                  }}
                  className="rounded-full border border-[#B08A4A]/40 px-3.5 py-2.5 text-xs"
                >
                  Chuẩn (0.50, 0.06)
                </button>

                {selectedAsset ? (
                  confirmDeleteId === selectedAsset.id ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="media-delete-confirm-btn"
                        disabled={deletingId === selectedAsset.id}
                        onClick={() => void handleDeleteAsset(selectedAsset)}
                        className="rounded-full bg-[#8B2E2E] px-3.5 py-2 text-xs font-semibold text-white"
                      >
                        {deletingId === selectedAsset.id
                          ? 'Đang xóa...'
                          : 'Xác nhận xóa Asset'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-full border border-[#B08A4A]/40 px-3 py-2 text-xs"
                      >
                        Hủy
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid="media-delete-asset-btn"
                      onClick={() => setConfirmDeleteId(selectedAsset.id)}
                      className="rounded-full border border-[#8B2E2E]/50 px-3.5 py-2.5 text-xs text-[#8B2E2E] hover:bg-[#8B2E2E]/10 dark:text-rose-300"
                    >
                      Xóa Asset
                    </button>
                  )
                ) : null}
              </div>

              {/* Pixel-Computed BoundingBox Telemetry Panel */}
              <div
                data-testid="media-bbox-telemetry"
                className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
                    Pixel-Computed boundingBoxJsonb
                  </p>
                  {selectedBoundingBox ? (
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[9.5px] font-semibold ${
                        selectedBoundingBox.computedFromPixels
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                      }`}
                    >
                      {selectedBoundingBox.computedFromPixels
                        ? 'COMPUTED FROM PIXELS'
                        : 'METADATA'}
                    </span>
                  ) : null}
                </div>

                {selectedBoundingBox ? (
                  <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-4">
                    <div>
                      <span className={`block text-[9.5px] ${mutedCls}`}>
                        Pixel (x, y)
                      </span>
                      <strong>
                        {selectedBoundingBox.x ?? '—'}, {selectedBoundingBox.y ?? '—'}
                      </strong>
                    </div>
                    <div>
                      <span className={`block text-[9.5px] ${mutedCls}`}>
                        Size (w × h)
                      </span>
                      <strong>
                        {selectedBoundingBox.width ?? '—'} ×{' '}
                        {selectedBoundingBox.height ?? '—'} px
                      </strong>
                    </div>
                    <div>
                      <span className={`block text-[9.5px] ${mutedCls}`}>
                        Norm (x, y)
                      </span>
                      <strong>
                        {selectedBoundingBox.normalizedX !== null
                          ? selectedBoundingBox.normalizedX.toFixed(3)
                          : '—'}
                        ,{' '}
                        {selectedBoundingBox.normalizedY !== null
                          ? selectedBoundingBox.normalizedY.toFixed(3)
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <span className={`block text-[9.5px] ${mutedCls}`}>
                        Norm (w × h)
                      </span>
                      <strong>
                        {selectedBoundingBox.normalizedWidth !== null
                          ? selectedBoundingBox.normalizedWidth.toFixed(3)
                          : '—'}{' '}
                        ×{' '}
                        {selectedBoundingBox.normalizedHeight !== null
                          ? selectedBoundingBox.normalizedHeight.toFixed(3)
                          : '—'}
                      </strong>
                    </div>
                  </div>
                ) : (
                  <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                    Chưa có tọa độ <code>boundingBoxJsonb</code> cho asset này
                    (tải ảnh mới qua Sharp Pipeline để tự động tính từ pixel thực).
                  </p>
                )}
              </div>

              {/* 1-Click Quick Attach to SPU / Variant */}
              <div
                data-testid="media-quick-attach-panel"
                className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}
              >
                <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
                  Gắn nhanh vào SPU / Variant · POST /api/v1/admin/media/:assetId/attach
                </p>
                <div className="mt-2.5 grid gap-2 sm:grid-cols-3">
                  <select
                    value={attachProductId}
                    onChange={(e) => setAttachProductId(e.target.value)}
                    aria-label="Chọn SPU cần gắn ảnh"
                    className={`rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                  >
                    {products.length === 0 ? (
                      <option value="">Đang tải SPU...</option>
                    ) : (
                      products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))
                    )}
                  </select>

                  <select
                    value={attachVariantId}
                    onChange={(e) => setAttachVariantId(e.target.value)}
                    aria-label="Chọn Variant màu sắc"
                    className={`rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                  >
                    <option value="">Toàn bộ SPU / Mặc định</option>
                    {(selectedAttachProduct?.variants ?? []).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.colorName} ({v.colorHex})
                      </option>
                    ))}
                  </select>

                  <select
                    value={attachSlot}
                    onChange={(e) =>
                      setAttachSlot(e.target.value as AttachSlotKey)
                    }
                    aria-label="Chọn vị trí hiển thị ảnh"
                    className={`rounded-xl border px-2.5 py-1.5 font-mono text-[11px] outline-none ${inputCls}`}
                  >
                    <option value="RACK_FRONT">RACK_FRONT (Sào 3D trước)</option>
                    <option value="RACK_BACK">RACK_BACK (Sào 3D sau)</option>
                    <option value="TRYON_FLAT">TRYON_FLAT (Ảnh thử đồ AI)</option>
                    <option value="STUDIO_LAYER">STUDIO_LAYER (Mix &amp; Match)</option>
                    <option value="LOOKBOOK_MAIN">LOOKBOOK_MAIN (Ảnh chính PDP)</option>
                  </select>
                </div>

                <div className="mt-2.5 flex items-center justify-between gap-2">
                  <span className={`truncate font-mono text-[10px] ${mutedCls}`}>
                    {selectedAsset
                      ? `Asset: ${selectedAsset.originalKey}`
                      : 'Chưa chọn asset'}
                  </span>
                  <button
                    type="button"
                    data-testid="media-quick-attach-btn"
                    disabled={!selectedAsset || !attachProductId || attaching}
                    onClick={() => void handleAttachToProduct()}
                    className={`shrink-0 rounded-full px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] disabled:opacity-45 ${
                      darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    {attaching ? 'Đang gắn...' : 'Gắn nhanh vào SPU / Variant'}
                  </button>
                </div>
              </div>
            </div>

            {/* Asset Library Picker with Multi-Category Filters & Search */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Thư viện Media ({visibleAssets.length} / {assets.length})
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setLibraryFilter('ALL')}
                    className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                      libraryFilter === 'ALL'
                        ? 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/35'
                    }`}
                  >
                    Tất cả ({assets.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setLibraryFilter('HERO_MEDIA')}
                    className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                      libraryFilter === 'HERO_MEDIA'
                        ? 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/35'
                    }`}
                  >
                    Hero Video &amp; Poster ({heroMediaCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setLibraryFilter('EDITORIAL_UNC')}
                    className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                      libraryFilter === 'EDITORIAL_UNC'
                        ? 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/35'
                    }`}
                  >
                    Editorial &amp; UNC ({editorialUncCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setLibraryFilter('RACK_ONLY')}
                    className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                      libraryFilter === 'RACK_ONLY'
                        ? 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/35'
                    }`}
                  >
                    RACK_CUTOUT_2_3 ({rackAssetsCount})
                  </button>
                </div>
              </div>

              <div className="mt-2.5">
                <input
                  type="search"
                  value={librarySearch}
                  onChange={(e) => setLibrarySearch(e.target.value)}
                  placeholder="Tìm theo tên file, loại asset (HERO_VIDEO, PAYMENT_ADVICE...) hoặc MIME..."
                  className={`w-full rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                />
              </div>

              <div className="mt-3 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                <div className="grid gap-2 p-2.5 sm:grid-cols-2">
                  {assetsPag.paginatedItems.map((asset) => {
                    const active = selectedAsset?.id === asset.id;
                    const thumbUrl = getAssetPreviewUrl(asset);
                    const videoItem = isVideoAsset(asset);
                    return (
                      <button
                        key={asset.id}
                        type="button"
                        onClick={() => selectAssetForCalibration(asset)}
                        className={`flex items-center gap-2.5 rounded-2xl border p-2.5 text-left text-xs transition-colors ${
                          active
                            ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                            : `${subCardCls} hover:border-[#8A672C]`
                        }`}
                      >
                        {thumbUrl ? (
                          videoItem ? (
                            <div className="flex h-12 w-10 shrink-0 flex-col items-center justify-center rounded-lg bg-[#1C1410] font-mono text-[9px] font-bold text-[#EBCF8F]">
                              <span>MP4</span>
                              <span className="opacity-70">▶</span>
                            </div>
                          ) : (
                            <img
                              src={thumbUrl}
                              alt={asset.originalKey}
                              className="h-12 w-8 shrink-0 rounded-lg bg-[#1C1410]/85 object-contain p-0.5"
                            />
                          )
                        ) : (
                          <div className="h-12 w-8 shrink-0 rounded-lg bg-[#1C1410]/15" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1 font-mono text-[10px]">
                            <span className="truncate">{asset.assetType}</span>
                            <span className="shrink-0 whitespace-nowrap tabular-nums">
                              {formatBytesVi(asset.sizeBytes)}
                            </span>
                          </div>
                          <p
                            className="mt-0.5 truncate font-mono text-[11px] opacity-80"
                            title={asset.originalKey}
                          >
                            {asset.originalKey}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
                <PaginationBar
                  page={assetsPag.page}
                  pageSize={assetsPag.pageSize}
                  totalItems={assetsPag.totalItems}
                  onPageChange={assetsPag.setPage}
                  onPageSizeChange={assetsPag.setPageSize}
                  pageSizeOptions={assetsPag.pageSizeOptions}
                  itemLabel="tài nguyên Media"
                  compact
                />
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
