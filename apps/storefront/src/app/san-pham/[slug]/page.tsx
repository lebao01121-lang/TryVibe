import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { ProductDetailClient } from '@/components/ProductDetailClient';
import { fetchActiveFlashSales, fetchPdpCompositeBySlug, getSiteBaseUrl } from '@/lib/bootstrap';
import { FORMAT_VND, getPrimaryVariantImage } from '@/lib/catalog-data';
import { buildBreadcrumbListJsonLd, serializeSafeJsonLd } from '@/lib/seo-jsonld';

export const revalidate = 120;
export const dynamicParams = true;

interface ProductDetailPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata({
  params,
}: ProductDetailPageProps): Promise<Metadata> {
  const { slug } = await params;
  const composite = await fetchPdpCompositeBySlug(slug);
  if (!composite) {
    return {
      title: 'Không tìm thấy sản phẩm | TryVibe Fashion Store',
      description:
        'Thiết kế bạn đang tìm kiếm không tồn tại hoặc đã ngừng phát hành tại TryVibe Fashion Store.',
      robots: { index: false, follow: false },
    };
  }
  const { product } = composite;
  const siteUrl = getSiteBaseUrl();
  const canonicalUrl = `${siteUrl}/san-pham/${encodeURIComponent(product.slug)}`;
  const customOgImage = product.ogImageUrl?.trim();
  const ogImageUrl = customOgImage
    ? customOgImage.startsWith('http')
      ? customOgImage
      : `${siteUrl}${customOgImage.startsWith('/') ? '' : '/'}${customOgImage}`
    : `${siteUrl}/san-pham/${encodeURIComponent(product.slug)}/opengraph-image`;

  const description =
    product.seoDescription ||
    [
      product.subtitle || product.description || product.fabricComposition,
      `Giá từ ${FORMAT_VND(product.minPriceVnd)}.`,
      'Sẵn size S–XXL · Quần 29–36 · Giày 39–45, đổi size 14 ngày và hỗ trợ ướm thử dáng thực tế bằng AI tại TryVibe.',
    ]
      .filter(Boolean)
      .join(' ');

  const customSeoTitle = product.seoTitle?.trim() || '';
  const pageTitle =
    customSeoTitle ||
    `${product.name} · ${product.categoryName} | TryVibe Fashion Store`;
  const socialTitle =
    customSeoTitle || `${product.name} | TryVibe Fashion Store`;

  return {
    title: pageTitle,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title: socialTitle,
      description,
      url: canonicalUrl,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
      images: [
        {
          url: ogImageUrl,
          width: 1200,
          height: 630,
          alt: `${product.name} — TryVibe Fashion Store`,
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: socialTitle,
      description,
      images: [ogImageUrl],
    },
  };
}

export default async function ProductDetailPage({
  params,
  searchParams,
}: ProductDetailPageProps) {
  const { slug } = await params;
  const query = await searchParams;
  const [composite, activeFlashSales] = await Promise.all([
    fetchPdpCompositeBySlug(slug),
    fetchActiveFlashSales().catch(() => []),
  ]);
  if (!composite) {
    notFound();
  }
  const { product, fitStats, reviews, reviewsDegraded } = composite;
  const { lookbookUrl, flatUrl } = getPrimaryVariantImage(product, 0);
  const siteUrl = getSiteBaseUrl();
  const canonicalUrl = `${siteUrl}/san-pham/${encodeURIComponent(product.slug)}`;

  const imageList = [
    lookbookUrl,
    ...(flatUrl && flatUrl !== lookbookUrl ? [flatUrl] : []),
  ].filter(Boolean);

  const productJsonLd: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    description:
      product.description || product.subtitle || product.fabricComposition,
    image: imageList,
    url: canonicalUrl,
    category: product.categoryName,
    brand: {
      '@type': 'Brand',
      name: product.brandName,
    },
    sku: product.variants[0]?.skus[0]?.skuCode ?? product.slug,
    material: product.fabricComposition,
    offers: {
      '@type': 'Offer',
      url: canonicalUrl,
      priceCurrency: 'VND',
      price: product.minPriceVnd,
      itemCondition: 'https://schema.org/NewCondition',
      availability:
        product.stockStatusSummary === 'OUT_OF_STOCK'
          ? 'https://schema.org/OutOfStock'
          : 'https://schema.org/InStock',
      seller: {
        '@type': 'Organization',
        name: 'TryVibe Fashion Store',
      },
    },
  };

  // Populate real AggregateRating from live ProductFitStatsDTO (or verified reviews fallback)
  if (fitStats && fitStats.totalReviews > 0) {
    productJsonLd.aggregateRating = {
      '@type': 'AggregateRating',
      ratingValue: Number(fitStats.averageRating.toFixed(1)),
      reviewCount: fitStats.totalReviews,
      bestRating: 5,
      worstRating: 1,
    };
  } else if (reviews.length > 0) {
    const ratingSum = reviews.reduce((acc, r) => acc + Number(r.rating || 5), 0);
    const avg = ratingSum / reviews.length;
    productJsonLd.aggregateRating = {
      '@type': 'AggregateRating',
      ratingValue: Number(avg.toFixed(1)),
      reviewCount: reviews.length,
      bestRating: 5,
      worstRating: 1,
    };
  }

  if (reviews.length > 0) {
    productJsonLd.review = reviews.slice(0, 5).map((r) => ({
      '@type': 'Review',
      author: {
        '@type': 'Person',
        name: r.reviewerName,
      },
      datePublished: r.createdAt?.slice(0, 10),
      reviewBody: r.comment,
      reviewRating: {
        '@type': 'Rating',
        ratingValue: r.rating,
        bestRating: 5,
        worstRating: 1,
      },
    }));
  }

  const breadcrumbJsonLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    {
      name: product.categoryName,
      path: `/bo-suu-tap/${encodeURIComponent(product.categorySlug)}`,
    },
    {
      name: product.name,
      path: `/san-pham/${encodeURIComponent(product.slug)}`,
    },
  ]);

  const safeJsonLd = serializeSafeJsonLd([productJsonLd, breadcrumbJsonLd]);

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd }}
      />
      <ProductDetailClient
        product={product}
        initialFitStats={fitStats}
        initialReviews={reviews}
        initialFlashSales={activeFlashSales}
        reviewsDegraded={reviewsDegraded}
        initialOpenTryOn={query.tryon === '1'}
      />
    </InnerPageFrame>
  );
}
