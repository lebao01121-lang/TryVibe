import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchStorefrontProducts,
  getSiteBaseUrl,
  toSlimHomeProduct,
} from '@/lib/bootstrap';
import {
  buildBreadcrumbListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';
import { YaMeStoresClient } from './YaMeStoresClient';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  const canonical = `${siteUrl}/cua-hang`;
  return {
    title: 'Hệ Thống Cửa Hàng Đồ Nam & Giữ Đồ 0₫ Tại Shop | TryVibe',
    description:
      'Danh bạ hệ thống cửa hàng thời trang nam TryVibe toàn quốc: định vị cửa hàng gần nhất, kiểm tra tồn kho theo size S–XXL, quần 29–36, giày 39–45 và đặt giữ mẫu 0₫ trong 24h.',
    alternates: { canonical },
    openGraph: {
      title: 'Hệ Thống Cửa Hàng Đồ Nam & Giữ Đồ 0₫ Tại Shop | TryVibe',
      description:
        'Tìm cửa hàng TryVibe gần bạn nhất, kiểm tra tồn kho thực tế theo size và giữ đồ 0₫ tại cửa hàng.',
      url: canonical,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
    },
  };
}

export default async function StoreDirectoryPage() {
  const productsRes = await fetchStorefrontProducts({ limit: 24 });
  const slimProducts = productsRes.products.map(toSlimHomeProduct);
  const siteUrl = getSiteBaseUrl();
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Hệ thống Cửa hàng', path: '/cua-hang' },
  ]);

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeSafeJsonLd(breadcrumbLd),
        }}
      />
      <YaMeStoresClient initialProducts={slimProducts} />
    </InnerPageFrame>
  );
}
