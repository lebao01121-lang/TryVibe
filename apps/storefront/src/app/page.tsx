import type { Metadata } from 'next';
import Link from 'next/link';
import { PersonalizedRecommendationsShelf } from '@/components/PersonalizedRecommendationsShelf';
import { CategoryQuickShopStrip } from '@/features/home/CategoryQuickShopStrip';
import { DualZoneSlidingShowcase } from '@/features/home/DualZoneSlidingShowcase';
import { HomeRetailShowcaseShelves } from '@/features/home/HomeRetailShowcaseShelves';
import { YaMeEditorialManifesto } from '@/features/home/YaMeEditorialManifesto';
import {
  createUnavailableBootstrap,
  fetchActiveFlashSales,
  fetchStorefrontBootstrap,
  fetchStorefrontHomeStage,
  fetchStorefrontProducts,
  getSiteBaseUrl,
  toSlimHomeProduct,
} from '@/lib/bootstrap';
import {
  buildOrganizationJsonLd,
  buildWebSiteJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';

export const revalidate = 60;

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  return {
    title:
      'TryVibe · Thời Trang, Giày Dép, Nước Hoa EDP & Phụ Kiện Nam — Phom F1–F5 & VIP 5–15%',
    description:
      'Thời trang & phụ kiện Nam TryVibe: Áo thun, sơ mi, áo khoác phom F1–F5 (S–XXL), Quần Jeans 29–36, Giày Dép 39–45, Nước hoa EDP No.01–No.10, Mở bán mới -20%, Thẻ VIP 5–15% và Freeship toàn quốc từ 50.000₫.',
    alternates: { canonical: `${siteUrl}/` },
    openGraph: {
      title:
        'TryVibe · Thời Trang, Giày Dép, Nước Hoa EDP & Phụ Kiện Nam — Phom F1–F5',
      description:
        'Khám phá thiết kế Nam vừa mở bán -20%, xưởng phối đồ Nam Studio, Thẻ VIP 5–15% và 100% Freeship từ 50.000₫.',
      siteName: 'TryVibe Fashion Store',
      type: 'website',
      url: `${siteUrl}/`,
      locale: 'vi_VN',
    },
  };
}

