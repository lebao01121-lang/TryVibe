'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  LookbookCollectionType,
  Permission,
  ProductStatus,
  Role,
  type HomeStageResponse,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  extractList,
  getAdminSession,
  hasAdminPermission,
  type AdminStoredSession,
} from '@/lib/api-client';
import { emitPortalToast } from '../PortalToastBanner';
import type { AdminTabKey } from '@/lib/admin-navigation';
import {
  EditorialArticlesPublisherPanel,
  SeoMetadataEditorPanel,
  SocialProductFeedsHealthPanel,
  type EditorialCollectionSummary,
} from './EditorialStage8Panels';
import {
  HERO_DISPLAY_MODE_LABELS,
  formatAutoSlideIntervalVi,
  resolveAdminCarouselRotationPreview,
  type AdminCarouselRotationPreview,
} from './hero/hero-merchandising-utils';

export interface EditorialCmsNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface EditorialCmsTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
  onNotify?: (payload: EditorialCmsNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type EditorialSection = 'ARTICLES' | 'SEO' | 'FEEDS';

function mapRawToCollectionSummary(
  raw: Record<string, unknown>,
  collectionType: LookbookCollectionType,
): EditorialCollectionSummary | null {
  const id = String(raw.id ?? '').trim();
  const slug = String(raw.slug ?? raw.code ?? '').trim();
  if (!id || !slug) return null;
  return {
    id,
    slug,
    name: String(raw.name ?? raw.nameVi ?? slug),
    collectionType,
    imageUrl: String(
      raw.heroImageUrl ?? raw.coverImageUrl ?? raw.coverAssetUrl ?? '',
    ),
    seoTitle: typeof raw.seoTitle === 'string' ? raw.seoTitle : null,
    seoDescription:
      typeof raw.seoDescription === 'string' ? raw.seoDescription : null,
    ogImageUrl: typeof raw.ogImageUrl === 'string' ? raw.ogImageUrl : null,
  };
}

export function EditorialCmsTab({
  roles: rolesProp,
  session: sessionProp,
  darkMode = false,
  onNavigateTab,
  onNotify,
  onRefreshOverview,
}: EditorialCmsTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const canWrite =
    roles.includes(Role.SUPER_ADMIN) ||
    hasAdminPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE) ||
    hasAdminPermission(roles, Permission.CATALOG_PRODUCT_WRITE);

  const notify = useCallback(
    (payload: EditorialCmsNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [section, setSection] = useState<EditorialSection>('ARTICLES');
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [editorialCollections, setEditorialCollections] = useState<
    EditorialCollectionSummary[]
  >([]);
  const [liveHeroSummary, setLiveHeroSummary] = useState<{
    brandName: string | null;
    lineName: string | null;
    canonicalUrl: string | null;
    rotation: AdminCarouselRotationPreview | null;
  } | null>(null);

  const loadEditorialData = useCallback(async () => {
    const [prodRes, seasonRes, occRes, stageRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/products?limit=200&pageSize=200'),
      adminFetch<unknown>('/api/v1/admin/seasons'),
      adminFetch<unknown>('/api/v1/admin/occasions'),
      adminFetch<HomeStageResponse>('/bff/v1/storefront/home-stage'),
    ]);

    if (prodRes.ok) {
      setProducts(
        extractList<ProductSpuDto>(prodRes.data, ['items', 'products', 'list']),
      );
    }

    const nextCols: EditorialCollectionSummary[] = [];
    if (seasonRes.ok) {
      for (const s of extractList<Record<string, unknown>>(seasonRes.data, [
        'items',
        'seasons',
        'list',
      ])) {
        const mapped = mapRawToCollectionSummary(
          s,
          LookbookCollectionType.SEASONAL,
        );
        if (mapped) nextCols.push(mapped);
      }
    }
    if (occRes.ok) {
      for (const o of extractList<Record<string, unknown>>(occRes.data, [
        'items',
        'occasions',
        'list',
      ])) {
        const mapped = mapRawToCollectionSummary(
          o,
          LookbookCollectionType.OCCASION,
        );
        if (mapped) nextCols.push(mapped);
      }
    }
    setEditorialCollections(nextCols);

    if (stageRes.ok && stageRes.data) {
      const promoted = stageRes.data.promotedBrandLine;
      const slot = stageRes.data.activeSlot;
      const brandName = promoted?.brandName ?? slot?.targetBrandName ?? null;
      const lineName =
        promoted?.productLineNameVi ?? slot?.targetProductLineName ?? null;
      const canonicalUrl =
        promoted?.canonicalUrl ?? slot?.primaryCtaUrl ?? null;
      const rotation = resolveAdminCarouselRotationPreview({
        stageSlots: stageRes.data.carouselSlots ?? [],
        liveStage: stageRes.data,
      });
      setLiveHeroSummary({ brandName, lineName, canonicalUrl, rotation });
    }
  }, []);

  useEffect(() => {
    void loadEditorialData();
  }, [loadEditorialData]);

  const publishedCount = useMemo(
    () => products.filter((p) => p.status === ProductStatus.PUBLISHED).length,
    [products],
  );
  const seoCoveragePct =
    products.length > 0
      ? Math.round((publishedCount / products.length) * 100)
      : 0;

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';

  return (
    <div data-testid="editorial-cms-tab" className="space-y-4">
      <section className={`rounded-2xl border px-4 py-3 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight">
              Bài viết Gu Mặc, Tối ưu tìm kiếm &amp; Nguồn cấp sản phẩm
            </h2>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            {liveHeroSummary ? (
              <div
                data-testid="editorial-carousel-rotation-summary"
                className="flex flex-wrap items-center justify-end gap-1.5"
              >
                {liveHeroSummary.rotation ? (
                  <>
                    <span className="rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
                      {liveHeroSummary.rotation.sequenceSummaryText}
                    </span>
                    <span
                      className={`rounded-full border border-[var(--adm-border)] px-2.5 py-0.5 text-[10.5px] ${mutedCls}`}
                    >
                      {HERO_DISPLAY_MODE_LABELS[liveHeroSummary.rotation.effectiveMode]} ·{' '}
                      {formatAutoSlideIntervalVi(
                        liveHeroSummary.rotation.effectiveIntervalMs,
                      )}
                    </span>
                  </>
                ) : null}
                {liveHeroSummary.brandName || liveHeroSummary.lineName ? (
                  <span
                    title={
                      liveHeroSummary.canonicalUrl
                        ? `Trang chủ đang quảng bá: ${liveHeroSummary.brandName ?? ''} · ${liveHeroSummary.lineName ?? ''} (${liveHeroSummary.canonicalUrl})`
                        : undefined
                    }
                    className={`max-w-[260px] truncate rounded-full border border-[var(--adm-border)] px-2.5 py-0.5 text-[10.5px] ${mutedCls}`}
                  >
                    Đang phát:{' '}
                    <strong className={goldTextCls}>
                      {[liveHeroSummary.brandName, liveHeroSummary.lineName]
                        .filter(Boolean)
                        .join(' · ')}
                    </strong>
                  </span>
                ) : null}
              </div>
            ) : null}
            <button
              type="button"
              data-testid="editorial-open-model-styling-studio-btn"
              onClick={() => {
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(
                    new CustomEvent('atelier:admin-navigate', {
                      detail: { tab: 'model-styling-studio' },
                    }),
                  );
                }
              }}
              className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
            >
              Mở Phối đồ người mẫu →
            </button>
            {onNavigateTab ? (
              <button
                type="button"
                onClick={() => onNavigateTab('hero-stage')}
                className="shrink-0 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
              >
                Cấu hình Trang chủ →
              </button>
            ) : null}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--adm-border)] pt-3">
          <div className="flex flex-wrap gap-2">
            {(
              [
                ['ARTICLES', '1. Bài viết Gu Mặc & Lookbook'],
                ['SEO', '2. Tiêu đề & Mô tả Tìm kiếm Google'],
                ['FEEDS', '3. Nguồn cấp Sản phẩm Quảng cáo'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-testid={`editorial-subtab-${key.toLowerCase()}`}
                onClick={() => setSection(key)}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  section === key
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="min-w-[240px] flex-1 sm:max-w-sm">
            <LiveStreamProgressBar
              percent={seoCoveragePct}
              tone="gold"
              height="xs"
              isDark={darkMode}
              label={
                <>
                  Sản phẩm đang mở bán:{' '}
                  <AnimatedTelemetryNumber value={publishedCount} /> /{' '}
                  <AnimatedTelemetryNumber value={products.length} /> mẫu
                </>
              }
              rightText={`${seoCoveragePct}% đang mở bán`}
            />
          </div>
        </div>
      </section>

      {section === 'ARTICLES' ? (
        <EditorialArticlesPublisherPanel
          products={products}
          canWrite={canWrite}
          darkMode={darkMode}
          onNotify={notify}
        />
      ) : null}

      {section === 'SEO' ? (
        <SeoMetadataEditorPanel
          products={products}
          collections={editorialCollections}
          canWrite={canWrite}
          darkMode={darkMode}
          onNotify={notify}
          onSaved={() => {
            void loadEditorialData();
            onRefreshOverview?.();
          }}
        />
      ) : null}

      {section === 'FEEDS' ? (
        <SocialProductFeedsHealthPanel darkMode={darkMode} onNotify={notify} />
      ) : null}
    </div>
  );
}
