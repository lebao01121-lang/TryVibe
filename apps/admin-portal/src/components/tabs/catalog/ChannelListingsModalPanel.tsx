'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  ALL_O2O_INTERACTION_CHANNELS,
  ChannelShortlinkTargetChannel,
  O2O_CHANNEL_POLICY_META,
  isAllowedShortlinkTargetUrl,
  type CatalogChannelListing,
  type ChannelShortlink,
  type ChannelShortlinkStats,
  type O2OInteractionChannel,
  type UpsertChannelListingRequest,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import {
  asNullableStr as asStringOrNull,
  asRecord,
  formatDateTimeVi as formatDateTimeViBase,
} from '@/lib/admin-format';
import {
  STANDARD_TABLE_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import {
  adminFetch,
  buildQueryString,
  extractList,
  extractPaginatedList,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { emitPortalToast } from '../../PortalToastBanner';

export interface ChannelListingProductOption {
  id: string;
  name: string;
  slug?: string;
  thumbnailUrl?: string | null;
  ogImageUrl?: string | null;
  variants?: ReadonlyArray<{
    id: string;
    colorName?: string;
    lookbookMainUrl?: string | null;
    rackFrontUrl?: string | null;
    skus?: ReadonlyArray<{
      id: string;
      skuCode: string;
      sizeCode?: string;
    }>;
  }>;
}

export interface ChannelListingsModalPanelProps {
  products?: readonly ChannelListingProductOption[];
  canWrite: boolean;
  darkMode?: boolean;
  onNotify?: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
}

export type ChannelListingsSubView = 'LISTINGS' | 'SHORTLINKS';
export type ChannelListingActiveFilter = 'ALL' | 'ACTIVE' | 'INACTIVE';

export interface ChannelListingFormState {
  productId: string;
  variantId: string;
  skuId: string;
  storefrontUrl: string;
  shopeeUrl: string;
  shopeeItemId?: string;
  shopeeModelId?: string;
  lazadaUrl: string;
  tiktokShopProductId: string;
  tiktokShopSkuId?: string;
  isActive: boolean;
}

export const EMPTY_CHANNEL_LISTING_FORM: ChannelListingFormState = {
  productId: '',
  variantId: '',
  skuId: '',
  storefrontUrl: '',
  shopeeUrl: '',
  shopeeItemId: '',
  shopeeModelId: '',
  lazadaUrl: '',
  tiktokShopProductId: '',
  tiktokShopSkuId: '',
  isActive: true,
};

export const SHORTLINK_TARGET_CHANNEL_LABELS_VI: Readonly<
  Record<ChannelShortlinkTargetChannel, string>
> = {
  [ChannelShortlinkTargetChannel.STOREFRONT]: 'Website Storefront',
  [ChannelShortlinkTargetChannel.SHOPEE]: 'Shopee Shop',
  [ChannelShortlinkTargetChannel.LAZADA]: 'Lazada Mall',
  [ChannelShortlinkTargetChannel.TIKTOK_SHOP]: 'TikTok Shop',
};

const formatDateTimeVi = (iso: string | null | undefined): string =>
  formatDateTimeViBase(iso, { variant: 'shortYear' });

export function normalizeChannelListingRow(raw: unknown): CatalogChannelListing | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = String(rec.id ?? '').trim();
  const productId = String(rec.productId ?? rec.product_id ?? '').trim();
  if (!id || !productId) return null;

  const availRaw = rec.availableQty ?? rec.available_qty;
  const availableQty =
    availRaw === null || availRaw === undefined || availRaw === ''
      ? null
      : Math.max(0, Math.floor(Number(availRaw) || 0));

  return {
    id,
    productId,
    variantId: asStringOrNull(rec.variantId ?? rec.variant_id),
    skuId: asStringOrNull(rec.skuId ?? rec.sku_id),
    skuCode: asStringOrNull(rec.skuCode ?? rec.sku_code),
    productName: asStringOrNull(rec.productName ?? rec.product_name),
    productSlug: asStringOrNull(rec.productSlug ?? rec.product_slug),
    colorName: asStringOrNull(rec.colorName ?? rec.color_name),
    sizeCode: asStringOrNull(rec.sizeCode ?? rec.size_code),
    storefrontUrl: asStringOrNull(rec.storefrontUrl ?? rec.storefront_url),
    shopeeUrl: asStringOrNull(rec.shopeeUrl ?? rec.shopee_url),
    shopeeItemId: asStringOrNull(rec.shopeeItemId ?? rec.shopee_item_id),
    shopeeModelId: asStringOrNull(rec.shopeeModelId ?? rec.shopee_model_id),
    lazadaUrl: asStringOrNull(rec.lazadaUrl ?? rec.lazada_url),
    tiktokShopProductId: asStringOrNull(
      rec.tiktokShopProductId ?? rec.tiktok_shop_product_id,
    ),
    tiktokShopSkuId: asStringOrNull(
      rec.tiktokShopSkuId ?? rec.tiktok_shop_sku_id,
    ),
    isActive:
      typeof rec.isActive === 'boolean'
        ? rec.isActive
        : typeof rec.is_active === 'boolean'
          ? rec.is_active
          : true,
    availableQty,
    inStock:
      typeof rec.inStock === 'boolean'
        ? rec.inStock
        : availableQty !== null
          ? availableQty > 0
          : undefined,
    updatedBy: asStringOrNull(rec.updatedBy ?? rec.updated_by),
    createdAt: String(rec.createdAt ?? rec.created_at ?? new Date().toISOString()),
    updatedAt: String(rec.updatedAt ?? rec.updated_at ?? new Date().toISOString()),
  };
}

export function normalizeShortlinkRow(raw: unknown): ChannelShortlink | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const code = String(rec.code ?? '').trim();
  const productId = String(rec.productId ?? rec.product_id ?? '').trim();
  const targetUrl = String(rec.targetUrl ?? rec.target_url ?? '').trim();
  if (!code || !targetUrl) return null;

  const rawTarget = String(
    rec.targetChannel ?? rec.target_channel ?? ChannelShortlinkTargetChannel.STOREFRONT,
  ).toUpperCase();
  const targetChannel = (
    Object.values(ChannelShortlinkTargetChannel).includes(
      rawTarget as ChannelShortlinkTargetChannel,
    )
      ? rawTarget
      : ChannelShortlinkTargetChannel.STOREFRONT
  ) as ChannelShortlinkTargetChannel;

  const rawSource = String(
    rec.sourceChannel ?? rec.source_channel ?? 'WEB_STOREFRONT',
  ).toUpperCase();
  const sourceChannel = (
    ALL_O2O_INTERACTION_CHANNELS.includes(rawSource as O2OInteractionChannel)
      ? rawSource
      : 'WEB_STOREFRONT'
  ) as O2OInteractionChannel;

  return {
    code,
    productId: productId || 'unknown',
    skuId: asStringOrNull(rec.skuId ?? rec.sku_id),
    targetChannel,
    targetUrl,
    shortUrl: asStringOrNull(rec.shortUrl ?? rec.short_url) ?? `/go/${code}`,
    sourceChannel,
    sourceSessionId: asStringOrNull(rec.sourceSessionId ?? rec.source_session_id),
    clickCount: Math.max(0, Math.floor(Number(rec.clickCount ?? rec.click_count ?? 0) || 0)),
    lastClickedAt: asStringOrNull(rec.lastClickedAt ?? rec.last_clicked_at),
    createdAt: String(rec.createdAt ?? rec.created_at ?? new Date().toISOString()),
  };
}

