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
    title: 'Mặc Sao Cho Đúng Gu · Cẩm Nang Phối Đồ & Chất Liệu | TryVibe Fashion Store',
    description:
      'Cẩm nang phối đồ, phân tích chất liệu mặc bền – mặc mềm và lookbook mua sắm tại chỗ TryVibe: chạm điểm ghim để chọn size, thử 3D hoặc xem sản phẩm ngay.',
    alternates: { canonical },
    openGraph: {
      title: 'Mặc Sao Cho Đúng Gu · Cẩm Nang Phối Đồ & Chất Liệu | TryVibe Fashion Store',
      description:
        'Khám phá cẩm nang phối đồ theo gu, hiểu rõ chất liệu và mua sắm trực tiếp qua điểm ghim tương tác.',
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
    { name: 'Mặc Sao Cho Đúng Gu', path: '/cam-hung' },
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
