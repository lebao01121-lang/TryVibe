import type { Metadata } from 'next';
import { EditorialListClient } from '@/components/EditorialListClient';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchStorefrontEditorialArticles,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import {
  buildBreadcrumbListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  const canonical = `${siteUrl}/cam-hung`;

  return {
    title: 'Lookbook & Cảm hứng | TryVibe Fashion Store',
    description:
      'Ấn phẩm Lookbook mua sắm tại chỗ và cẩm nang phong cách Quiet Luxury TryVibe: chạm điểm ghim Hotspot để chọn size, ướm thử AI hoặc thêm vào giỏ hàng ngay.',
    alternates: { canonical },
    openGraph: {
      title: 'Lookbook & Cảm hứng | TryVibe Fashion Store',
      description:
        'Khám phá Lookbook tương tác có điểm ghim Hotspot sản phẩm, ướm thử AI và đặt mua ngay tại chỗ.',
      url: canonical,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
    },
  };
}

export default async function EditorialIndexPage() {
  const result = await fetchStorefrontEditorialArticles({
    page: 1,
    pageSize: 100,
  });

  const siteUrl = getSiteBaseUrl();
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Lookbook & Cảm hứng', path: '/cam-hung' },
  ]);

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeSafeJsonLd(breadcrumbLd) }}
      />
      <EditorialListClient initialArticles={result.items} />
    </InnerPageFrame>
  );
}
