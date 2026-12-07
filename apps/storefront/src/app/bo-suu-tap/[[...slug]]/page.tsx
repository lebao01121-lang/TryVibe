import type { Metadata } from 'next';
import { Suspense } from 'react';
import type { OccasionLookbookDto, SeasonalCollectionDto } from '@atelier/contracts';
import { CollectionCatalogClient } from '@/components/CollectionCatalogClient';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchActiveFlashSales,
  fetchOccasionLookbooks,
  fetchSeasonalCollections,
  fetchStorefrontBrands,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import type { CatalogFacetBucket } from '@/lib/catalog-data';
import {
  buildBreadcrumbListJsonLd,
  buildItemListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';

export const dynamic = 'force-dynamic';

interface CollectionsCatchAllProps {
  params: Promise<{ slug?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function readSingleParam(
  value: string | string[] | undefined,
): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value) && value[0]) {
    const trimmed = value[0].trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function classifyDynamicSlug(
  slug: string | undefined,
  categories: CatalogFacetBucket[],
  occasions: OccasionLookbookDto[],
  seasons: SeasonalCollectionDto[],
): {
  categorySlug?: string;
  occasionSlug?: string;
  seasonSlug?: string;
  heading: string;
  description: string;
} {
  if (!slug) {
    return {
      heading: 'Bộ sưu tập TryVibe',
      description:
        'Khám phá toàn bộ thiết kế lụa tơ tằm Bảo Lộc, linen hữu cơ, đầm dự tiệc và blazer sẵn size XS–XL hỗ trợ thử đồ AI.',
    };
  }

  const cat = categories.find((c) => c.slug === slug);
  if (cat) {
    return {
      categorySlug: cat.slug,
      heading: cat.label,
      description: `Bộ sưu tập ${cat.label} tuyển chọn sẵn size XS–XL tại TryVibe với tồn kho thực tế theo size.`,
    };
  }

  const occ = occasions.find((o) => o.slug === slug || o.key === slug);
  if (occ) {
    return {
      occasionSlug: occ.slug,
      heading: `Dịp mặc: ${occ.name}`,
      description: occ.seoDescription || occ.tagline,
    };
  }

  const season = seasons.find((s) => s.slug === slug);
  if (season) {
    return {
      seasonSlug: season.slug,
      heading: `Bộ sưu tập ${season.name}`,
      description: season.seoDescription || season.note,
    };
  }

  return {
    categorySlug: slug,
    heading: `Bộ sưu tập · ${slug}`,
    description:
      'Danh mục thiết kế thời trang tuyển chọn tại TryVibe Fashion Store.',
  };
}

export async function generateMetadata({
  params,
  searchParams,
}: CollectionsCatchAllProps): Promise<Metadata> {
  const { slug } = await params;
  const query = await searchParams;
  const firstSlug = slug?.[0];
  const queryCategory =
    readSingleParam(query.category) ?? readSingleParam(query.categorySlug);

  const [baseRes, occRes, seasonRes] = await Promise.allSettled([
    fetchStorefrontProducts({ page: 1, pageSize: 1 }),
    fetchOccasionLookbooks(),
    fetchSeasonalCollections(),
  ]);

  const categories =
    baseRes.status === 'fulfilled'
      ? baseRes.value.facetDistribution.categories
      : [];
  const occasions = occRes.status === 'fulfilled' ? occRes.value : [];
  const seasons = seasonRes.status === 'fulfilled' ? seasonRes.value : [];

  const info = classifyDynamicSlug(
    firstSlug ?? queryCategory,
    categories,
    occasions,
    seasons,
  );
  const siteUrl = getSiteBaseUrl();
  const canonicalPath = firstSlug
    ? `/bo-suu-tap/${encodeURIComponent(firstSlug)}`
    : '/bo-suu-tap';

  return {
    title: `${info.heading} | TryVibe Fashion Store`,
    description: info.description,
    alternates: {
      canonical: `${siteUrl}${canonicalPath}`,
    },
    openGraph: {
      title: `${info.heading} | TryVibe Fashion Store`,
      description: info.description,
      url: `${siteUrl}${canonicalPath}`,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
    },
  };
}

export default async function CollectionsCatchAllPage({
  params,
  searchParams,
}: CollectionsCatchAllProps) {
  const { slug } = await params;
  const query = await searchParams;
  const firstSlug = slug?.[0];

  const [baseFacetsRes, occRes, seasonRes, flashSalesRes, brandsRes] =
    await Promise.allSettled([
      fetchStorefrontProducts({ page: 1, pageSize: 12 }),
      fetchOccasionLookbooks(),
      fetchSeasonalCollections(),
      fetchActiveFlashSales(),
      fetchStorefrontBrands(),
    ]);

  const baseFacets =
    baseFacetsRes.status === 'fulfilled'
      ? baseFacetsRes.value.facetDistribution
      : {
          categories: [],
          colorFamilies: [],
          occasions: [],
          seasons: [],
          priceRange: null,
        };
  const liveOccasions = occRes.status === 'fulfilled' ? occRes.value : [];
  const liveSeasons = seasonRes.status === 'fulfilled' ? seasonRes.value : [];
  const activeFlashSales =
    flashSalesRes.status === 'fulfilled' ? flashSalesRes.value : [];
  const storefrontBrands =
    brandsRes.status === 'fulfilled' ? brandsRes.value : [];

  const resolved = classifyDynamicSlug(
    firstSlug,
    baseFacets.categories,
    liveOccasions,
    liveSeasons,
  );

  const queryCategory =
    readSingleParam(query.category) ?? readSingleParam(query.categorySlug);
  const effectiveCategorySlug = queryCategory ?? resolved.categorySlug;
  const brandSlug =
    readSingleParam(query['thuong-hieu']) ?? readSingleParam(query.brandSlug);
  const productLineSlug =
    readSingleParam(query.dong) ?? readSingleParam(query.productLineSlug);
  const occasion = readSingleParam(query.occasion) ?? resolved.occasionSlug;
  const season = readSingleParam(query.season) ?? resolved.seasonSlug;
  const mySize = readSingleParam(query.mySize)?.toUpperCase();
  const size = readSingleParam(query.size)?.toUpperCase();
  const effectiveSize = mySize || size;
  const colorFamily = readSingleParam(query.colorFamily);
  const color = readSingleParam(query.color);
  const pageRaw = Number(readSingleParam(query.page) ?? '1');
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
  const pageSizeRaw = Number(readSingleParam(query.pageSize) ?? '12');
  const pageSize =
    pageSizeRaw === 24 || pageSizeRaw === 48 ? pageSizeRaw : 12;

  const catalogRes = await fetchStorefrontProducts({
    categorySlug: effectiveCategorySlug,
    brandSlug,
    productLineSlug,
    q: readSingleParam(query.q),
    size: effectiveSize,
    color,
    colorFamily,
    occasion,
    season,
    minPrice: readSingleParam(query.minPrice),
    maxPrice: readSingleParam(query.maxPrice),
    isTryonEnabled: readSingleParam(query.isTryonEnabled),
    sort: readSingleParam(query.sort),
    page,
    pageSize,
  });

  // Ensure strict in-stock matching when `?mySize=` is specified in SSR URL
  const products = mySize
    ? catalogRes.products.filter((product) =>
        product.variants.some((variant) =>
          variant.skus.some(
            (sku) => sku.sizeCode.toUpperCase() === mySize && sku.inStock,
          ),
        ),
      )
    : catalogRes.products;

  // Enrich occasion/season labels from live occasion/season lookbooks
  const occLabelMap = new Map(liveOccasions.map((o) => [o.slug, o.name]));
  const seasonLabelMap = new Map(liveSeasons.map((s) => [s.slug, s.name]));

  const mergedFacets = {
    categories:
      baseFacets.categories.length > 0
        ? baseFacets.categories
        : catalogRes.facetDistribution.categories,
    colorFamilies:
      catalogRes.facetDistribution.colorFamilies.length > 0
        ? catalogRes.facetDistribution.colorFamilies
        : baseFacets.colorFamilies,
    occasions: (catalogRes.facetDistribution.occasions.length > 0
      ? catalogRes.facetDistribution.occasions
      : baseFacets.occasions.length > 0
        ? baseFacets.occasions
        : liveOccasions.map((o) => ({
            slug: o.slug,
            label: o.name,
            count: o.productSlugs?.length ?? 0,
          }))
    ).map((bucket) => ({
      ...bucket,
      label: occLabelMap.get(bucket.slug) || bucket.label,
    })),
    seasons: (catalogRes.facetDistribution.seasons.length > 0
      ? catalogRes.facetDistribution.seasons
      : baseFacets.seasons.length > 0
        ? baseFacets.seasons
        : liveSeasons.map((s) => ({
            slug: s.slug,
            label: s.name,
            count: s.productCount ?? s.productSlugs?.length ?? 0,
          }))
    ).map((bucket) => ({
      ...bucket,
      label: seasonLabelMap.get(bucket.slug) || bucket.label,
    })),
    priceRange:
      catalogRes.facetDistribution.priceRange ?? baseFacets.priceRange,
  };

  const resolvedHeading =
    (queryCategory
      ? mergedFacets.categories.find((c) => c.slug === queryCategory)?.label
      : undefined) ?? resolved.heading;

  const siteUrl = getSiteBaseUrl();
  const breadcrumbItems = [
    { name: 'Trang chủ', path: '/' },
    { name: 'Bộ sưu tập', path: '/bo-suu-tap' },
    ...(firstSlug
      ? [
          {
            name: resolvedHeading,
            path: `/bo-suu-tap/${encodeURIComponent(firstSlug)}`,
          },
        ]
      : []),
  ];
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, breadcrumbItems);
  const itemListLd = buildItemListJsonLd(
    siteUrl,
    resolvedHeading,
    products.map((p) => ({
      name: p.name,
      url: `/san-pham/${encodeURIComponent(p.slug)}`,
      priceVnd: p.minPriceVnd,
    })),
  );

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeSafeJsonLd([breadcrumbLd, itemListLd]),
        }}
      />
      <Suspense
        fallback={
          <div className="mx-auto max-w-7xl px-6 py-16 text-sm text-[#7A6A5B]">
            Đang tải bộ sưu tập...
          </div>
        }
      >
        <CollectionCatalogClient
          initialCategorySlug={resolved.categorySlug}
          initialOccasionSlug={resolved.occasionSlug}
          initialSeasonSlug={resolved.seasonSlug}
          initialBrandSlug={brandSlug}
          initialProductLineSlug={productLineSlug}
          initialBrands={storefrontBrands}
          headingTitle={resolvedHeading}
          initialProducts={products}
          initialTotal={catalogRes.total}
          initialPage={catalogRes.page}
          initialPageSize={catalogRes.pageSize}
          initialTotalPages={catalogRes.totalPages}
          initialFacets={mergedFacets}
          initialFlashSales={activeFlashSales}
          initialSource={catalogRes.source}
          initialConnectionError={catalogRes.connectionError ?? null}
        />
      </Suspense>
    </InnerPageFrame>
  );
}
