import type { Metadata } from 'next';
import { Suspense } from 'react';
import {
  YAME_CATEGORY_HIERARCHY,
  YAME_DESIGN_LINES,
  resolveCanonicalYaMeLineSlug,
  type OccasionLookbookDto,
  type SeasonalCollectionDto,
} from '@atelier/contracts';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchActiveFlashSales,
  fetchOccasionLookbooks,
  fetchSeasonalCollections,
  fetchStorefrontBrands,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import {
  buildFlashSaleLookup,
  deriveFacetsFromProducts,
  filterStorefrontCatalogProducts,
  type CatalogFacetBucket,
} from '@/lib/catalog-data';
import {
  buildBreadcrumbListJsonLd,
  buildItemListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';
import { YaMeCollectionClient } from './YaMeCollectionClient';

export const revalidate = 60;
export const dynamicParams = true;

// shortcut: 120-item SSR snapshot loads all 93 persisted SPUs in one BFF call, switch to cursor/paged BFF query if catalog exceeds 200 SPUs
const MASTER_CATALOG_PAGE_SIZE = 120;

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

function findHierarchyCategoryLabel(rawSlug: string | undefined): {
  parentSlug?: string;
  subCategorySlug?: string;
  label?: string;
} {
  const clean = (rawSlug ?? '').trim().toLowerCase();
  if (!clean) return {};
  for (const parent of YAME_CATEGORY_HIERARCHY) {
    if (parent.slug === clean) {
      return { parentSlug: parent.slug, label: parent.name };
    }
    for (const child of parent.children) {
      if (child.slug === clean) {
        return {
          parentSlug: parent.slug,
          subCategorySlug: child.slug,
          label: child.name,
        };
      }
    }
  }
  return {};
}

function classifyDynamicSlug(
  slug: string | undefined,
  categories: CatalogFacetBucket[],
  occasions: OccasionLookbookDto[],
  seasons: SeasonalCollectionDto[],
  saleFlag = false,
): {
  categorySlug?: string;
  subCategorySlug?: string;
  productLineSlug?: string;
  occasionSlug?: string;
  seasonSlug?: string;
  heading: string;
  description: string;
  seoTitle?: string | null;
  ogImageUrl?: string | null;
} {
  if (!slug) {
    if (saleFlag) {
      return {
        heading: 'Khuyến Mãi & Sale Đồ Nam',
        description:
          'Tuyển tập thiết kế quần áo & phụ kiện Nam tối giản đang áp dụng mức giá ưu đãi trực tiếp và Flash Sale giới hạn tại TryVibe.',
      };
    }
    return {
      heading: 'Tất Cả Thiết Kế Nam',
      description:
        'Khám phá trọn bộ thời trang & phụ kiện Nam TryVibe: áo thun, sơ mi, áo khoác phom F1–F5 (S–XXL), quần Jeans & quần Tây (29–36), giày dép (39–45), nước hoa EDP No.01–No.10, Thẻ VIP 5–15% và Freeship toàn quốc từ 50.000₫.',
    };
  }

  const cleanSlug = slug.trim().toLowerCase();
  const hierarchyMatch = findHierarchyCategoryLabel(cleanSlug);
  if (hierarchyMatch.label) {
    return {
      categorySlug: hierarchyMatch.parentSlug,
      subCategorySlug: hierarchyMatch.subCategorySlug,
      heading: hierarchyMatch.label,
      description: `Bộ sưu tập ${hierarchyMatch.label} dành cho Nam giới tại TryVibe — hệ phom F1–F5 chuẩn Việt, kiểm kho cửa hàng gần nhất, Thẻ VIP 5–15% và Freeship từ 50.000₫.`,
    };
  }

  const canonicalLine = resolveCanonicalYaMeLineSlug(cleanSlug);
  const matchedLine = YAME_DESIGN_LINES.find((l) => l.slug === canonicalLine);
  if (matchedLine) {
    return {
      productLineSlug: matchedLine.slug,
      heading: matchedLine.nameVi,
      description: `Tuyển tập thiết kế thuộc dòng ${matchedLine.nameVi} tại TryVibe — phom F1–F5 chuẩn Nam giới Việt, Thẻ VIP 5–15% và Freeship từ 50.000₫.`,
    };
  }

  const cat = categories.find((c) => c.slug === cleanSlug);
  if (cat) {
    return {
      categorySlug: cat.slug,
      heading: cat.label,
      description: `Bộ sưu tập ${cat.label} dành cho Nam giới tại TryVibe — hệ phom F1–F5 chuẩn Việt, kiểm kho cửa hàng gần nhất, Thẻ VIP 5–15% và Freeship từ 50.000₫.`,
    };
  }

  const occ = occasions.find((o) => o.slug === cleanSlug || o.key === cleanSlug);
  if (occ) {
    return {
      occasionSlug: occ.slug,
      heading: occ.name,
      description: occ.seoDescription || occ.tagline,
      seoTitle: occ.seoTitle,
      ogImageUrl: occ.ogImageUrl,
    };
  }

  const season = seasons.find((s) => s.slug === cleanSlug);
  if (season) {
    return {
      seasonSlug: season.slug,
      heading: `Bộ sưu tập ${season.name}`,
      description: season.seoDescription || season.note,
      seoTitle: season.seoTitle,
      ogImageUrl: season.ogImageUrl,
    };
  }

  return {
    categorySlug: cleanSlug,
    heading: `Bộ sưu tập · ${slug}`,
    description:
      'Danh mục thiết kế thời trang & phụ kiện Nam tối giản tuyển chọn tại TryVibe Fashion Store.',
  };
}

function resolveCollectionHeading(opts: {
  baseHeading: string;
  saleFlag: boolean;
  categorySlug?: string;
  subCategorySlug?: string;
  productLineSlug?: string;
  priceBucket?: string;
  categories: CatalogFacetBucket[];
}): string {
  const {
    baseHeading,
    saleFlag,
    categorySlug,
    subCategorySlug,
    productLineSlug,
    priceBucket,
    categories,
  } = opts;
  if (
    saleFlag &&
    !categorySlug &&
    !subCategorySlug &&
    !productLineSlug
  ) {
    return 'Khuyến Mãi & Sale Đồ Nam';
  }
  if (subCategorySlug) {
    const subInfo = findHierarchyCategoryLabel(subCategorySlug);
    if (subInfo.label) return subInfo.label;
  }
  if (productLineSlug) {
    const canonical = resolveCanonicalYaMeLineSlug(productLineSlug);
    const lineObj = YAME_DESIGN_LINES.find((l) => l.slug === canonical);
    if (lineObj) return lineObj.nameVi;
  }
  if (categorySlug) {
    const catInfo = findHierarchyCategoryLabel(categorySlug);
    if (catInfo.label) return catInfo.label;
    const bucket = categories.find((c) => c.slug === categorySlug);
    if (bucket) return bucket.label;
  }
  if (priceBucket === 'lt50k') {
    return 'Phụ Kiện Ghép Đơn Dưới 50.000₫';
  }
  return baseHeading;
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
  const querySubCategory =
    readSingleParam(query.kieu) ??
    readSingleParam(query.style) ??
    readSingleParam(query.subCategory) ??
    readSingleParam(query.subCategorySlug) ??
    readSingleParam(query.subType);
  const queryProductLine = resolveCanonicalYaMeLineSlug(
    readSingleParam(query.dong) ??
      readSingleParam(query.line) ??
      readSingleParam(query.productLineSlug),
  );
  const priceBucket = readSingleParam(query.priceBucket)?.toLowerCase();
  const saleFlag = readSingleParam(query.sale) === '1';

  const [occRes, seasonRes] = await Promise.allSettled([
    fetchOccasionLookbooks(),
    fetchSeasonalCollections(),
  ]);
  const occasions = occRes.status === 'fulfilled' ? occRes.value : [];
  const seasons = seasonRes.status === 'fulfilled' ? seasonRes.value : [];

  const info = classifyDynamicSlug(
    firstSlug ?? querySubCategory ?? queryProductLine ?? queryCategory,
    [],
    occasions,
    seasons,
    saleFlag,
  );
  const heading = resolveCollectionHeading({
    baseHeading: info.heading,
    saleFlag,
    categorySlug: queryCategory ?? info.categorySlug,
    subCategorySlug: querySubCategory ?? info.subCategorySlug,
    productLineSlug: queryProductLine || info.productLineSlug,
    priceBucket,
    categories: [],
  });

  const siteUrl = getSiteBaseUrl();
  const canonicalPath = firstSlug
    ? `/bo-suu-tap/${encodeURIComponent(firstSlug)}`
    : '/bo-suu-tap';
  const resolvedTitle =
    info.seoTitle?.trim() || `${heading} | TryVibe Fashion Store`;
  const customOg = info.ogImageUrl?.trim();
  const resolvedOgImageUrl = customOg
    ? customOg.startsWith('http')
      ? customOg
      : `${siteUrl}${customOg.startsWith('/') ? '' : '/'}${customOg}`
    : `${siteUrl}/opengraph-image`;

  return {
    title: resolvedTitle,
    description: info.description,
    alternates: {
      canonical: `${siteUrl}${canonicalPath}`,
    },
    openGraph: {
      title: resolvedTitle,
      description: info.description,
      url: `${siteUrl}${canonicalPath}`,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
      images: [
        {
          url: resolvedOgImageUrl,
          width: 1200,
          height: 630,
          alt: `${heading} — TryVibe Fashion Store`,
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: resolvedTitle,
      description: info.description,
      images: [resolvedOgImageUrl],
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
  const saleFlag = readSingleParam(query.sale) === '1';

  const [masterCatalogRes, occRes, seasonRes, flashSalesRes, brandsRes] =
    await Promise.allSettled([
      fetchStorefrontProducts({ page: 1, pageSize: MASTER_CATALOG_PAGE_SIZE }),
      fetchOccasionLookbooks(),
      fetchSeasonalCollections(),
      fetchActiveFlashSales(),
      fetchStorefrontBrands(),
    ]);

  const masterCatalog =
    masterCatalogRes.status === 'fulfilled'
      ? masterCatalogRes.value
      : {
          products: [],
          total: 0,
          page: 1,
          pageSize: MASTER_CATALOG_PAGE_SIZE,
          totalPages: 1,
          facetDistribution: {
            categories: [],
            colorFamilies: [],
            occasions: [],
            seasons: [],
            priceRange: null,
          },
          source: 'bff-unavailable' as const,
          connectionError:
            'Không thể kết nối tới máy chủ danh mục sản phẩm (BFF).',
        };

  const allCatalogProducts = masterCatalog.products;
  const derivedFacets = deriveFacetsFromProducts(allCatalogProducts);
  const liveOccasions = occRes.status === 'fulfilled' ? occRes.value : [];
  const liveSeasons = seasonRes.status === 'fulfilled' ? seasonRes.value : [];
  const activeFlashSales =
    flashSalesRes.status === 'fulfilled' ? flashSalesRes.value : [];
  const storefrontBrands =
    brandsRes.status === 'fulfilled' ? brandsRes.value : [];

  const resolved = classifyDynamicSlug(
    firstSlug,
    derivedFacets.categories,
    liveOccasions,
    liveSeasons,
    saleFlag,
  );

  const station = readSingleParam(query.station)?.toLowerCase();
  const queryCategory =
    readSingleParam(query.category) ?? readSingleParam(query.categorySlug);
  const effectiveCategorySlug =
    station === 'thiet-yeu'
      ? undefined
      : (queryCategory ?? resolved.categorySlug)?.toLowerCase();
  const querySubCategory =
    readSingleParam(query.kieu) ??
    readSingleParam(query.style) ??
    readSingleParam(query.subCategory) ??
    readSingleParam(query.subCategorySlug) ??
    readSingleParam(query.subType);
  const effectiveSubCategorySlug = (
    querySubCategory ?? resolved.subCategorySlug
  )?.toLowerCase();
  const brandSlug =
    readSingleParam(query['thuong-hieu']) ?? readSingleParam(query.brandSlug);
  const rawProductLine =
    readSingleParam(query.dong) ??
    readSingleParam(query.line) ??
    readSingleParam(query.productLineSlug) ??
    resolved.productLineSlug;
  const productLineSlug = resolveCanonicalYaMeLineSlug(rawProductLine) || undefined;
  const fitCode =
    readSingleParam(query.fit) ??
    readSingleParam(query.fitCode) ??
    readSingleParam(query.fitType);
  const priceBucket = readSingleParam(query.priceBucket)?.toLowerCase();
  const occasion = (
    readSingleParam(query.occasion) ?? resolved.occasionSlug
  )?.toLowerCase();
  const season = (
    readSingleParam(query.season) ?? resolved.seasonSlug
  )?.toLowerCase();
  const mySize = readSingleParam(query.mySize)?.toUpperCase();
  const size = readSingleParam(query.size)?.toUpperCase();
  const colorFamily = readSingleParam(query.colorFamily)?.toLowerCase();
  const color = readSingleParam(query.color);
  const pageRaw = Number(readSingleParam(query.page) ?? '1');
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
  const pageSizeRaw = Number(readSingleParam(query.pageSize) ?? '12');
  const pageSize =
    pageSizeRaw === 24 || pageSizeRaw === 48 ? pageSizeRaw : 12;

  const matchedOcc = occasion
    ? liveOccasions.find(
        (o) =>
          o.slug.toLowerCase() === occasion || o.key?.toLowerCase() === occasion,
      )
    : undefined;
  const matchedSeason = season
    ? liveSeasons.find((s) => s.slug.toLowerCase() === season)
    : undefined;

  const flashLookup = buildFlashSaleLookup(activeFlashSales);
  const filteredProducts = filterStorefrontCatalogProducts(
    allCatalogProducts,
    {
      category: effectiveCategorySlug,
      subCategory: effectiveSubCategorySlug,
      productLine: productLineSlug,
      brandSlug,
      fitCode,
      priceBucket,
      minPrice: readSingleParam(query.minPrice),
      maxPrice: readSingleParam(query.maxPrice),
      size,
      mySize,
      colorFamily,
      color,
      occasion,
      occasionProductSlugs: matchedOcc?.productSlugs,
      season,
      seasonProductSlugs: matchedSeason?.productSlugs,
      saleOnly: saleFlag,
      isTryonEnabled: readSingleParam(query.isTryonEnabled) === 'true',
      q: readSingleParam(query.q),
      sort: readSingleParam(query.sort),
    },
    flashLookup,
  );

  const totalFiltered = filteredProducts.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const clampedPage = Math.min(page, totalPages);
  const initialPageProducts = filteredProducts.slice(
    (clampedPage - 1) * pageSize,
    clampedPage * pageSize,
  );

  const occLabelMap = new Map(liveOccasions.map((o) => [o.slug, o.name]));
  const seasonLabelMap = new Map(liveSeasons.map((s) => [s.slug, s.name]));

  const mergedFacets = {
    categories:
      derivedFacets.categories.length > 0
        ? derivedFacets.categories
        : masterCatalog.facetDistribution.categories,
    colorFamilies:
      derivedFacets.colorFamilies.length > 0
        ? derivedFacets.colorFamilies
        : masterCatalog.facetDistribution.colorFamilies,
    fitCodes: derivedFacets.fitCodes,
    occasions: (derivedFacets.occasions.length > 0
      ? derivedFacets.occasions
      : liveOccasions.map((o) => ({
          slug: o.slug,
          label: o.name,
          count: o.productSlugs?.length ?? 0,
        }))
    ).map((bucket) => ({
      ...bucket,
      label: occLabelMap.get(bucket.slug) || bucket.label,
    })),
    seasons: (derivedFacets.seasons.length > 0
      ? derivedFacets.seasons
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
      derivedFacets.priceRange ?? masterCatalog.facetDistribution.priceRange,
  };

  const resolvedHeading = resolveCollectionHeading({
    baseHeading: resolved.heading,
    saleFlag,
    categorySlug: effectiveCategorySlug,
    subCategorySlug: effectiveSubCategorySlug,
    productLineSlug,
    priceBucket,
    categories: mergedFacets.categories,
  });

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
    initialPageProducts.map((p) => ({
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
          <div className="min-h-[60vh] bg-[#FCFCFC] text-[#202020]">
            <div className="mx-auto max-w-[1200px] px-5 py-12 text-sm text-[#666666] lg:px-[50px]">
              Đang tải bộ sưu tập...
            </div>
          </div>
        }
      >
        <YaMeCollectionClient
          initialCategorySlug={resolved.categorySlug}
          initialSubCategorySlug={resolved.subCategorySlug}
          initialOccasionSlug={resolved.occasionSlug}
          initialSeasonSlug={resolved.seasonSlug}
          initialBrandSlug={brandSlug}
          initialProductLineSlug={resolved.productLineSlug ?? productLineSlug}
          initialBrands={storefrontBrands}
          initialOccasions={liveOccasions}
          initialSeasons={liveSeasons}
          headingTitle={resolvedHeading}
          editorialDescription={resolved.description}
          initialAllProducts={allCatalogProducts}
          initialProducts={initialPageProducts}
          initialTotal={totalFiltered}
          initialPage={clampedPage}
          initialPageSize={pageSize}
          initialTotalPages={totalPages}
          initialFacets={mergedFacets}
          initialFlashSales={activeFlashSales}
          initialSource={masterCatalog.source}
          initialConnectionError={masterCatalog.connectionError ?? null}
        />
      </Suspense>
    </InnerPageFrame>
  );
}
