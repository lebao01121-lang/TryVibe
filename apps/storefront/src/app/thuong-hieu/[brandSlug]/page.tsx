import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { BRAND_IDENTITY } from '@atelier/contracts';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchStorefrontBrandOverview,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import { resolveYaMeBrandCoverUrl } from '@/lib/catalog-data';
import {
  buildBrandJsonLd,
  buildBreadcrumbListJsonLd,
  buildCollectionPageJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';
import { YaMeBrandOverviewClient } from '../_components/YaMeBrandOverviewClient';

export const dynamic = 'force-dynamic';

interface BrandOverviewPageProps {
  params: Promise<{ brandSlug: string }>;
}

export async function generateMetadata({
  params,
}: BrandOverviewPageProps): Promise<Metadata> {
  const { brandSlug } = await params;
  const overview = await fetchStorefrontBrandOverview(brandSlug);
  const siteUrl = getSiteBaseUrl();

  if (!overview) {
    return {
      title: 'Không tìm thấy thương hiệu | TryVibe Fashion Store',
      robots: { index: false, follow: false },
    };
  }

  const { brand } = overview;
  const canonicalUrl = `${siteUrl}/thuong-hieu/${encodeURIComponent(brand.slug)}`;
  const description =
    brand.storyVi?.trim() ||
    `Khám phá các dòng thời trang & phụ kiện Nam chính hãng của ${brand.name} (${brand.originCountry}) tại TryVibe — phom F1–F5 (S–XXL), quần 29–36, giày 39–45 và Thử đồ 3D.`;

  return {
    title: `${brand.name} · Không gian Thương hiệu | TryVibe Fashion Store`,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title: `${brand.name} | TryVibe Fashion Store`,
      description,
      url: canonicalUrl,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
      images: [{ url: resolveYaMeBrandCoverUrl(brand.coverImageUrl) }],
    },
  };
}

export default async function BrandOverviewPage({
  params,
}: BrandOverviewPageProps) {
  const { brandSlug } = await params;

  if (BRAND_IDENTITY.legacyBrandSlugs.includes(brandSlug.trim().toLowerCase())) {
    redirect(`/thuong-hieu/${encodeURIComponent(BRAND_IDENTITY.defaultBrandSlug)}`);
  }
  const overview = await fetchStorefrontBrandOverview(brandSlug);

  if (!overview) {
    notFound();
  }

  const { brand, lines } = overview;
  const siteUrl = getSiteBaseUrl();
  const brandPath = `/thuong-hieu/${encodeURIComponent(brand.slug)}`;

  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Bộ sưu tập', path: '/bo-suu-tap' },
    { name: brand.name, path: brandPath },
  ]);

  const brandLd = buildBrandJsonLd(siteUrl, {
    name: brand.name,
    slug: brand.slug,
    description: brand.storyVi,
    logoUrl: brand.logoUrl,
    imageUrl: brand.coverImageUrl,
    originCountry: brand.originCountry,
  });

  const collectionPageLd = buildCollectionPageJsonLd(siteUrl, {
    name: `${brand.name} — Các dòng sản phẩm tuyển chọn`,
    description:
      brand.storyVi ||
      `Tuyển tập các dòng sản phẩm chính hãng từ ${brand.name} tại TryVibe.`,
    path: brandPath,
    imageUrl: brand.coverImageUrl || brand.logoUrl,
    brandName: brand.name,
    numberOfItems: lines.length,
  });

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeSafeJsonLd([breadcrumbLd, brandLd, collectionPageLd]),
        }}
      />
      <YaMeBrandOverviewClient overview={overview} />
    </InnerPageFrame>
  );
}
