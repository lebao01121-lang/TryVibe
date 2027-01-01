import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { DynamicHeroStage } from '@/components/DynamicHeroStage';
import { HomeOutfitStudioBridge } from '@/components/HomeOutfitStudioBridge';
import { PersonalizedRecommendationsShelf } from '@/components/PersonalizedRecommendationsShelf';
import { AtelierCraftJourney } from '@/features/atelier-story/AtelierCraftJourney';
import { FinaleShowcase } from '@/features/finale/FinaleShowcase';
import { CategoryQuickShopStrip } from '@/features/home/CategoryQuickShopStrip';
import { IntroCurtain } from '@/features/intro/IntroCurtain';
import { OccasionShowcase } from '@/features/occasion/OccasionShowcase';
import { ClothingRack3D } from '@/features/rack-3d/ClothingRack3D';
import { SeasonLookbookTrack } from '@/features/seasons-lookbook/SeasonLookbookTrack';
import {
  fetchActiveFlashSales,
  fetchOccasionLookbooks,
  fetchRackCollection,
  fetchSeasonalCollections,
  fetchStorefrontBootstrap,
  fetchStorefrontHomeStage,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import { withFlashSalePrices } from '@/lib/catalog-data';
import {
  buildOrganizationJsonLd,
  buildWebSiteJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  return {
    title: 'TryVibe · Fashion Store — Thời Trang May Sẵn Cao Cấp & Thử Đồ AI',
    description:
      'Cửa hàng thời trang Quiet Luxury sẵn kho XS–XL tại Hà Nội & TP.HCM: giá treo 3D WebGL, chọn trang phục theo dịp, phối đồ Mix & Match Studio và phòng thử đồ AI riêng tư.',
    alternates: {
      canonical: `${siteUrl}/`,
    },
    openGraph: {
      title: 'TryVibe · Fashion Store — Thời Trang May Sẵn Cao Cấp & Thử Đồ AI',
      description:
        'Khám phá thiết kế lụa tơ tằm Bảo Lộc và linen hữu cơ sẵn kho XS–XL, ưu đãi Flash Sale, giá treo 3D WebGL và phòng thử đồ AI riêng tư tự xóa ảnh sau 15 phút.',
      siteName: 'TryVibe Fashion Store',
      type: 'website',
      url: `${siteUrl}/`,
      locale: 'vi_VN',
    },
  };
}

interface HomePageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

function readSingleQueryParam(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export default async function HomePage({ searchParams }: HomePageProps) {
  const resolvedSearchParams = searchParams ? await searchParams : {};
  const previewQuery = {
    preview_campaign_id: readSingleQueryParam(
      resolvedSearchParams.preview_campaign_id,
    ),
    preview_slot_id: readSingleQueryParam(resolvedSearchParams.preview_slot_id),
    at: readSingleQueryParam(resolvedSearchParams.at),
    token: readSingleQueryParam(resolvedSearchParams.token),
  };

  const [
    bootstrapRes,
    homeStageRes,
    rackRes,
    occasionsRes,
    seasonsRes,
    catalogRes,
    flashSalesRes,
  ] = await Promise.allSettled([
    fetchStorefrontBootstrap(),
    fetchStorefrontHomeStage(previewQuery),
    fetchRackCollection(),
    fetchOccasionLookbooks(),
    fetchSeasonalCollections(),
    fetchStorefrontProducts({ limit: 32 }),
    fetchActiveFlashSales(),
  ]);

  const bootstrap =
    bootstrapRes.status === 'fulfilled'
      ? bootstrapRes.value
      : await fetchStorefrontBootstrap();
  const initialHomeStage =
    homeStageRes.status === 'fulfilled' ? homeStageRes.value : null;
  const rackItems = rackRes.status === 'fulfilled' ? rackRes.value : [];
  const occasions =
    occasionsRes.status === 'fulfilled' ? occasionsRes.value : [];
  const seasons = seasonsRes.status === 'fulfilled' ? seasonsRes.value : [];
  const studioProducts =
    catalogRes.status === 'fulfilled' && catalogRes.value.products.length > 0
      ? catalogRes.value.products
      : bootstrap.featuredProducts;
  const activeFlashSales =
    flashSalesRes.status === 'fulfilled' ? flashSalesRes.value : [];

  const categoryCounts: Record<string, number> = {};
  if (
    catalogRes.status === 'fulfilled' &&
    catalogRes.value.facetDistribution.categories.length > 0
  ) {
    for (const bucket of catalogRes.value.facetDistribution.categories) {
      categoryCounts[bucket.slug] = bucket.count;
    }
  } else {
    for (const p of studioProducts) {
      if (p.categorySlug) {
        categoryCounts[p.categorySlug] =
          (categoryCounts[p.categorySlug] ?? 0) + 1;
      }
    }
  }

  const siteUrl = getSiteBaseUrl();
  const homeJsonLd = [
    buildOrganizationJsonLd(siteUrl),
    buildWebSiteJsonLd(siteUrl),
  ];

  const isBffUnavailable =
    bootstrap.source === 'bff-unavailable' ||
    (catalogRes.status === 'fulfilled' &&
      catalogRes.value.source === 'bff-unavailable');
  const connectionErrorMessage =
    bootstrap.connectionError ||
    (catalogRes.status === 'fulfilled'
      ? catalogRes.value.connectionError
      : null) ||
    'Không thể kết nối tới máy chủ cửa hàng (BFF). Vui lòng thử tải lại trang sau giây lát.';
  const isCatalogCompletelyEmpty =
    !isBffUnavailable &&
    studioProducts.length === 0 &&
    rackItems.length === 0 &&
    occasions.length === 0 &&
    seasons.length === 0;

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeSafeJsonLd(homeJsonLd) }}
      />
      <IntroCurtain intro={bootstrap.intro} />
      <Suspense fallback={null}>
        <DynamicHeroStage
          initialStage={initialHomeStage}
          fallbackHero={bootstrap.hero}
          tagline={bootstrap.intro.tagline}
          catalogProducts={studioProducts}
        />
      </Suspense>

      {isBffUnavailable ? (
        <section
          data-testid="storefront-bff-unavailable-banner"
          data-nav-theme="light"
          role="alert"
          className="border-b border-[#B08A4A]/30 bg-[#FBF7EF] px-6 py-10 text-[#1C1410]"
        >
          <div className="mx-auto flex max-w-5xl flex-col items-start justify-between gap-5 rounded-3xl border border-[#B08A4A]/45 bg-[#F4EBDA]/75 p-7 sm:flex-row sm:items-center">
            <div className="space-y-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[#8A672C]">
                Thông báo kết nối hệ thống
              </p>
              <h2 className="font-editorial text-2xl font-normal text-[#1C1410] sm:text-3xl">
                Cửa hàng đang tạm gián đoạn kết nối dữ liệu
              </h2>
              <p className="max-w-2xl text-xs leading-relaxed text-[#5C4B41]">
                {connectionErrorMessage}
              </p>
            </div>
            <Link
              href="/"
              className="shrink-0 rounded-full bg-[#1C1410] px-6 py-2.5 text-xs font-medium uppercase tracking-[0.18em] text-[#EBCF8F] transition-opacity hover:opacity-90"
            >
              Tải lại trang
            </Link>
          </div>
        </section>
      ) : null}

      {isCatalogCompletelyEmpty ? (
        <section
          data-testid="storefront-empty-catalog-state"
          data-nav-theme="light"
          className="border-b border-[#B08A4A]/25 bg-[#FBF7EF] px-6 py-20 text-[#1C1410]"
        >
          <div className="mx-auto max-w-4xl rounded-[32px] border border-[#B08A4A]/35 bg-[#F4EBDA]/50 px-8 py-14 text-center">
            <p className="atelier-eyebrow text-[#8A672C]">
              TryVibe · Fashion Store
            </p>
            <h2 className="font-editorial mt-3 text-4xl font-light text-[#1C1410] sm:text-5xl">
              Bộ sưu tập mới đang được chuẩn bị
            </h2>
            <p className="mx-auto mt-4 max-w-xl text-sm leading-relaxed text-[#5C4B41]">
              Cửa hàng hiện chưa xuất bản thiết kế công khai nào. Khi bộ sưu tập mới ra mắt, toàn bộ sản phẩm kèm tồn kho XS–XL thực tế và trải nghiệm Phòng Thử Đồ AI sẽ xuất hiện tại đây.
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/bo-suu-tap"
                className="rounded-full bg-[#1C1410] px-7 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#EBCF8F] transition-opacity hover:opacity-90"
              >
                Xem trang Bộ sưu tập
              </Link>
              <Link
                href="/thu-do-ai"
                className="rounded-full border border-[#8A672C]/55 bg-[#FBF7EF] px-7 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#8A672C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
              >
                Phòng thử đồ AI
              </Link>
            </div>
          </div>
        </section>
      ) : null}

      {studioProducts.length > 0 || activeFlashSales.length > 0 ? (
        <CategoryQuickShopStrip
          categoryCounts={categoryCounts}
          activeFlashSaleCount={activeFlashSales.length}
        />
      ) : null}
      <div data-personalized-reco-host="home" className="w-full">
        <PersonalizedRecommendationsShelf
          surface="home"
          limit={4}
          catalogProducts={studioProducts}
        />
      </div>
      {rackItems.length > 0 ? <ClothingRack3D items={rackItems} /> : null}
      {occasions.length > 0 ? <OccasionShowcase occasions={occasions} /> : null}
      {studioProducts.length > 0 ? (
        <HomeOutfitStudioBridge
          products={withFlashSalePrices(studioProducts, activeFlashSales)}
          packagingOptions={bootstrap.packagingOptions}
          showSizeAdvisor
        />
      ) : null}
      {seasons.length > 0 ? <SeasonLookbookTrack seasons={seasons} /> : null}
      {bootstrap.atelierSteps.length > 0 ||
      studioProducts.length > 0 ||
      activeFlashSales.length > 0 ? (
        <AtelierCraftJourney
          steps={bootstrap.atelierSteps}
          products={studioProducts}
          flashSales={activeFlashSales}
        />
      ) : null}
      <FinaleShowcase finale={bootstrap.finale} />
    </>
  );
}