export interface NormalizedShortlinkStatsPayload {
  summary: ChannelShortlinkStats;
  items: ChannelShortlink[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export function normalizeShortlinkStatsResponse(
  data: unknown,
  fallbackLimit = 10,
): NormalizedShortlinkStatsPayload {
  const rec = asRecord(data) ?? {};
  const paginated = extractPaginatedList<unknown>(
    data,
    ['items', 'topShortlinks', 'shortlinks'],
    fallbackLimit,
  );
  const items = paginated.items
    .map(normalizeShortlinkRow)
    .filter((row): row is ChannelShortlink => Boolean(row));

  const clicksBySourceChannel: Record<string, number> = {};
  const rawBySource = asRecord(
    rec.clicksBySourceChannel ?? rec.clicks_by_source_channel,
  );
  if (rawBySource) {
    for (const [k, v] of Object.entries(rawBySource)) {
      clicksBySourceChannel[k] = Math.max(0, Math.floor(Number(v) || 0));
    }
  }

  const clicksByTargetChannel: Record<string, number> = {};
  const rawByTarget = asRecord(
    rec.clicksByTargetChannel ?? rec.clicks_by_target_channel,
  );
  if (rawByTarget) {
    for (const [k, v] of Object.entries(rawByTarget)) {
      clicksByTargetChannel[k] = Math.max(0, Math.floor(Number(v) || 0));
    }
  }

  const totalShortlinks = Math.max(
    items.length,
    Math.floor(
      Number(rec.totalShortlinks ?? rec.total_shortlinks ?? paginated.pagination.total) ||
        0,
    ),
  );
  const totalClicks = Math.max(
    0,
    Math.floor(
      Number(
        rec.totalClicks ??
          rec.total_clicks ??
          items.reduce((sum, item) => sum + item.clickCount, 0),
      ) || 0,
    ),
  );

  return {
    summary: {
      totalShortlinks,
      totalClicks,
      clicksBySourceChannel,
      clicksByTargetChannel,
      topShortlinks: items,
      generatedAt: asStringOrNull(rec.generatedAt ?? rec.generated_at) ?? undefined,
    },
    items,
    total: paginated.pagination.total,
    page: paginated.pagination.page,
    limit: paginated.pagination.limit,
    totalPages: paginated.pagination.totalPages,
  };
}

export function buildUpsertChannelListingPayload(
  form: ChannelListingFormState,
): { ok: true; payload: UpsertChannelListingRequest } | { ok: false; errorVi: string } {
  const productId = form.productId.trim();
  if (!productId) {
    return {
      ok: false,
      errorVi: 'Vui lòng chọn sản phẩm từ danh mục hoặc nhập mã định danh sản phẩm.',
    };
  }

  const storefrontUrl = form.storefrontUrl.trim() || null;
  const shopeeUrl = form.shopeeUrl.trim() || null;
  const shopeeItemId = (form.shopeeItemId ?? '').trim() || null;
  const shopeeModelId = (form.shopeeModelId ?? '').trim() || null;
  const lazadaUrl = form.lazadaUrl.trim() || null;
  const tiktokShopProductId = form.tiktokShopProductId.trim() || null;
  const tiktokShopSkuId = (form.tiktokShopSkuId ?? '').trim() || null;

  if (
    storefrontUrl &&
    !storefrontUrl.startsWith('/') &&
    !isAllowedShortlinkTargetUrl(storefrontUrl)
  ) {
    return {
      ok: false,
      errorVi:
        'Đường dẫn trang bán hàng phải bắt đầu bằng "/" hoặc thuộc tên miền hợp lệ (tryvibe.vn / localhost).',
    };
  }
  if (shopeeUrl && !isAllowedShortlinkTargetUrl(shopeeUrl)) {
    return {
      ok: false,
      errorVi:
        'Shopee URL phải sử dụng giao thức http(s):// và thuộc tên miền shopee.vn.',
    };
  }
  if (lazadaUrl && !isAllowedShortlinkTargetUrl(lazadaUrl)) {
    return {
      ok: false,
      errorVi:
        'Lazada URL phải sử dụng giao thức http(s):// và thuộc tên miền lazada.vn.',
    };
  }

  return {
    ok: true,
    payload: {
      productId,
      variantId: form.variantId.trim() || null,
      skuId: form.skuId.trim() || null,
      storefrontUrl,
      shopeeUrl,
      shopeeItemId,
      shopeeModelId,
      lazadaUrl,
      tiktokShopProductId,
      tiktokShopSkuId,
      isActive: form.isActive,
    },
  };
}

export function ChannelListingsModalPanel({
  products = [],
  canWrite,
  darkMode = false,
  onNotify,
}: ChannelListingsModalPanelProps) {
  const [subView, setSubView] = useState<ChannelListingsSubView>('LISTINGS');
  const [directoryProducts, setDirectoryProducts] = useState<
    ChannelListingProductOption[]
  >([]);
  const [productPickerQuery, setProductPickerQuery] = useState('');

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      adminFetch<unknown>('/api/v1/admin/catalog/sku-directory'),
      adminFetch<unknown>(
        `/api/v1/admin/products${buildQueryString({ page: 1, limit: 100 })}`,
      ),
    ]).then(([skuDirRes, prodRes]) => {
      if (cancelled) return;
      const byProd = new Map<
        string,
        {
          id: string;
          name: string;
          slug?: string;
          thumbnailUrl?: string | null;
          variants: Map<
            string,
            {
              id: string;
              colorName?: string;
              lookbookMainUrl?: string | null;
              rackFrontUrl?: string | null;
              skus: Array<{ id: string; skuCode: string; sizeCode?: string }>;
            }
          >;
        }
      >();

      if (skuDirRes.ok && skuDirRes.data) {
        const rows = extractList<Record<string, unknown>>(skuDirRes.data, [
          'items',
          'skus',
          'directory',
          'list',
        ]);
        for (const r of rows) {
          const productId = typeof r.productId === 'string' ? r.productId : '';
          const productName =
            typeof r.productName === 'string' ? r.productName : '';
          const skuId = typeof r.skuId === 'string' ? r.skuId : '';
          const skuCode = typeof r.skuCode === 'string' ? r.skuCode : '';
          if (!productId || !productName || !skuId || !skuCode) continue;
          const rowThumb =
            typeof r.thumbnailUrl === 'string' && r.thumbnailUrl.trim()
              ? r.thumbnailUrl.trim()
              : null;
          let entry = byProd.get(productId);
          if (!entry) {
            entry = {
              id: productId,
              name: productName,
              slug:
                typeof r.productSlug === 'string' ? r.productSlug : undefined,
              thumbnailUrl: rowThumb,
              variants: new Map(),
            };
            byProd.set(productId, entry);
          } else if (!entry.thumbnailUrl && rowThumb) {
            entry.thumbnailUrl = rowThumb;
          }
          const variantId =
            typeof r.variantId === 'string' && r.variantId
              ? r.variantId
              : `${productId}-default`;
          let vEntry = entry.variants.get(variantId);
          if (!vEntry) {
            vEntry = {
              id: variantId,
              colorName:
                typeof r.colorName === 'string' ? r.colorName : undefined,
              skus: [],
            };
            entry.variants.set(variantId, vEntry);
          }
          vEntry.skus.push({
            id: skuId,
            skuCode,
            sizeCode: typeof r.sizeCode === 'string' ? r.sizeCode : undefined,
          });
        }
      }

      if (prodRes.ok && prodRes.data) {
        const prodList = extractList<Record<string, unknown>>(prodRes.data, [
          'items',
          'products',
          'list',
        ]);
        for (const p of prodList) {
          const productId = typeof p.id === 'string' ? p.id : '';
          const productName = typeof p.name === 'string' ? p.name : '';
          if (!productId || !productName) continue;
          const rawThumb =
            (typeof p.lookbookMainUrl === 'string' && p.lookbookMainUrl.trim()) ||
            (typeof p.rackFrontUrl === 'string' && p.rackFrontUrl.trim()) ||
            (typeof p.thumbnailUrl === 'string' && p.thumbnailUrl.trim()) ||
            (typeof p.ogImageUrl === 'string' && p.ogImageUrl.trim()) ||
            null;
          let entry = byProd.get(productId);
          if (!entry) {
            entry = {
              id: productId,
              name: productName,
              slug: typeof p.slug === 'string' ? p.slug : undefined,
              thumbnailUrl: rawThumb,
              variants: new Map(),
            };
            byProd.set(productId, entry);
          } else {
            if (!entry.slug && typeof p.slug === 'string') entry.slug = p.slug;
            if (!entry.thumbnailUrl && rawThumb) entry.thumbnailUrl = rawThumb;
          }
          const rawVariants = Array.isArray(p.variants)
            ? (p.variants as Array<Record<string, unknown>>)
            : [];
          for (const v of rawVariants) {
            const variantId =
              typeof v.id === 'string' && v.id ? v.id : `${productId}-default`;
            let vEntry = entry.variants.get(variantId);
            if (!vEntry) {
              vEntry = {
                id: variantId,
                colorName:
                  typeof v.colorName === 'string' ? v.colorName : undefined,
                lookbookMainUrl:
                  typeof v.lookbookMainUrl === 'string'
                    ? v.lookbookMainUrl
                    : null,
                rackFrontUrl:
                  typeof v.rackFrontUrl === 'string' ? v.rackFrontUrl : null,
                skus: [],
              };
              entry.variants.set(variantId, vEntry);
            }
            const rawSkus = Array.isArray(v.skus)
              ? (v.skus as Array<Record<string, unknown>>)
              : [];
            for (const s of rawSkus) {
              const skuId = typeof s.id === 'string' ? s.id : '';
              const skuCode = typeof s.skuCode === 'string' ? s.skuCode : '';
              if (!skuId || !skuCode) continue;
              if (!vEntry.skus.some((existing) => existing.id === skuId)) {
                vEntry.skus.push({
                  id: skuId,
                  skuCode,
                  sizeCode:
                    typeof s.sizeCode === 'string' ? s.sizeCode : undefined,
                });
              }
            }
          }
        }
      }

      if (byProd.size > 0) {
        setDirectoryProducts(
          Array.from(byProd.values()).map((p) => ({
            id: p.id,
            name: p.name,
            slug: p.slug,
            thumbnailUrl: p.thumbnailUrl ?? null,
            variants: Array.from(p.variants.values()),
          })),
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const effectiveProducts = useMemo<readonly ChannelListingProductOption[]>(() => {
    if (directoryProducts.length === 0) return products;
    const merged = new Map<string, ChannelListingProductOption>();
    for (const p of directoryProducts) merged.set(p.id, p);
    for (const p of products) {
      const existing = merged.get(p.id);
      merged.set(p.id, {
        ...existing,
        ...p,
        thumbnailUrl: p.thumbnailUrl ?? existing?.thumbnailUrl ?? null,
      });
    }
    return Array.from(merged.values());
  }, [directoryProducts, products]);

  const productThumbMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of effectiveProducts) {
      const firstVar = p.variants?.[0];
      const rawUrl =
        firstVar?.lookbookMainUrl ||
        firstVar?.rackFrontUrl ||
        p.thumbnailUrl ||
        p.ogImageUrl ||
        '';
      const resolved = rawUrl.trim()
        ? normalizeAdminMediaUrl(rawUrl.trim()) || rawUrl.trim()
        : '';
      if (resolved) {
        map.set(p.id, resolved);
        if (p.slug) map.set(p.slug, resolved);
      }
    }
    return map;
  }, [effectiveProducts]);

  // --- Listings state (server + client pagination synced) ---
  const [listings, setListings] = useState<CatalogChannelListing[]>([]);
  const [listingsLoading, setListingsLoading] = useState(true);
  const [listingsError, setListingsError] = useState<string | null>(null);
  const [listingsSearch, setListingsSearch] = useState('');
  const [activeFilter, setActiveFilter] =
    useState<ChannelListingActiveFilter>('ALL');
  const [listingsPage, setListingsPage] = useState(1);
  const [listingsPageSize, setListingsPageSize] = useState(10);
  const [listingsServerTotal, setListingsServerTotal] = useState(0);

  // Upsert Form state
  const [showUpsertForm, setShowUpsertForm] = useState(false);
  const [editingListingId, setEditingListingId] = useState<string | null>(null);
  const [formState, setFormState] = useState<ChannelListingFormState>(
    EMPTY_CHANNEL_LISTING_FORM,
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [savingListing, setSavingListing] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // --- Shortlink stats state ---
  const [shortlinkStats, setShortlinkStats] =
    useState<NormalizedShortlinkStatsPayload | null>(null);
  const [shortlinksLoading, setShortlinksLoading] = useState(false);
  const [shortlinksError, setShortlinksError] = useState<string | null>(null);
  const [sourceChannelFilter, setSourceChannelFilter] = useState<
    'ALL' | O2OInteractionChannel
  >('ALL');
  const [targetChannelFilter, setTargetChannelFilter] = useState<
    'ALL' | ChannelShortlinkTargetChannel
  >('ALL');
  const [shortlinksPage, setShortlinksPage] = useState(1);
  const [shortlinksPageSize, setShortlinksPageSize] = useState(10);

  const notify = useCallback(
    (payload: {
      kind: 'success' | 'error' | 'info';
      title?: string;
      message: string;
    }) => {
      if (onNotify) {
        onNotify(payload);
      } else {
        emitPortalToast(payload);
      }
    },
    [onNotify],
  );

  const loadListings = useCallback(async () => {
    setListingsLoading(true);
    setListingsError(null);

    const qs = buildQueryString({
      page: listingsPage,
      limit: listingsPageSize,
      search: listingsSearch.trim() || undefined,
      isActive:
        activeFilter === 'ACTIVE'
          ? 'true'
          : activeFilter === 'INACTIVE'
            ? 'false'
            : undefined,
    });

    const res = await adminFetch<unknown>(
      `/bff/v1/admin/o2o/channel-listings${qs}`,
      { timeoutMs: 12_000 },
    );

    if (res.ok && res.data !== null) {
      const paginated = extractPaginatedList<unknown>(
        res.data,
        ['items', 'listings'],
        listingsPageSize,
      );
      const normalized = paginated.items
        .map(normalizeChannelListingRow)
        .filter((row): row is CatalogChannelListing => Boolean(row));
      setListings(normalized);
      setListingsServerTotal(paginated.pagination.total);
    } else {
      setListingsError(
        res.error?.message ||
          'Không thể tải danh sách liên kết đa kênh sản phẩm.',
      );
    }
    setListingsLoading(false);
  }, [listingsPage, listingsPageSize, listingsSearch, activeFilter]);

  const loadShortlinkStats = useCallback(async () => {
    setShortlinksLoading(true);
    setShortlinksError(null);

    const qs = buildQueryString({
      page: shortlinksPage,
      limit: shortlinksPageSize,
      sourceChannel:
        sourceChannelFilter === 'ALL' ? undefined : sourceChannelFilter,
      targetChannel:
        targetChannelFilter === 'ALL' ? undefined : targetChannelFilter,
    });

    const res = await adminFetch<unknown>(
      `/bff/v1/admin/o2o/channel-listings/shortlinks/stats${qs}`,
      { timeoutMs: 12_000 },
    );

    if (res.ok && res.data !== null) {
      setShortlinkStats(
        normalizeShortlinkStatsResponse(res.data, shortlinksPageSize),
      );
    } else {
      setShortlinksError(
        res.error?.message ||
          'Không thể tải thống kê lượt bấm Shortlink đa kênh.',
      );
    }
    setShortlinksLoading(false);
  }, [
    shortlinksPage,
    shortlinksPageSize,
    sourceChannelFilter,
    targetChannelFilter,
  ]);

  useEffect(() => {
    void loadListings();
  }, [loadListings]);

  useEffect(() => {
    if (subView === 'SHORTLINKS') {
      void loadShortlinkStats();
    }
  }, [subView, loadShortlinkStats]);

  // Clamp server page when total shrinks (e.g., after delete on last page)
  useEffect(() => {
    const maxPages = Math.max(
      1,
      Math.ceil(listingsServerTotal / Math.max(1, listingsPageSize)),
    );
    if (listingsPage > maxPages) {
      setListingsPage(maxPages);
    }
  }, [listingsPage, listingsPageSize, listingsServerTotal]);

  const shortlinkItems = useMemo(
    () => shortlinkStats?.items ?? [],
    [shortlinkStats],
  );
  const shortlinksServerTotal = shortlinkStats?.total ?? shortlinkItems.length;

  useEffect(() => {
    const maxPages = Math.max(
      1,
      Math.ceil(shortlinksServerTotal / Math.max(1, shortlinksPageSize)),
    );
    if (shortlinksPage > maxPages) {
      setShortlinksPage(maxPages);
    }
  }, [shortlinksPage, shortlinksPageSize, shortlinksServerTotal]);

  const listingsPag = usePagination(listings, {
    defaultPageSize: 10,
    pageSizeOptions: STANDARD_TABLE_PAGE_SIZE_OPTIONS,
    resetDeps: [listingsSearch, activeFilter, subView],
  });

  const shortlinksPag = usePagination(shortlinkItems, {
    defaultPageSize: 10,
    pageSizeOptions: STANDARD_TABLE_PAGE_SIZE_OPTIONS,
    resetDeps: [sourceChannelFilter, targetChannelFilter, subView],
  });

  const listingsUseServerPaging = listingsServerTotal > listings.length;
  const visibleListings = listingsUseServerPaging
    ? listings
    : listingsPag.paginatedItems;
  const effectiveListingsPage = listingsUseServerPaging
    ? Math.min(
        listingsPage,
        Math.max(1, Math.ceil(listingsServerTotal / listingsPageSize)),
      )
    : listingsPag.page;
  const effectiveListingsPageSize = listingsUseServerPaging
    ? listingsPageSize
    : listingsPag.pageSize;
  const effectiveListingsTotal = listingsUseServerPaging
    ? listingsServerTotal
    : listingsPag.totalItems;

  const shortlinksUseServerPaging =
    shortlinksServerTotal > shortlinkItems.length;
  const visibleShortlinks = shortlinksUseServerPaging
    ? shortlinkItems
    : shortlinksPag.paginatedItems;
  const effectiveShortlinksPage = shortlinksUseServerPaging
    ? Math.min(
        shortlinksPage,
        Math.max(1, Math.ceil(shortlinksServerTotal / shortlinksPageSize)),
      )
    : shortlinksPag.page;
  const effectiveShortlinksPageSize = shortlinksUseServerPaging
    ? shortlinksPageSize
    : shortlinksPag.pageSize;
  const effectiveShortlinksTotal = shortlinksUseServerPaging
    ? shortlinksServerTotal
    : shortlinksPag.totalItems;

  const selectedProductSkus = useMemo(() => {
    const prod = effectiveProducts.find((p) => p.id === formState.productId);
    if (!prod?.variants) return [];
    const out: Array<{
      skuId: string;
      variantId: string;
      label: string;
    }> = [];
    for (const v of prod.variants) {
      for (const s of v.skus ?? []) {
        out.push({
          skuId: s.id,
          variantId: v.id,
          label: `${s.skuCode}${v.colorName ? ` · ${v.colorName}` : ''}${s.sizeCode ? ` / ${s.sizeCode}` : ''}`,
        });
      }
    }
    return out;
  }, [effectiveProducts, formState.productId]);

  const filteredPickerProducts = useMemo(() => {
    const q = productPickerQuery.trim().toLowerCase();
    if (!q) return effectiveProducts;
    return effectiveProducts.filter((p) => {
      const skuCodes = (p.variants ?? [])
        .flatMap((v) => v.skus ?? [])
        .map((s) => `${s.skuCode} ${s.sizeCode ?? ''}`)
        .join(' ');
      const hay = `${p.name} ${p.slug ?? ''} ${skuCodes}`.toLowerCase();
      return hay.includes(q) || p.id === formState.productId;
    });
  }, [effectiveProducts, productPickerQuery, formState.productId]);

  const handleOpenCreateForm = () => {
    setEditingListingId(null);
    setFormError(null);
    setProductPickerQuery('');
    setFormState(EMPTY_CHANNEL_LISTING_FORM);
    setShowUpsertForm(true);
  };

  const handleEditListing = (row: CatalogChannelListing) => {
    setEditingListingId(row.id);
    setFormError(null);
    setProductPickerQuery('');
    setFormState({
      productId: row.productId,
      variantId: row.variantId ?? '',
      skuId: row.skuId ?? '',
      storefrontUrl: row.storefrontUrl ?? '',
      shopeeUrl: row.shopeeUrl ?? '',
      shopeeItemId: row.shopeeItemId ?? '',
      shopeeModelId: row.shopeeModelId ?? '',
      lazadaUrl: row.lazadaUrl ?? '',
      tiktokShopProductId: row.tiktokShopProductId ?? '',
      tiktokShopSkuId: row.tiktokShopSkuId ?? '',
      isActive: row.isActive,
    });
    setShowUpsertForm(true);
  };

  const handleUpsertSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);

    const built = buildUpsertChannelListingPayload(formState);
    if (!built.ok) {
      setFormError(built.errorVi);
      return;
    }

    setSavingListing(true);
    const res = await adminFetch<unknown>('/bff/v1/admin/o2o/channel-listings', {
      method: 'PUT',
      body: JSON.stringify(built.payload),
      timeoutMs: 12_000,
    });
    setSavingListing(false);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'LIÊN KẾT ĐA KÊNH O2O',
        message: editingListingId
          ? 'Đã cập nhật liên kết kênh bán cho sản phẩm thành công.'
          : 'Đã lưu liên kết đa kênh mới thành công.',
      });
      setShowUpsertForm(false);
      setEditingListingId(null);
      setFormState(EMPTY_CHANNEL_LISTING_FORM);
      await loadListings();
    } else {
      setFormError(
        res.error?.message ||
          'Không thể lưu liên kết đa kênh. Vui lòng kiểm tra định dạng URL.',
      );
    }
  };

  const handleDeleteListing = async (id: string) => {
    setDeletingId(id);
    const res = await adminFetch<unknown>(
      `/bff/v1/admin/o2o/channel-listings/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        timeoutMs: 12_000,
      },
    );
    setDeletingId(null);
    setConfirmDeleteId(null);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ XÓA LIÊN KẾT',
        message: 'Đã gỡ cấu hình liên kết đa kênh khỏi danh mục.',
      });
      await loadListings();
    } else {
      notify({
        kind: 'error',
        title: 'LỖI XÓA LIÊN KẾT',
        message: res.error?.message || 'Không thể xóa liên kết đa kênh.',
      });
    }
  };

  const handleCopyShortUrl = async (shortUrl: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(shortUrl);
        notify({
          kind: 'info',
          title: 'ĐÃ SAO CHÉP SHORTLINK',
          message: `Đã sao chép liên kết rút gọn ${shortUrl}.`,
        });
      }
    } catch {
      notify({
        kind: 'info',
        title: 'SHORTLINK',
        message: shortUrl,
      });
    }
  };

  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';

  const topSourceChannelEntry = useMemo(() => {
    const map = shortlinkStats?.summary.clicksBySourceChannel ?? {};
    let bestKey = '—';
    let bestVal = 0;
    for (const [k, v] of Object.entries(map)) {
      if (v > bestVal) {
        bestKey = k;
        bestVal = v;
      }
    }
    return { key: bestKey, clicks: bestVal };
  }, [shortlinkStats]);

  const topTargetChannelEntry = useMemo(() => {
    const map = shortlinkStats?.summary.clicksByTargetChannel ?? {};
    let bestKey = '—';
    let bestVal = 0;
    for (const [k, v] of Object.entries(map)) {
      if (v > bestVal) {
        bestKey = k;
        bestVal = v;
      }
    }
    return { key: bestKey, clicks: bestVal };
  }, [shortlinkStats]);

  return (
    <section
      data-testid="channel-listings-modal-panel"
      className={`space-y-4 rounded-2xl border p-5 ${cardCls}`}
    >
      {/* Panel Header & Sub-View Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-lg font-semibold tracking-tight">
            Liên kết Đa kênh Sản phẩm &amp; Thống kê Link rút gọn
          </h3>
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Gắn liên kết trang bán hàng, Shopee, Lazada và mã sản phẩm TikTok Shop cho từng sản phẩm hoặc biến thể. Tự động ẩn khi hết tồn kho.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Phân hệ liên kết đa kênh"
            className={`inline-flex flex-wrap gap-1 rounded-full border p-1 ${subCardCls}`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'LISTINGS'}
              data-testid="channel-listings-subview-listings"
              onClick={() => {
                setSubView('LISTINGS');
                setListingsPage(1);
              }}
              className={`whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                subView === 'LISTINGS'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : mutedCls
              }`}
            >
              Liên kết Kênh bán ({effectiveListingsTotal})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'SHORTLINKS'}
              data-testid="channel-listings-subview-shortlinks"
              onClick={() => {
                setSubView('SHORTLINKS');
                setShortlinksPage(1);
              }}
              className={`whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                subView === 'SHORTLINKS'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : mutedCls
              }`}
            >
              Thống kê Link rút gọn
            </button>
          </div>
        </div>
      </div>

      {/* ================================================================== */}
      {/* Sub-view 1: Catalog Channel Listings CRUD + Paginated Table        */}
      {/* ================================================================== */}
      {subView === 'LISTINGS' ? (
        <div className="space-y-4">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <input
                type="search"
                data-testid="channel-listings-search-input"
                value={listingsSearch}
                onChange={(e) => {
                  setListingsSearch(e.target.value);
                  setListingsPage(1);
                }}
                placeholder="Tìm sản phẩm, SKU, TikTok ID, URL Shopee/Lazada..."
                className={`min-w-[220px] flex-1 rounded-xl border px-3.5 py-2 text-xs outline-none ${inputCls}`}
              />

              <select
                aria-label="Lọc trạng thái liên kết"
                data-testid="channel-listings-active-filter"
                value={activeFilter}
                onChange={(e) => {
                  setActiveFilter(e.target.value as ChannelListingActiveFilter);
                  setListingsPage(1);
                }}
                className={`rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Tất cả trạng thái</option>
                <option value="ACTIVE">Đang hoạt động</option>
                <option value="INACTIVE">Đang tạm ẩn</option>
              </select>
            </div>

            <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
              <button
                type="button"
                disabled={listingsLoading}
                onClick={() => void loadListings()}
                className={`whitespace-nowrap rounded-full border px-3.5 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                  darkMode
                    ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                    : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)]'
                }`}
              >
                {listingsLoading ? 'Đang tải...' : 'Làm mới'}
              </button>

              {canWrite ? (
                <button
                  type="button"
                  data-testid="channel-listings-toggle-form-btn"
                  onClick={handleOpenCreateForm}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
                >
                  + Thêm liên kết sản phẩm
                </button>
              ) : null}
            </div>
          </div>

          {/* Slide-Over Drawer for Creating / Editing Multi-Channel Listing */}
          <AdminModalShell
            open={Boolean(canWrite && showUpsertForm)}
            darkMode={darkMode}
            layout="drawer"
            ariaLabel="Gắn liên kết Đa kênh sản phẩm"
            testId="channel-listings-upsert-form"
            maxWidthClassName="max-w-xl"
            eyebrow=""
            title={
              editingListingId
                ? 'Cập nhật liên kết đa kênh sản phẩm'
                : 'Thêm liên kết đa kênh cho sản phẩm'
            }
            headerExtra={
              <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                Tên miền hợp lệ: <code>tryvibe.vn</code>, <code>shopee.vn</code>,{' '}
                <code>lazada.vn</code>. Với TikTok Shop chỉ nhập mã sản phẩm số.
              </p>
            }
            onClose={() => {
              setShowUpsertForm(false);
              setEditingListingId(null);
              setFormError(null);
            }}
            onSubmit={handleUpsertSubmit}
            cancelLabel="Hủy bỏ"
            submitLabel={editingListingId ? 'Lưu cập nhật' : 'Lưu liên kết sản phẩm'}
            submittingLabel="Đang lưu..."
            submitting={savingListing}
            submitTestId="channel-listing-submit-btn"
          >
            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
              {formError ? (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-200"
                >
                  {formError}
                </div>
              ) : null}

              <div className="grid gap-3.5 sm:grid-cols-2">
                <div className={`space-y-2.5 rounded-2xl border p-3.5 sm:col-span-2 ${subCardCls}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">
                      1. Chọn sản phẩm &amp; biến thể từ danh mục *
                    </span>
                    <span className={`text-[11px] ${mutedCls}`}>
                      {effectiveProducts.length} sản phẩm khả dụng
                    </span>
                  </div>

                  <input
                    type="search"
                    value={productPickerQuery}
                    onChange={(e) => setProductPickerQuery(e.target.value)}
                    placeholder="Tìm nhanh theo tên sản phẩm hoặc mã SKU..."
                    aria-label="Tìm nhanh sản phẩm để gắn liên kết"
                    className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                  />

                  <label className="block">
                    <span className={`font-medium ${mutedCls}`}>
                      Sản phẩm áp dụng *
                    </span>
                    <select
                      aria-label="Chọn nhanh Sản phẩm"
                      data-testid="channel-listing-product-picker"
                      value={
                        effectiveProducts.some((p) => p.id === formState.productId)
                          ? formState.productId
                          : ''
                      }
                      onChange={(e) => {
                        const selected = effectiveProducts.find(
                          (p) => p.id === e.target.value,
                        );
                        setFormState((prev) => ({
                          ...prev,
                          productId: e.target.value,
                          variantId: '',
                          skuId: '',
                          storefrontUrl: selected?.slug
                            ? `/san-pham/${selected.slug}`
                            : prev.storefrontUrl,
                        }));
                      }}
                      className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                    >
                      <option value="">
                        -- Chọn sản phẩm ({filteredPickerProducts.length} kết quả) --
                      </option>
                      {filteredPickerProducts.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.slug ? ` (/${p.slug})` : ''}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block">
                    <span className={`font-medium ${mutedCls}`}>
                      Biến thể Màu / Kích cỡ (tùy chọn)
                    </span>
                    {selectedProductSkus.length > 0 ? (
                      <select
                        aria-label="Chọn SKU áp dụng"
                        data-testid="channel-listing-input-sku-id"
                        value={formState.skuId}
                        onChange={(e) => {
                          const matched = selectedProductSkus.find(
                            (s) => s.skuId === e.target.value,
                          );
                          setFormState((prev) => ({
                            ...prev,
                            skuId: e.target.value,
                            variantId: matched?.variantId ?? prev.variantId,
                          }));
                        }}
                        className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                      >
                        <option value="">
                          Áp dụng toàn bộ sản phẩm (mọi màu/cỡ)
                        </option>
                        {selectedProductSkus.map((s) => (
                          <option key={s.skuId} value={s.skuId}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        data-testid="channel-listing-input-sku-id"
                        value={formState.skuId}
                        onChange={(e) =>
                          setFormState((prev) => ({
                            ...prev,
                            skuId: e.target.value,
                          }))
                        }
                        placeholder="Tự hiện danh sách biến thể sau khi chọn sản phẩm"
                        className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                      />
                    )}
                  </label>

                  <details className="pt-0.5">
                    <summary
                      className={`cursor-pointer select-none text-[11px] font-medium ${mutedCls}`}
                    >
                      Mã định danh sản phẩm tự điền (chỉ sửa thủ công khi cần)
                    </summary>
                    <input
                      type="text"
                      required
                      aria-label="Mã định danh sản phẩm"
                      data-testid="channel-listing-input-product-id"
                      value={formState.productId}
                      onChange={(e) =>
                        setFormState((prev) => ({
                          ...prev,
                          productId: e.target.value,
                        }))
                      }
                      placeholder="Tự động điền khi chọn sản phẩm phía trên..."
                      className={`mt-1.5 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                    />
                  </details>
                </div>

                <label className="sm:col-span-2">
                  <span className="font-medium">Đường dẫn trang bán hàng</span>
                  <input
                    type="text"
                    data-testid="channel-listing-input-storefront-url"
                    value={formState.storefrontUrl}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        storefrontUrl: e.target.value,
                      }))
                    }
                    placeholder="/san-pham/ao-thun-co-tron-seventy-seven"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>

                <label className="sm:col-span-2">
                  <span className="font-medium">Liên kết gian hàng Shopee</span>
                  <input
                    type="url"
                    data-testid="channel-listing-input-shopee-url"
                    value={formState.shopeeUrl}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        shopeeUrl: e.target.value,
                      }))
                    }
                    placeholder="https://shopee.vn/product/..."
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>

                <label>
                  <span className="font-medium">Mã sản phẩm Shopee</span>
                  <input
                    type="text"
                    data-testid="channel-listing-input-shopee-item-id"
                    value={formState.shopeeItemId ?? ''}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        shopeeItemId: e.target.value,
                      }))
                    }
                    placeholder="VD: 291827364"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>

                <label>
                  <span className="font-medium">Mã phân loại Shopee</span>
                  <input
                    type="text"
                    data-testid="channel-listing-input-shopee-model-id"
                    value={formState.shopeeModelId ?? ''}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        shopeeModelId: e.target.value,
                      }))
                    }
                    placeholder="VD: 9918273 (tùy chọn theo SKU)"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>

                <label className="sm:col-span-2">
                  <span className="font-medium">Liên kết gian hàng Lazada</span>
                  <input
                    type="url"
                    data-testid="channel-listing-input-lazada-url"
                    value={formState.lazadaUrl}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        lazadaUrl: e.target.value,
                      }))
                    }
                    placeholder="https://www.lazada.vn/products/..."
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>

                <label>
                  <span className="font-medium">Mã sản phẩm TikTok Shop</span>
                  <input
                    type="text"
                    data-testid="channel-listing-input-tiktok-id"
                    value={formState.tiktokShopProductId}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        tiktokShopProductId: e.target.value,
                      }))
                    }
                    placeholder="VD: 1729485192048192"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>

                <label>
                  <span className="font-medium">Mã biến thể SKU TikTok Shop</span>
                  <input
                    type="text"
                    data-testid="channel-listing-input-tiktok-sku-id"
                    value={formState.tiktokShopSkuId ?? ''}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        tiktokShopSkuId: e.target.value,
                      }))
                    }
                    placeholder="VD: 1729485199001234"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs">
                <input
                  type="checkbox"
                  checked={formState.isActive}
                  onChange={(e) =>
                    setFormState((prev) => ({
                      ...prev,
                      isActive: e.target.checked,
                    }))
                  }
                  className="accent-[var(--adm-text)]"
                />
                <span>Kích hoạt đồng bộ liên kết trên Chatbot &amp; các kênh bán</span>
              </label>
            </div>
          </AdminModalShell>

          {listingsError ? (
            <div
              role="alert"
              className="rounded-2xl border border-[#C81E1E]/35 bg-[#C81E1E]/10 px-4 py-3 text-xs text-[#C81E1E]"
            >
              {listingsError}
            </div>
          ) : null}

          {/* Paginated Listings Table */}
          <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
            <div className="overflow-x-auto w-full">
              <table
                data-testid="channel-listings-table"
                className="w-full border-collapse text-left text-xs"
              >
                <thead>
                  <tr
                    className={`font-mono text-[10px] uppercase tracking-[0.1em] ${tableHeadCls}`}
                  >
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Sản phẩm &amp; Biến thể
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Trang bán hàng
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Shopee / Lazada
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Mã TikTok Shop
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Trạng thái
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Cập nhật
                    </th>
                    <th className="px-3.5 py-2.5 text-right font-semibold whitespace-nowrap">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {listingsLoading && visibleListings.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Đang tải danh sách liên kết đa kênh...
                      </td>
                    </tr>
                  ) : visibleListings.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Chưa có bản ghi liên kết đa kênh nào khớp bộ lọc.
                      </td>
                    </tr>
                  ) : (
                    visibleListings.map((item) => {
                      const productDisplay =
                        item.productName || item.productSlug || item.productId;
                      const skuDisplay = item.skuCode
                        ? `${item.skuCode}${item.colorName ? ` · ${item.colorName.replace(/\s+YaMe$/i, '')}` : ''}${item.sizeCode ? ` / ${item.sizeCode}` : ''}`
                        : 'Áp dụng toàn mẫu (Mọi cỡ)';
                      const thumbUrl =
                        productThumbMap.get(item.productId) ||
                        (item.productSlug ? productThumbMap.get(item.productSlug) : undefined) ||
                        '';
                      return (
                        <tr
                          key={item.id}
                          className={
                            'hover:bg-[var(--adm-surface-subtle)]'
                          }
                        >
                          <td className="px-3.5 py-2.5">
                            <div className="flex items-center gap-2.5">
                              {thumbUrl ? (
                                <img
                                  src={thumbUrl}
                                  alt={productDisplay}
                                  className="h-[52px] w-10 shrink-0 rounded-lg border border-[var(--adm-border)] object-cover"
                                />
                              ) : (
                                <span className="flex h-[52px] w-10 shrink-0 items-center justify-center rounded-lg border border-dashed border-[var(--adm-border-strong)] px-1 text-center text-[9px] leading-tight text-[var(--adm-text-muted)]">
                                  Chưa ảnh
                                </span>
                              )}
                              <div className="min-w-0">
                                <div
                                  title={`${productDisplay} (${item.productId})`}
                                  className="max-w-[210px] truncate font-medium"
                                >
                                  {productDisplay}
                                </div>
                                <div
                                  title={skuDisplay}
                                  className={`mt-0.5 max-w-[210px] truncate font-mono text-[10.5px] tabular-nums ${mutedCls}`}
                                >
                                  {skuDisplay}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="px-3.5 py-2.5">
                            {item.storefrontUrl ? (
                              <div
                                title={item.storefrontUrl}
                                className="max-w-[180px] truncate font-mono text-[11px]"
                              >
                                {item.storefrontUrl}
                              </div>
                            ) : (
                              <span className={mutedCls}>—</span>
                            )}
                          </td>

                          <td className="px-3.5 py-2.5">
                            <div className="space-y-1">
                              {item.shopeeUrl || item.shopeeItemId || item.shopeeModelId ? (
                                <div
                                  title={
                                    [
                                      item.shopeeUrl,
                                      item.shopeeItemId ? `SP: ${item.shopeeItemId}` : null,
                                      item.shopeeModelId ? `PL: ${item.shopeeModelId}` : null,
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')
                                  }
                                  className="max-w-[200px] truncate text-[11px]"
                                >
                                  <span className="mr-1 whitespace-nowrap rounded bg-[#EE4D2D]/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-[#C93B1E]">
                                    Shopee
                                  </span>
                                  <span className="font-mono text-[10.5px] tabular-nums">
                                    {item.shopeeItemId
                                      ? `${item.shopeeItemId}${item.shopeeModelId ? ` / ${item.shopeeModelId}` : ''}`
                                      : item.shopeeUrl}
                                  </span>
                                </div>
                              ) : null}
                              {item.lazadaUrl ? (
                                <div
                                  title={item.lazadaUrl}
                                  className="max-w-[200px] truncate text-[11px]"
                                >
                                  <span className="mr-1 whitespace-nowrap rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-indigo-700 dark:text-indigo-300">
                                    Lazada
                                  </span>
                                  <span className="font-mono text-[10.5px]">
                                    {item.lazadaUrl}
                                  </span>
                                </div>
                              ) : null}
                              {!item.shopeeUrl &&
                              !item.shopeeItemId &&
                              !item.shopeeModelId &&
                              !item.lazadaUrl ? (
                                <span className={mutedCls}>—</span>
                              ) : null}
                            </div>
                          </td>

                          <td className="px-3.5 py-2.5 whitespace-nowrap tabular-nums">
                            {item.tiktokShopProductId || item.tiktokShopSkuId ? (
                              <div className="space-y-0.5">
                                {item.tiktokShopProductId ? (
                                  <span
                                    title={`Mã SP TikTok: ${item.tiktokShopProductId}`}
                                    className="inline-block max-w-[160px] truncate rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--adm-text)]"
                                  >
                                    {item.tiktokShopProductId}
                                  </span>
                                ) : null}
                                {item.tiktokShopSkuId ? (
                                  <div
                                    title={`Mã SKU TikTok: ${item.tiktokShopSkuId}`}
                                    className={`max-w-[160px] truncate font-mono text-[10px] tabular-nums ${mutedCls}`}
                                  >
                                    SKU: {item.tiktokShopSkuId}
                                  </div>
                                ) : null}
                              </div>
                            ) : (
                              <span className={mutedCls}>—</span>
                            )}
                          </td>

                          <td className="px-3.5 py-2.5 whitespace-nowrap tabular-nums">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                                item.isActive
                                ? darkMode ? 'border-emerald-400/45 bg-emerald-950/65 text-emerald-200' : 'border-[#15803D]/30 bg-[#15803D]/10 text-[#15803D]'
                                  : darkMode ? 'border-stone-500/45 bg-stone-900/60 text-stone-300' : 'border-stone-400/50 bg-stone-100 text-stone-700'
                              }`}
                            >
                              {item.isActive ? 'Đang bật' : 'Tạm ẩn'}
                            </span>
                            {item.availableQty !== null &&
                            item.availableQty !== undefined ? (
                              <div
                                className={`mt-1 font-mono text-[10px] whitespace-nowrap tabular-nums ${mutedCls}`}
                              >
                                Tồn: {item.availableQty.toLocaleString('vi-VN')}
                              </div>
                            ) : null}
                          </td>

                          <td
                            className={`px-3.5 py-2.5 font-mono text-[10.5px] whitespace-nowrap tabular-nums ${mutedCls}`}
                          >
                            {formatDateTimeVi(item.updatedAt)}
                          </td>

                          <td className="px-3.5 py-2.5 text-right">
                            {canWrite ? (
                              <div className="whitespace-nowrap shrink-0 flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleEditListing(item)}
                                  className={`whitespace-nowrap rounded-full border px-2.5 py-1 text-[10.5px] font-medium transition-colors ${
                                    darkMode
                                      ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                                      : 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                                  }`}
                                >
                                  Sửa
                                </button>
                                {confirmDeleteId === item.id ? (
                                  <>
                                    <button
                                      type="button"
                                      disabled={deletingId === item.id}
                                      onClick={() =>
                                        void handleDeleteListing(item.id)
                                      }
                                      className="whitespace-nowrap rounded-full bg-[#C81E1E] px-2.5 py-1 text-[10px] font-semibold text-white disabled:opacity-50"
                                    >
                                      {deletingId === item.id
                                        ? '...'
                                        : 'Xác nhận'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(null)}
                                      className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-1 text-[10px]"
                                    >
                                      Hủy
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(item.id)}
                                    className="whitespace-nowrap rounded-full border border-[#C81E1E]/35 px-2.5 py-1 text-[10.5px] font-medium text-[#C81E1E] hover:bg-[#C81E1E]/10 dark:border-rose-400/45 dark:text-rose-300"
                                  >
                                    Xóa
                                  </button>
                                )}
                              </div>
                            ) : (
                              <span
                                className={`font-mono text-[10px] whitespace-nowrap ${mutedCls}`}
                              >
                                Chỉ đọc
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={effectiveListingsPage}
              pageSize={effectiveListingsPageSize}
              totalItems={effectiveListingsTotal}
              onPageChange={(nextPage) => {
                setListingsPage(nextPage);
                listingsPag.setPage(nextPage);
              }}
              onPageSizeChange={(nextSize) => {
                setListingsPageSize(nextSize);
                setListingsPage(1);
                listingsPag.setPageSize(nextSize);
              }}
              pageSizeOptions={STANDARD_TABLE_PAGE_SIZE_OPTIONS}
              itemLabel="liên kết kênh"
              loading={listingsLoading}
              hideWhenEmpty={false}
            />
          </div>
        </div>
      ) : (
        /* ================================================================ */
        /* Sub-view 2: Shortlink Click Analytics + Paginated Table          */
        /* ================================================================ */
        <div className="space-y-4">
          {/* KPI Strip */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
              <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text)]">
                Tổng link rút gọn
              </p>
              <p className="mt-1 whitespace-nowrap font-mono text-2xl font-semibold tabular-nums">
                {(shortlinkStats?.summary.totalShortlinks ?? 0).toLocaleString(
                  'vi-VN',
                )}
              </p>
            </div>
            <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
              <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text)]">
                Tổng lượt bấm link rút gọn
              </p>
              <p className="mt-1 whitespace-nowrap font-mono text-2xl font-semibold tabular-nums">
                {(shortlinkStats?.summary.totalClicks ?? 0).toLocaleString(
                  'vi-VN',
                )}
              </p>
            </div>
            <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
              <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text)]">
                Kênh nguồn dẫn đầu
              </p>
              <p className="mt-1 whitespace-nowrap text-sm font-semibold tabular-nums">
                {topSourceChannelEntry.key === '—'
                  ? '—'
                  : `${O2O_CHANNEL_POLICY_META[topSourceChannelEntry.key as O2OInteractionChannel]?.shortBadgeVi ?? topSourceChannelEntry.key} (${topSourceChannelEntry.clicks.toLocaleString('vi-VN')})`}
              </p>
            </div>
            <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
              <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text)]">
                Kênh đích dẫn đầu
              </p>
              <p className="mt-1 whitespace-nowrap text-sm font-semibold tabular-nums">
                {topTargetChannelEntry.key === '—'
                  ? '—'
                  : `${SHORTLINK_TARGET_CHANNEL_LABELS_VI[topTargetChannelEntry.key as ChannelShortlinkTargetChannel] ?? topTargetChannelEntry.key} (${topTargetChannelEntry.clicks.toLocaleString('vi-VN')})`}
              </p>
            </div>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Lọc kênh nguồn Shortlink"
                data-testid="shortlinks-source-filter"
                value={sourceChannelFilter}
                onChange={(e) => {
                  setSourceChannelFilter(
                    e.target.value as 'ALL' | O2OInteractionChannel,
                  );
                  setShortlinksPage(1);
                }}
                className={`rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Mọi kênh nguồn</option>
                {ALL_O2O_INTERACTION_CHANNELS.map((ch) => (
                  <option key={ch} value={ch}>
                    {O2O_CHANNEL_POLICY_META[ch].labelVi}
                  </option>
                ))}
              </select>

              <select
                aria-label="Lọc kênh đích Shortlink"
                data-testid="shortlinks-target-filter"
                value={targetChannelFilter}
                onChange={(e) => {
                  setTargetChannelFilter(
                    e.target.value as 'ALL' | ChannelShortlinkTargetChannel,
                  );
                  setShortlinksPage(1);
                }}
                className={`rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Mọi kênh đích</option>
                {Object.values(ChannelShortlinkTargetChannel).map((target) => (
                  <option key={target} value={target}>
                    {SHORTLINK_TARGET_CHANNEL_LABELS_VI[target]}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              disabled={shortlinksLoading}
              onClick={() => void loadShortlinkStats()}
              className={`whitespace-nowrap rounded-full border px-3.5 py-2 text-xs font-medium disabled:opacity-50 ${
                darkMode
                  ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                  : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)]'
              }`}
            >
              {shortlinksLoading ? 'Đang tải...' : 'Làm mới thống kê'}
            </button>
          </div>

          {shortlinksError ? (
            <div
              role="alert"
              className="rounded-2xl border border-[#C81E1E]/35 bg-[#C81E1E]/10 px-4 py-3 text-xs text-[#C81E1E]"
            >
              {shortlinksError}
            </div>
          ) : null}

          {/* Paginated Shortlinks Table */}
          <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
            <div className="overflow-x-auto w-full">
              <table
                data-testid="shortlinks-stats-table"
                className="w-full border-collapse text-left text-xs"
              >
                <thead>
                  <tr
                    className={`font-mono text-[10px] uppercase tracking-[0.1em] ${tableHeadCls}`}
                  >
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Mã Shortlink
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Kênh nguồn
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Kênh đích
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      URL đích
                    </th>
                    <th className="px-3.5 py-2.5 text-right font-semibold whitespace-nowrap">
                      Lượt bấm
                    </th>
                    <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                      Lần bấm cuối
                    </th>
                    <th className="px-3.5 py-2.5 text-right font-semibold whitespace-nowrap">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {shortlinksLoading && visibleShortlinks.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Đang tải thống kê lượt bấm Shortlink...
                      </td>
                    </tr>
                  ) : visibleShortlinks.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Chưa có dữ liệu lượt bấm Shortlink cho bộ lọc hiện tại.
                      </td>
                    </tr>
                  ) : (
                    visibleShortlinks.map((sl) => {
                      const shortUrl = sl.shortUrl || `/go/${sl.code}`;
                      return (
                        <tr
                          key={sl.code}
                          className={
                            'hover:bg-[var(--adm-surface-subtle)]'
                          }
                        >
                          <td className="px-3.5 py-2.5 font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums">
                            /go/{sl.code}
                          </td>
                          <td className="px-3.5 py-2.5 whitespace-nowrap tabular-nums">
                            <span className="inline-flex whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-medium">
                              {O2O_CHANNEL_POLICY_META[sl.sourceChannel]
                                ?.shortBadgeVi ?? sl.sourceChannel}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5 whitespace-nowrap tabular-nums">
                            <span className="inline-flex whitespace-nowrap rounded-full bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-text)]">
                              {SHORTLINK_TARGET_CHANNEL_LABELS_VI[
                                sl.targetChannel
                              ] ?? sl.targetChannel}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5">
                            <div
                              title={sl.targetUrl}
                              className="max-w-[240px] truncate font-mono text-[11px]"
                            >
                              {sl.targetUrl}
                            </div>
                          </td>
                          <td className="px-3.5 py-2.5 text-right font-mono text-xs font-semibold whitespace-nowrap tabular-nums">
                            {sl.clickCount.toLocaleString('vi-VN')}
                          </td>
                          <td
                            className={`px-3.5 py-2.5 font-mono text-[10.5px] whitespace-nowrap tabular-nums ${mutedCls}`}
                          >
                            {formatDateTimeVi(sl.lastClickedAt)}
                          </td>
                          <td className="px-3.5 py-2.5 text-right">
                            <div className="whitespace-nowrap shrink-0 flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleCopyShortUrl(shortUrl)}
                                className={`whitespace-nowrap rounded-full border px-2.5 py-1 text-[10.5px] font-medium ${
                                  darkMode
                                    ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                                    : 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                                }`}
                              >
                                Sao chép
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={effectiveShortlinksPage}
              pageSize={effectiveShortlinksPageSize}
              totalItems={effectiveShortlinksTotal}
              onPageChange={(nextPage) => {
                setShortlinksPage(nextPage);
                shortlinksPag.setPage(nextPage);
              }}
              onPageSizeChange={(nextSize) => {
                setShortlinksPageSize(nextSize);
                setShortlinksPage(1);
                shortlinksPag.setPageSize(nextSize);
              }}
              pageSizeOptions={STANDARD_TABLE_PAGE_SIZE_OPTIONS}
              itemLabel="shortlink"
              loading={shortlinksLoading}
              hideWhenEmpty={false}
            />
          </div>
        </div>
      )}
    </section>
  );
}
