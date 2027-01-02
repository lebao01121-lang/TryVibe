import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { BRAND_IDENTITY } from '@atelier/contracts';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchActiveFlashSales,
  fetchStorefrontBrandLineDetail,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import {
  getPrimaryVariantImage,
  resolveYaMeBrandCoverUrl,
  resolveYaMeProductLineBannerUrl,
} from '@/lib/catalog-data';
import {
  buildBrandJsonLd,
  buildBreadcrumbListJsonLd,
  buildCollectionPageJsonLd,
  buildItemListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';
import { YaMeBrandLineClient } from '../../_components/YaMeBrandLineClient';

export const dynamic = 'force-dynamic';

interface BrandProductLinePageProps {
  params: Promise<{ brandSlug: string; lineSlug: string }>;
}

export async function generateMetadata({
  params,
}: BrandProductLinePageProps): Promise<Metadata> {
  const { brandSlug, lineSlug } = await params;
  const detail = await fetchStorefrontBrandLineDetail(brandSlug, lineSlug);
  const siteUrl = getSiteBaseUrl();

  if (!detail) {
    return {
      title: 'Không tìm thấy dòng sản phẩm | TryVibe Fashion Store',
      robots: { index: false, follow: false },
    };
  }

  const { brand, line } = detail;
  const canonicalUrl = `${siteUrl}/thuong-hieu/${encodeURIComponent(brand.slug)}/${encodeURIComponent(line.slug)}`;
  const description =
    line.taglineVi?.trim() ||
    line.storyVi?.trim() ||
    `Khám phá trọn bộ thiết kế Nam dòng ${line.nameVi} từ ${brand.name} — phom F1–F5 (S–XXL), quần 29–36, giày 39–45, sào đồ 3D và Phòng Thử Đồ 3D TryVibe.`;
  const ogImage =
    resolveYaMeProductLineBannerUrl(line.slug, line.heroBannerUrl) ||
    resolveYaMeBrandCoverUrl(brand.coverImageUrl);

  return {
    title: `${line.nameVi} · ${brand.name} | TryVibe Fashion Store`,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title: `${line.nameVi} · ${brand.name} | TryVibe Fashion Store`,
      description,
      url: canonicalUrl,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
      ...(ogImage ? { images: [{ url: ogImage }] } : {}),
    },
  };
}

export default async function BrandProductLinePage({
  params,
}: BrandProductLinePageProps) {
  const { brandSlug, lineSlug } = await params;

  if (BRAND_IDENTITY.legacyBrandSlugs.includes(brandSlug.trim().toLowerCase())) {
    redirect(
      `/thuong-hieu/${encodeURIComponent(BRAND_IDENTITY.defaultBrandSlug)}/${encodeURIComponent(lineSlug)}`,
    );
  }

  const [detail, flashSalesSettled] = await Promise.all([
    fetchStorefrontBrandLineDetail(brandSlug, lineSlug),
    fetchActiveFlashSales().catch(() => []),
  ]);

  if (!detail) {
    notFound();
  }

  const { brand, line, products } = detail;
  const siteUrl = getSiteBaseUrl();
  const brandPath = `/thuong-hieu/${encodeURIComponent(brand.slug)}`;
  const linePath = `${brandPath}/${encodeURIComponent(line.slug)}`;

  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Bộ sưu tập', path: '/bo-suu-tap' },
    { name: brand.name, path: brandPath },
    { name: line.nameVi, path: linePath },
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
    name: `${line.nameVi} — ${brand.name}`,
    description:
      line.taglineVi ||
      line.storyVi ||
      `Dòng sản phẩm ${line.nameVi} chính hãng từ ${brand.name}.`,
    path: linePath,
    imageUrl: line.heroBannerUrl || brand.coverImageUrl,
    brandName: brand.name,
    numberOfItems: products.length,
  });

  const itemListLd = buildItemListJsonLd(
    siteUrl,
    `${line.nameVi} · ${brand.name}`,
    products.map((product) => ({
      name: product.name,
      url: `/san-pham/${encodeURIComponent(product.slug)}`,
      image: getPrimaryVariantImage(product, 0).lookbookUrl,
      priceVnd: product.minPriceVnd,
    })),
  );

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeSafeJsonLd([
            breadcrumbLd,
            brandLd,
            collectionPageLd,
            itemListLd,
          ]),
        }}
      />
      <YaMeBrandLineClient
        detail={detail}
        initialFlashSales={flashSalesSettled}
      />
    </InnerPageFrame>
  );
}
