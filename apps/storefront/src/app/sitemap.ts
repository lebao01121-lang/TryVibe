import type { MetadataRoute } from 'next';
import {
  BrandProductLineStatus,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  fetchActiveCampaigns,
  fetchOccasionLookbooks,
  fetchSeasonalCollections,
  fetchStorefrontBrands,
  fetchStorefrontEditorialArticles,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';

export const dynamic = 'force-dynamic';

const SITEMAP_PAGE_SIZE = 100;
const SITEMAP_MAX_PAGES = 50;

function parseSafeDate(value: string | null | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

async function fetchAllLiveProductsAndCategories(): Promise<{
  products: ProductSpuDto[];
  categorySlugs: string[];
}> {
  const allProducts: ProductSpuDto[] = [];
  const categorySlugSet = new Set<string>();

  try {
    const firstPage = await fetchStorefrontProducts({
      page: 1,
      pageSize: SITEMAP_PAGE_SIZE,
    });
    allProducts.push(...firstPage.products);

    for (const cat of firstPage.facetDistribution?.categories ?? []) {
      if (cat.slug) categorySlugSet.add(cat.slug);
    }

    const totalPages = Math.min(
      SITEMAP_MAX_PAGES,
      Math.max(1, firstPage.totalPages || 1),
    );

    if (totalPages > 1) {
      const remainingPages = Array.from(
        { length: totalPages - 1 },
        (_, idx) => idx + 2,
      );
      const batchResults = await Promise.allSettled(
        remainingPages.map((page) =>
          fetchStorefrontProducts({ page, pageSize: SITEMAP_PAGE_SIZE }),
        ),
      );
      for (const settled of batchResults) {
        if (settled.status === 'fulfilled') {
          allProducts.push(...settled.value.products);
        }
      }
    }

    for (const product of allProducts) {
      if (product.categorySlug) {
        categorySlugSet.add(product.categorySlug);
      }
    }
  } catch {
    // Graceful offline fallback during build/isolated render
  }

  return {
    products: allProducts,
    categorySlugs: Array.from(categorySlugSet),
  };
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getSiteBaseUrl();
  const now = new Date();

  const [
    catalogSettled,
    occasionsSettled,
    seasonsSettled,
    campaignsSettled,
    editorialSettled,
    brandsSettled,
  ] = await Promise.allSettled([
    fetchAllLiveProductsAndCategories(),
    fetchOccasionLookbooks(),
    fetchSeasonalCollections(),
    fetchActiveCampaigns(),
    fetchStorefrontEditorialArticles({ page: 1, pageSize: 100 }),
    fetchStorefrontBrands(),
  ]);

  const products =
    catalogSettled.status === 'fulfilled' ? catalogSettled.value.products : [];
  const categorySlugs =
    catalogSettled.status === 'fulfilled'
      ? catalogSettled.value.categorySlugs
      : [];
  const occasions =
    occasionsSettled.status === 'fulfilled' ? occasionsSettled.value : [];
  const seasons =
    seasonsSettled.status === 'fulfilled' ? seasonsSettled.value : [];
  const campaigns =
    campaignsSettled.status === 'fulfilled' ? campaignsSettled.value : [];
  const editorialArticles =
    editorialSettled.status === 'fulfilled'
      ? editorialSettled.value.items.filter(
          (article) => article.status === 'PUBLISHED' && Boolean(article.slug),
        )
      : [];
  const brands =
    brandsSettled.status === 'fulfilled' ? brandsSettled.value : [];

  const staticRoutes: MetadataRoute.Sitemap = [
    {
      url: `${baseUrl}/`,
      lastModified: now,
      changeFrequency: 'daily',
      priority: 1,
    },
    {
      url: `${baseUrl}/bo-suu-tap`,
      lastModified: now,
      changeFrequency: 'daily',
      priority: 0.9,
    },
    {
      url: `${baseUrl}/khuyen-mai`,
      lastModified: now,
      changeFrequency: 'daily',
      priority: 0.9,
    },
    {
      url: `${baseUrl}/cam-hung`,
      lastModified: now,
      changeFrequency: 'daily',
      priority: 0.88,
    },
    {
      url: `${baseUrl}/phoi-do`,
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 0.8,
    },
    {
      url: `${baseUrl}/thu-do-ai`,
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 0.85,
    },
    {
      url: `${baseUrl}/tra-cuu-don-hang`,
      lastModified: now,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
  ];

  const categoryRoutes: MetadataRoute.Sitemap = categorySlugs.map((slug) => ({
    url: `${baseUrl}/bo-suu-tap/${encodeURIComponent(slug)}`,
    lastModified: now,
    changeFrequency: 'weekly',
    priority: 0.82,
  }));

  const occasionRoutes: MetadataRoute.Sitemap = occasions
    .filter((occ) => Boolean(occ.slug))
    .map((occ) => ({
      url: `${baseUrl}/bo-suu-tap/${encodeURIComponent(occ.slug)}`,
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 0.8,
    }));

  const seasonRoutes: MetadataRoute.Sitemap = seasons
    .filter((season) => Boolean(season.slug))
    .map((season) => ({
      url: `${baseUrl}/bo-suu-tap/${encodeURIComponent(season.slug)}`,
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 0.8,
    }));

  const campaignRoutes: MetadataRoute.Sitemap = campaigns
    .filter((campaign) => Boolean(campaign.slug))
    .map((campaign) => ({
      url: `${baseUrl}/khuyen-mai/${encodeURIComponent(campaign.slug)}`,
      lastModified: parseSafeDate(campaign.startsAt ?? campaign.endsAt, now),
      changeFrequency: 'daily',
      priority: 0.88,
    }));

  const editorialRoutes: MetadataRoute.Sitemap = editorialArticles.map(
    (article) => ({
      url: `${baseUrl}/cam-hung/${encodeURIComponent(article.slug)}`,
      lastModified: parseSafeDate(
        article.updatedAt ?? article.publishedAt ?? article.createdAt,
        now,
      ),
      changeFrequency: 'weekly',
      priority: 0.84,
    }),
  );

  const brandRoutes: MetadataRoute.Sitemap = brands
    .filter((overview) => Boolean(overview.brand?.slug))
    .map((overview) => ({
      url: `${baseUrl}/thuong-hieu/${encodeURIComponent(overview.brand.slug)}`,
      lastModified: parseSafeDate(overview.brand.updatedAt, now),
      changeFrequency: 'weekly',
      priority: 0.86,
    }));

  const brandLineRoutes: MetadataRoute.Sitemap = brands.flatMap((overview) => {
    if (!overview.brand?.slug) return [];
    return (overview.lines ?? [])
      .filter(
        (line) =>
          Boolean(line.slug) && line.status === BrandProductLineStatus.ACTIVE,
      )
      .map((line) => ({
        url: `${baseUrl}/thuong-hieu/${encodeURIComponent(overview.brand.slug)}/${encodeURIComponent(line.slug)}`,
        lastModified: parseSafeDate(line.updatedAt, now),
        changeFrequency: 'daily' as const,
        priority: 0.88,
      }));
  });

  const productRoutes: MetadataRoute.Sitemap = products
    .filter((product) => Boolean(product.slug))
    .map((product) => ({
      url: `${baseUrl}/san-pham/${encodeURIComponent(product.slug)}`,
      lastModified: parseSafeDate(product.updatedAt, now),
      changeFrequency: 'daily',
      priority: 0.9,
    }));

  const seen = new Set<string>();
  return [
    ...staticRoutes,
    ...brandRoutes,
    ...brandLineRoutes,
    ...campaignRoutes,
    ...editorialRoutes,
    ...categoryRoutes,
    ...occasionRoutes,
    ...seasonRoutes,
    ...productRoutes,
  ].filter((entry) => {
    if (seen.has(entry.url)) return false;
    seen.add(entry.url);
    return true;
  });
}
