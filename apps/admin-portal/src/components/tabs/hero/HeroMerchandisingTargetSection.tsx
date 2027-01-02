'use client';

import { useMemo, useState } from 'react';
import {
  CopyrightReadinessStatus,
  HeroTargetScope,
  type BrandDto,
  type BrandProductLineDto,
  type MarketingCampaignDto,
  type ProductLineMerchandisingReadinessDto,
} from '@atelier/contracts';
import { normalizeAdminMediaUrl } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  BRAND_TYPE_LABELS,
  COPYRIGHT_STATUS_META,
  HERO_TARGET_SCOPE_OPTIONS,
  buildCanonicalCampaignUrl,
  buildCanonicalCollectionUrl,
  formatVnDateOnly,
  formatVndCompact,
  type FeaturedLineCueValidationResult,
  type HeroFeaturedLineItemDraft,
  type HeroPublishGuardResult,
} from './hero-merchandising-utils';

export interface HeroCollectionOption {
  slug: string;
  name: string;
  kind: 'SEASON' | 'OCCASION';
}

export interface HeroMerchandisingTargetSectionProps {
  darkMode: boolean;
  targetScope: HeroTargetScope;
  onChangeScope: (scope: HeroTargetScope) => void;
  brands: readonly BrandDto[];
  productLines: readonly BrandProductLineDto[];
  brandsLoading: boolean;
  targetBrandId: string;
  targetProductLineId: string;
  onChangeBrandId: (brandId: string) => void;
  onChangeProductLineId: (lineId: string) => void;
  onOpenQuickCreateLine: () => void;
  readiness: ProductLineMerchandisingReadinessDto | null;
  readinessLoading: boolean;
  readinessError: string | null;
  onReloadReadiness: () => void;
  publishGuard: HeroPublishGuardResult;
  enableHeroFilmstrip: boolean;
  enableTryonLineCta: boolean;
  onChangeEnableHeroFilmstrip: (checked: boolean) => void;
  onChangeEnableTryonLineCta: (checked: boolean) => void;
  featuredLineItems: readonly HeroFeaturedLineItemDraft[];
  onChangeFeaturedLineItems: (items: HeroFeaturedLineItemDraft[]) => void;
  cueValidation: FeaturedLineCueValidationResult;
  collections: readonly HeroCollectionOption[];
  targetCollectionSlug: string;
  onChangeCollectionSlug: (slug: string) => void;
  campaigns: readonly MarketingCampaignDto[];
  selectedFlashCampaignSlug: string;
  onSelectFlashCampaignSlug: (slug: string) => void;
}

const COPYRIGHT_BADGE_TONE_CLS: Readonly<
  Record<'emerald' | 'gold' | 'amber' | 'rose', string>
> = {
  emerald:
    'border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  gold: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
  amber:
    'border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  rose: 'border-rose-500/55 bg-rose-500/15 text-rose-700 dark:text-rose-300',
};