export default async function HomePage() {
  const [bootstrapRes, homeStageRes, catalogRes, flashSalesRes] =
    await Promise.allSettled([
      fetchStorefrontBootstrap({ compact: true }),
      fetchStorefrontHomeStage(),
      fetchStorefrontProducts({ page: 1, pageSize: 120 }),
      fetchActiveFlashSales(),
    ]);

  const bootstrap =
    bootstrapRes.status === 'fulfilled'
      ? bootstrapRes.value
      : createUnavailableBootstrap();
  const initialHomeStage =
    homeStageRes.status === 'fulfilled' ? homeStageRes.value : null;
  const catalogProducts =
    catalogRes.status === 'fulfilled' && Array.isArray(catalogRes.value.products)
      ? catalogRes.value.products
      : [];
  const fallbackFeatured = Array.isArray(bootstrap.featuredProducts)
    ? bootstrap.featuredProducts
    : [];
  const rawHomeProducts =
    catalogProducts.length > 0 ? catalogProducts : fallbackFeatured;
  const homeShowcaseProducts = rawHomeProducts
    .slice(0, 120)
    .filter((item) => Boolean(item && typeof item === 'object'))
    .map(toSlimHomeProduct);
  const studioProducts = homeShowcaseProducts.slice(0, 8);
  const activeFlashSales =
    flashSalesRes.status === 'fulfilled' && Array.isArray(flashSalesRes.value)
      ? flashSalesRes.value
      : [];

  const categoryCounts: Record<string, number> = {};
  const facetCategories =
    catalogRes.status === 'fulfilled' &&
    Array.isArray(catalogRes.value.facetDistribution?.categories)
      ? catalogRes.value.facetDistribution.categories
      : [];
  if (facetCategories.length > 0) {
    for (const bucket of facetCategories) {
      if (bucket?.slug) categoryCounts[bucket.slug] = bucket.count;
    }
  } else {
    for (const p of homeShowcaseProducts) {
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
    homeShowcaseProducts.length === 0 &&
    bootstrap.rackPreviewCount === 0 &&
    bootstrap.seasonsCount === 0;

  return (
    <div className="bg-[#FCFCFC] text-[#202020]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeSafeJsonLd(homeJsonLd) }}
      />

      {isBffUnavailable ? (
        <section
          data-testid="storefront-bff-unavailable-banner"
          data-nav-theme="light"
          role="alert"
          className="border-b border-[#EEEEEE] bg-[#FCFCFC] px-5 py-8 text-[#202020]"
        >
          <div className="mx-auto flex max-w-[1400px] flex-col items-start justify-between gap-5 rounded-none border border-[#EEEEEE] bg-[#FFFFFF] p-7 sm:flex-row sm:items-center">
            <div className="space-y-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666666]">
                Thông báo kết nối hệ thống
              </p>
              <h2 className="text-xl font-semibold tracking-tight text-[#202020] sm:text-2xl">
                Cửa hàng đang tạm gián đoạn kết nối dữ liệu
              </h2>
              <p className="max-w-2xl text-xs leading-relaxed text-[#666666]">
                {connectionErrorMessage}
              </p>
            </div>
            <Link
              href="/"
              className="inline-flex h-[44px] shrink-0 items-center justify-center rounded-none bg-[#1C2024] px-6 text-xs font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Tải lại trang
            </Link>
          </div>
        </section>
      ) : null}

      <DualZoneSlidingShowcase
        initialStage={initialHomeStage}
        fallbackHero={bootstrap.hero}
        products={homeShowcaseProducts}
        flashSales={activeFlashSales}
        surface="home"
      />

      {isCatalogCompletelyEmpty ? (
        <section
          data-testid="storefront-empty-catalog-state"
          data-nav-theme="light"
          className="border-b border-[#EEEEEE] bg-[#FCFCFC] px-5 py-14 text-[#202020]"
        >
          <div className="mx-auto max-w-4xl rounded-none border border-[#EEEEEE] bg-[#FFFFFF] px-8 py-12 text-center">
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#666666]">
              TryVibe · Thời Trang &amp; Phụ Kiện Nam
            </p>
            <h2 className="mt-3 font-[family-name:var(--yame-serif,Georgia,serif)] text-3xl font-normal text-[#000000] sm:text-4xl">
              Bộ sưu tập Nam mới đang được cập nhật
            </h2>
            <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-[#666666]">
              Khi kệ hàng mở bán, toàn bộ thiết kế Nam phom F1–F5 (S–XXL), Quần Jeans 29–36, Giày Dép 39–45, Nước hoa EDP No.01–No.10 và Xưởng Phối Đồ 3D sẽ hiển thị trực tiếp tại đây.
            </p>
            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/bo-suu-tap"
                className="inline-flex h-[47px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-xs font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Xem trang Bộ sưu tập
              </Link>
              <Link
                href="/vip"
                className="inline-flex h-[47px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-6 text-xs font-semibold uppercase tracking-[0.1em] text-[#202020] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                Thẻ VIP 5–15% &amp; Ví Ưu Đãi
              </Link>
            </div>
          </div>
        </section>
      ) : null}

      <HomeRetailShowcaseShelves
        products={homeShowcaseProducts}
        flashSales={activeFlashSales}
        lookbookSplitSlot={
          <CategoryQuickShopStrip
            products={homeShowcaseProducts}
            categoryCounts={categoryCounts}
            activeFlashSaleCount={activeFlashSales.length}
          />
        }
      />

      <div data-personalized-reco-host="home" className="w-full">
        <PersonalizedRecommendationsShelf
          surface="home"
          limit={4}
          catalogProducts={studioProducts}
        />
      </div>

      <YaMeEditorialManifesto />
    </div>
  );
}