export function HeroMerchandisingTargetSection({
  targetScope,
  onChangeScope,
  brands,
  productLines,
  brandsLoading,
  targetBrandId,
  targetProductLineId,
  onChangeBrandId,
  onChangeProductLineId,
  onOpenQuickCreateLine,
  readiness,
  readinessLoading,
  readinessError,
  onReloadReadiness,
  publishGuard,
  enableHeroFilmstrip,
  enableTryonLineCta,
  onChangeEnableHeroFilmstrip,
  onChangeEnableTryonLineCta,
  featuredLineItems,
  onChangeFeaturedLineItems,
  cueValidation,
  collections,
  targetCollectionSlug,
  onChangeCollectionSlug,
  campaigns,
  selectedFlashCampaignSlug,
  onSelectFlashCampaignSlug,
}: HeroMerchandisingTargetSectionProps) {
  const [pinSectionOpen, setPinSectionOpen] = useState(
    featuredLineItems.length > 0,
  );
  const [pinSearch, setPinSearch] = useState('');

  const linesForSelectedBrand = useMemo(
    () =>
      targetBrandId
        ? productLines.filter((line) => line.brandId === targetBrandId)
        : [],
    [productLines, targetBrandId],
  );

  const selectedBrand = useMemo(
    () => brands.find((b) => b.id === targetBrandId) ?? null,
    [brands, targetBrandId],
  );

  const featuredByProductId = useMemo(() => {
    const map = new Map<string, HeroFeaturedLineItemDraft>();
    for (const item of featuredLineItems) {
      map.set(item.productId, item);
    }
    return map;
  }, [featuredLineItems]);

  const readinessProducts = useMemo(
    () => readiness?.products ?? [],
    [readiness],
  );

  const filteredLineProducts = useMemo(() => {
    const q = pinSearch.trim().toLowerCase();
    if (!q) return readinessProducts;
    return readinessProducts.filter((p) =>
      `${p.name} ${p.slug} ${p.subtitle ?? ''}`.toLowerCase().includes(q),
    );
  }, [readinessProducts, pinSearch]);

  const pinProductsPag = usePagination(filteredLineProducts, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [pinSearch, targetProductLineId, pinSectionOpen],
  });

  const handleTogglePinProduct = (productId: string) => {
    if (featuredByProductId.has(productId)) {
      const next = featuredLineItems
        .filter((item) => item.productId !== productId)
        .map((item, idx) => ({ ...item, sortOrder: idx }));
      onChangeFeaturedLineItems(next);
      return;
    }
    const next: HeroFeaturedLineItemDraft[] = [
      ...featuredLineItems,
      {
        productId,
        sortOrder: featuredLineItems.length,
        cueStartSec: '',
        cueEndSec: '',
        highlightNoteVi: '',
      },
    ];
    onChangeFeaturedLineItems(next);
  };

  const handleUpdatePinField = (
    productId: string,
    patch: Partial<
      Pick<HeroFeaturedLineItemDraft, 'cueStartSec' | 'cueEndSec' | 'highlightNoteVi'>
    >,
  ) => {
    const next = featuredLineItems.map((item) =>
      item.productId === productId ? { ...item, ...patch } : item,
    );
    onChangeFeaturedLineItems(next);
  };

  const cardCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const innerCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';

  const copyrightMeta = readiness
    ? COPYRIGHT_STATUS_META[readiness.copyrightStatus] ??
      COPYRIGHT_STATUS_META[CopyrightReadinessStatus.VALID]
    : null;

  return (
    <div
      data-testid="hero-merchandising-target-section"
      className={`space-y-3.5 rounded-2xl border p-4 text-xs sm:col-span-2 ${cardCls}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
            Đích Quảng Bá Thương Hiệu &amp; Dòng Sản Phẩm (Merchandising Target)
          </p>
          <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
            Chọn đích trưng bày để tự động đồng bộ đường dẫn nút bấm chính, kiểm chứng tồn kho và bản quyền.
          </p>
        </div>
      </div>

      {/* 4 Target Scope Pills */}
      <div
        role="radiogroup"
        aria-label="Phạm vi đích quảng bá Hero"
        className="grid gap-2 sm:grid-cols-2"
      >
        {HERO_TARGET_SCOPE_OPTIONS.map((opt) => {
          const active = targetScope === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              data-testid={`hero-scope-pill-${opt.value.toLowerCase()}`}
              onClick={() => onChangeScope(opt.value)}
              className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all ${
                active
                  ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                  : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
              }`}
            >
              <span className="truncate">{opt.labelVi}</span>
              {opt.badgeVi ? (
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[9.5px] font-semibold ${
                    active
                      ? 'bg-[var(--adm-surface)]/20 text-[var(--adm-surface)]'
                      : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                  }`}
                >
                  {opt.badgeVi}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* SCOPE 1: BRAND & PRODUCT LINE */}
      {targetScope === HeroTargetScope.BRAND_PRODUCT_LINE ? (
        <div className="space-y-3.5 pt-1">
          {/* 2 Cascading Dropdowns on 1 Row + Quick Create Line Button */}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs">
              <span className={`font-medium ${secondaryCls}`}>
                Thương hiệu quảng bá *
              </span>
              <select
                value={targetBrandId}
                disabled={brandsLoading}
                data-testid="hero-target-brand-select"
                onChange={(e) => onChangeBrandId(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="">
                  {brandsLoading ? 'Đang tải thương hiệu...' : '-- Chọn Thương hiệu --'}
                </option>
                {brands.map((brand) => (
                  <option key={brand.id} value={brand.id}>
                    {brand.name} ({BRAND_TYPE_LABELS[brand.brandType]})
                  </option>
                ))}
              </select>
            </label>

            <div className="text-xs">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="hero-target-line-select"
                  className={`font-medium ${secondaryCls}`}
                >
                  Dòng sản phẩm hiển thị *
                </label>
                <button
                  type="button"
                  data-testid="hero-quick-create-line-btn"
                  disabled={!selectedBrand}
                  onClick={onOpenQuickCreateLine}
                  title={
                    selectedBrand
                      ? `Tạo nhanh dòng sản phẩm mới cho ${selectedBrand.name}`
                      : 'Chọn Thương hiệu trước để tạo nhanh dòng sản phẩm'
                  }
                  className={`whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:cursor-not-allowed disabled:opacity-45 ${goldTextCls}`}
                >
                  + Tạo nhanh Dòng sản phẩm
                </button>
              </div>
              <select
                id="hero-target-line-select"
                data-testid="hero-target-line-select"
                value={targetProductLineId}
                disabled={!targetBrandId || brandsLoading}
                onChange={(e) => onChangeProductLineId(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="">
                  {!targetBrandId
                    ? '-- Chọn Thương hiệu trước --'
                    : linesForSelectedBrand.length === 0
                      ? '-- Chưa có dòng nào (bấm + Tạo nhanh) --'
                      : '-- Chọn Dòng sản phẩm --'}
                </option>
                {linesForSelectedBrand.map((line) => (
                  <option key={line.id} value={line.id}>
                    {line.nameVi} ({line.code})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Live Merchandising Readiness Strip */}
          {targetProductLineId ? (
            <div
              data-testid="hero-live-readiness-strip"
              className={`space-y-3 rounded-2xl border p-3.5 ${innerCardCls}`}
            >
              {readinessLoading ? (
                <div className={`flex items-center justify-between py-2 text-[11px] ${mutedCls}`}>
                  <span>Đang kiểm chứng kệ hàng, tồn kho &amp; bản quyền dòng sản phẩm...</span>
                  <span className="animate-pulse font-mono">LOADING</span>
                </div>
              ) : readinessError ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#C81E1E] dark:text-rose-300">
                  <span>{readinessError}</span>
                  <button
                    type="button"
                    onClick={onReloadReadiness}
                    className="rounded-full border border-current px-2.5 py-0.5 text-[10.5px]"
                  >
                    Thử lại
                  </button>
                </div>
              ) : readiness ? (
                <>
                  {/* Brand + Line Identity & KPI Strip */}
                  <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--adm-border)] pb-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      {readiness.brand.logoUrl ? (
                        <img
                          src={
                            normalizeAdminMediaUrl(readiness.brand.logoUrl) ||
                            readiness.brand.logoUrl
                          }
                          alt={readiness.brand.name}
                          className="h-9 w-9 shrink-0 rounded-xl border border-[var(--adm-border-strong)] object-cover"
                        />
                      ) : (
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--adm-text)] bg-[var(--adm-text)] font-editorial text-sm font-semibold text-[var(--adm-surface)]">
                          {readiness.brand.name.slice(0, 2).toUpperCase()}
                        </span>
                      )}
                      <div className="min-w-0">
                        <p className="truncate font-semibold" title={`${readiness.brand.name} · ${readiness.line.nameVi}`}>
                          {readiness.brand.name}{' '}
                          <span className={mutedCls}>·</span>{' '}
                          <span className={goldTextCls}>{readiness.line.nameVi}</span>
                        </p>
                        <p
                          className={`truncate font-mono text-[10.5px] ${mutedCls}`}
                          title={readiness.canonicalUrl}
                        >
                          {readiness.canonicalUrl}
                        </p>
                      </div>
                    </div>

                    {copyrightMeta ? (
                      <span
                        data-testid="hero-readiness-copyright-badge"
                        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold tabular-nums ${
                          COPYRIGHT_BADGE_TONE_CLS[copyrightMeta.tone]
                        }`}
                      >
                        {copyrightMeta.labelVi}
                        {readiness.ngayHetHan
                          ? ` · ${formatVnDateOnly(readiness.ngayHetHan)}`
                          : ''}
                      </span>
                    ) : null}
                  </div>

                  {/* 4 Live Readiness Counters */}
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className={`rounded-xl border border-[var(--adm-border)] px-2.5 py-2 ${cardCls}`}>
                      <p className={`text-[10px] ${mutedCls}`}>Đang mở bán</p>
                      <p className="mt-0.5 whitespace-nowrap font-mono text-sm font-bold tabular-nums">
                        {readiness.publishedCount} mẫu
                      </p>
                    </div>
                    <div
                      className={`rounded-xl border px-2.5 py-2 ${
                        readiness.inStockCount === 0
                          ? 'border-amber-500/50 bg-amber-500/12 text-amber-800 dark:text-amber-300'
                          : `border-[var(--adm-border)] ${cardCls}`
                      }`}
                    >
                      <p className="text-[10px] opacity-80">Còn hàng sẵn kho</p>
                      <p className="mt-0.5 whitespace-nowrap font-mono text-sm font-bold tabular-nums">
                        {readiness.inStockCount} mẫu
                      </p>
                    </div>
                    <div className={`rounded-xl border border-[var(--adm-border)] px-2.5 py-2 ${cardCls}`}>
                      <p className={`text-[10px] ${mutedCls}`}>Hỗ trợ Thử đồ AI</p>
                      <p className="mt-0.5 whitespace-nowrap font-mono text-sm font-bold tabular-nums">
                        {readiness.tryonEnabledCount} mẫu
                      </p>
                    </div>
                    <div className={`rounded-xl border border-[var(--adm-border)] px-2.5 py-2 ${cardCls}`}>
                      <p className={`text-[10px] ${mutedCls}`}>Bản quyền</p>
                      <p className="mt-0.5 truncate text-[11px] font-semibold">
                        {copyrightMeta?.shortLabelVi ?? 'Hợp lệ'}
                      </p>
                    </div>
                  </div>

                  {/* Real Product Thumbnail Strip (4–6 items) */}
                  {readinessProducts.length > 0 ? (
                    <div>
                      <p className={`mb-1.5 text-[10.5px] font-medium ${mutedCls}`}>
                        Kệ hàng thực tế của dòng ({Math.min(6, readinessProducts.length)}/{readinessProducts.length} mẫu đầu):
                      </p>
                      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                        {readinessProducts.slice(0, 6).map((item) => (
                          <div
                            key={item.productId}
                            title={`${item.name} — ${formatVndCompact(item.salePriceVnd ?? item.minPriceVnd)} (${item.inStock ? 'Còn hàng' : 'Chờ hàng'})`}
                            className={`overflow-hidden rounded-xl border border-[var(--adm-border)] ${cardCls}`}
                          >
                            <div className="relative aspect-[3/4] w-full bg-[#111214]/10">
                              {item.primaryImageUrl ? (
                                <img
                                  src={
                                    normalizeAdminMediaUrl(item.primaryImageUrl) ||
                                    item.primaryImageUrl
                                  }
                                  alt={item.name}
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <div className="flex h-full w-full items-center justify-center text-[9px] text-[var(--adm-text-muted)]">
                                  Chưa ảnh
                                </div>
                              )}
                              <span
                                className={`absolute top-1 right-1 h-2 w-2 rounded-full ring-1 ring-white ${
                                  item.inStock ? 'bg-emerald-500' : 'bg-amber-500'
                                }`}
                              />
                              {item.isTryonEnabled ? (
                                <span className="absolute bottom-1 left-1 rounded bg-[#111214]/85 px-1 py-0.2 font-mono text-[8px] font-bold text-[#F4F4F5]">
                                  AI
                                </span>
                              ) : null}
                            </div>
                            <div className="p-1.5">
                              <p className="truncate text-[10px] font-medium">
                                {item.name}
                              </p>
                              <p className={`whitespace-nowrap font-mono text-[9.5px] tabular-nums ${goldTextCls}`}>
                                {formatVndCompact(item.flashPriceVnd ?? item.salePriceVnd ?? item.minPriceVnd)}
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <p className={`rounded-xl border border-dashed border-[var(--adm-border-strong)] px-3 py-2 text-[11px] ${mutedCls}`}>
                      Dòng sản phẩm này chưa có mẫu SPU nào được gán. Bạn có thể gán sản phẩm trong tab Danh mục sản phẩm → Thương hiệu &amp; Dòng sản phẩm.
                    </p>
                  )}

                  {/* Smart Alerts & Publish Guard */}
                  {publishGuard.blockReasonVi ? (
                    <div
                      role="alert"
                      data-testid="hero-copyright-expired-alert"
                      className="rounded-xl border border-rose-500/55 bg-rose-500/12 px-3.5 py-2.5 text-[11px] leading-relaxed text-rose-800 dark:text-rose-200"
                    >
                      <strong className="font-semibold">
                        ⛔ Chốt chặn Bản quyền quá hạn:
                      </strong>{' '}
                      {publishGuard.blockReasonVi}
                    </div>
                  ) : null}

                  {publishGuard.stockWarningVi ? (
                    <div
                      role="status"
                      data-testid="hero-zero-stock-warning"
                      className="rounded-xl border border-amber-500/50 bg-amber-500/12 px-3.5 py-2 text-[11px] leading-relaxed text-amber-900 dark:text-amber-200"
                    >
                      <strong className="font-semibold">⚠ Cảnh báo tồn kho:</strong>{' '}
                      {publishGuard.stockWarningVi}
                    </div>
                  ) : null}

                  {publishGuard.copyrightWarningVi ? (
                    <div className="rounded-xl border border-amber-500/45 bg-amber-500/10 px-3.5 py-2 text-[11px] text-amber-900 dark:text-amber-200">
                      <strong>⏰ Lưu ý bản quyền:</strong>{' '}
                      {publishGuard.copyrightWarningVi}
                    </div>
                  ) : null}

                  {publishGuard.extraWarnings.length > 0 ? (
                    <ul className={`list-disc space-y-0.5 pl-4 text-[11px] ${mutedCls}`}>
                      {publishGuard.extraWarnings.map((warning, idx) => (
                        <li key={`${warning}-${idx}`}>{warning}</li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          {/* 2 Clean Feature Toggle Switches */}
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 ${innerCardCls}`}
            >
              <span className="text-[11.5px] leading-snug font-medium">
                Hiện huy hiệu Thương hiệu &amp; Khay trượt sản phẩm ngay trên Video
              </span>
              <input
                type="checkbox"
                data-testid="hero-toggle-filmstrip"
                checked={enableHeroFilmstrip}
                onChange={(e) => onChangeEnableHeroFilmstrip(e.target.checked)}
                className="h-4 w-4 shrink-0 accent-[var(--adm-text)]"
              />
            </label>

            <label
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 ${innerCardCls}`}
            >
              <span className="text-[11.5px] leading-snug font-medium">
                Hiện nút &ldquo;Mặc thử dòng này bằng AI&rdquo;
              </span>
              <input
                type="checkbox"
                data-testid="hero-toggle-tryon-line-cta"
                checked={enableTryonLineCta}
                onChange={(e) => onChangeEnableTryonLineCta(e.target.checked)}
                className="h-4 w-4 shrink-0 accent-[var(--adm-text)]"
              />
            </label>
          </div>

          {/* Collapsible Featured Products + Video Cue Sync */}
          {targetProductLineId ? (
            <div className={`rounded-2xl border p-3.5 ${innerCardCls}`}>
              <button
                type="button"
                data-testid="hero-pin-products-toggle"
                onClick={() => setPinSectionOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold"
              >
                <span className={goldTextCls}>
                  Ghim mẫu xuất hiện trong Video &amp; Đồng bộ mốc giây (Tùy chọn)
                  {featuredLineItems.length > 0
                    ? ` · Đã ghim ${featuredLineItems.length} mẫu`
                    : ''}
                </span>
                <span className={`shrink-0 ${mutedCls}`}>
                  {pinSectionOpen ? 'Thu gọn ▲' : 'Mở rộng ▼'}
                </span>
              </button>

              {pinSectionOpen ? (
                <div className="mt-3 space-y-3 border-t border-[var(--adm-border)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className={`text-[11px] ${mutedCls}`}>
                      Khuyên chọn 2–6 mẫu tiêu biểu xuất hiện trong video để làm nổi bật theo từng mốc giây.
                    </p>
                    <input
                      type="search"
                      value={pinSearch}
                      onChange={(e) => setPinSearch(e.target.value)}
                      placeholder="Tìm mẫu trong dòng..."
                      className={`w-48 rounded-full border px-3 py-1 text-[11px] outline-none ${inputCls}`}
                    />
                  </div>

                  {featuredLineItems.length > 6 ? (
                    <p className="rounded-lg border border-amber-500/45 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                      Đang ghim {featuredLineItems.length} mẫu — khuyên giữ từ 2 đến 6 mẫu để khay trượt trên Video gọn mắt nhất.
                    </p>
                  ) : null}

                  {readinessProducts.length === 0 ? (
                    <p className={`py-3 text-center text-[11px] ${mutedCls}`}>
                      Dòng sản phẩm chưa có mẫu nào để ghim.
                    </p>
                  ) : filteredLineProducts.length === 0 ? (
                    <p className={`py-3 text-center text-[11px] ${mutedCls}`}>
                      Không tìm thấy mẫu phù hợp từ khóa.
                    </p>
                  ) : (
                    <div className="overflow-hidden rounded-xl border border-[var(--adm-border)]">
                      <div className="divide-y divide-[var(--adm-border)]">
                        {pinProductsPag.paginatedItems.map((prod) => {
                          const pinned = featuredByProductId.get(prod.productId);
                          const cueErr =
                            cueValidation.errorsByProductId[prod.productId];
                          return (
                            <div key={prod.productId} className="p-2.5">
                              <div className="flex items-center gap-2.5">
                                <input
                                  type="checkbox"
                                  checked={Boolean(pinned)}
                                  onChange={() =>
                                    handleTogglePinProduct(prod.productId)
                                  }
                                  aria-label={`Ghim mẫu ${prod.name}`}
                                  className="h-4 w-4 shrink-0 accent-[var(--adm-text)]"
                                />
                                <div className="h-10 w-8 shrink-0 overflow-hidden rounded-md border border-white/15 bg-[#111214]/10">
                                  {prod.primaryImageUrl ? (
                                    <img
                                      src={
                                        normalizeAdminMediaUrl(prod.primaryImageUrl) ||
                                        prod.primaryImageUrl
                                      }
                                      alt={prod.name}
                                      className="h-full w-full object-cover"
                                    />
                                  ) : null}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <p
                                    className="max-w-[260px] truncate text-xs font-medium"
                                    title={prod.name}
                                  >
                                    {prod.name}
                                  </p>
                                  <p className={`whitespace-nowrap font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                                    {formatVndCompact(prod.salePriceVnd ?? prod.minPriceVnd)}{' '}
                                    · {prod.inStock ? 'Còn hàng' : 'Tạm hết'}{' '}
                                    {prod.isTryonEnabled ? '· AI Try-On' : ''}
                                  </p>
                                </div>
                              </div>

                              {pinned ? (
                                <div className="mt-2.5 grid gap-2 pl-6 sm:grid-cols-[110px_110px_1fr]">
                                  <label className="text-[10.5px]">
                                    <span className={mutedCls}>Từ giây (VD: 0)</span>
                                    <input
                                      type="number"
                                      min={0}
                                      step="1"
                                      value={pinned.cueStartSec}
                                      onChange={(e) =>
                                        handleUpdatePinField(prod.productId, {
                                          cueStartSec: e.target.value,
                                        })
                                      }
                                      placeholder="0"
                                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-[11px] tabular-nums outline-none ${inputCls}`}
                                    />
                                  </label>
                                  <label className="text-[10.5px]">
                                    <span className={mutedCls}>Đến giây (VD: 8)</span>
                                    <input
                                      type="number"
                                      min={0}
                                      step="1"
                                      value={pinned.cueEndSec}
                                      onChange={(e) =>
                                        handleUpdatePinField(prod.productId, {
                                          cueEndSec: e.target.value,
                                        })
                                      }
                                      placeholder="8"
                                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-[11px] tabular-nums outline-none ${
                                        cueErr
                                          ? 'border-rose-500 bg-rose-500/10'
                                          : inputCls
                                      }`}
                                    />
                                  </label>
                                  <label className="text-[10.5px]">
                                    <span className={mutedCls}>Ghi chú nổi bật</span>
                                    <input
                                      type="text"
                                      maxLength={240}
                                      value={pinned.highlightNoteVi}
                                      onChange={(e) =>
                                        handleUpdatePinField(prod.productId, {
                                          highlightNoteVi: e.target.value,
                                        })
                                      }
                                      placeholder="VD: Thiết kế xuất hiện đầu clip"
                                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 text-[11px] outline-none ${inputCls}`}
                                    />
                                  </label>
                                  {cueErr ? (
                                    <p
                                      role="alert"
                                      className="text-[10.5px] font-medium text-rose-600 sm:col-span-3 dark:text-rose-300"
                                    >
                                      ⚠ {cueErr}
                                    </p>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                      <PaginationBar
                        compact
                        page={pinProductsPag.page}
                        pageSize={pinProductsPag.pageSize}
                        totalItems={pinProductsPag.totalItems}
                        onPageChange={pinProductsPag.setPage}
                        onPageSizeChange={pinProductsPag.setPageSize}
                        pageSizeOptions={pinProductsPag.pageSizeOptions}
                        itemLabel="mẫu trong dòng"
                      />
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* SCOPE 2: SEASONAL / OCCASION COLLECTION */}
      {targetScope === HeroTargetScope.SEASONAL_COLLECTION ? (
        <div className="space-y-2 pt-1">
          <label className="block text-xs">
            <span className={`font-medium ${secondaryCls}`}>
              Chọn Bộ sưu tập Mùa / Dịp mặc *
            </span>
            <select
              data-testid="hero-target-collection-select"
              value={targetCollectionSlug}
              onChange={(e) => onChangeCollectionSlug(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="">-- Chọn Bộ sưu tập Mùa / Dịp mặc --</option>
              {collections.map((col) => (
                <option key={`${col.kind}-${col.slug}`} value={col.slug}>
                  [{col.kind === 'SEASON' ? 'Mùa Lookbook' : 'Dịp mặc'}]{' '}
                  {col.name} ({buildCanonicalCollectionUrl(col.slug)})
                </option>
              ))}
            </select>
          </label>
          <p className={`text-[11px] ${mutedCls}`}>
            Đường dẫn nút bấm chính sẽ tự điền thành{' '}
            <code className="font-mono">
              {buildCanonicalCollectionUrl(targetCollectionSlug)}
            </code>
            .
          </p>
        </div>
      ) : null}

      {/* SCOPE 3: FLASH SALE CAMPAIGN */}
      {targetScope === HeroTargetScope.FLASH_SALE_CAMPAIGN ? (
        <div className="space-y-2 pt-1">
          <label className="block text-xs">
            <span className={`font-medium ${secondaryCls}`}>
              Chọn Chiến dịch / Flash Sale đích *
            </span>
            <select
              data-testid="hero-target-flash-campaign-select"
              value={selectedFlashCampaignSlug}
              onChange={(e) => onSelectFlashCampaignSlug(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="">-- Chọn Chiến dịch Khuyến mãi --</option>
              {campaigns.map((camp) => (
                <option key={camp.id} value={camp.slug}>
                  {camp.name} ({camp.code}) · {buildCanonicalCampaignUrl(camp.slug)}
                </option>
              ))}
            </select>
          </label>
          <p className={`text-[11px] ${mutedCls}`}>
            Đường dẫn nút bấm chính sẽ tự điền thành{' '}
            <code className="font-mono">
              {buildCanonicalCampaignUrl(selectedFlashCampaignSlug)}
            </code>
            .
          </p>
        </div>
      ) : null}

      {/* SCOPE 4: CUSTOM URL */}
      {targetScope === HeroTargetScope.CUSTOM_URL ? (
        <p className={`rounded-xl border border-dashed border-[var(--adm-border-strong)] px-3 py-2 text-[11px] ${mutedCls}`}>
          Chế độ Đường dẫn tùy chỉnh: Ô &ldquo;Đường dẫn nút bấm chính&rdquo; bên dưới đã được mở khóa để bạn nhập trực tiếp mọi đường dẫn nội bộ hoặc trang đích riêng.
        </p>
      ) : null}
    </div>
  );
}
