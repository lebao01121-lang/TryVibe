import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchActiveCampaigns,
  fetchActiveFlashSales,
  fetchStorefrontHomeStage,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import {
  buildBreadcrumbListJsonLd,
  buildItemListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';
import { YaMePromotionsClient } from './_components/YaMePromotionsClient';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  const canonical = `${siteUrl}/khuyen-mai`;
  return {
    title: 'Ưu đãi Mùa & Flash Sale | TryVibe Fashion Store',
    description:
      'Khám phá các chiến dịch thời trang tuyển chọn, suất Flash Sale giới hạn theo thời gian thực và đặc quyền thành viên TryVibe.',
    alternates: { canonical },
    openGraph: {
      title: 'Ưu đãi Mùa & Flash Sale | TryVibe Fashion Store',
      description:
        'Các chiến dịch thời trang giới hạn và Flash Sale thời gian thực tại TryVibe Fashion Store.',
      url: canonical,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
    },
  };
}

export default async function PromotionsLandingPage() {
  const [homeStageRes, campaignsRes, flashSalesRes, productsRes] =
    await Promise.allSettled([
      fetchStorefrontHomeStage(),
      fetchActiveCampaigns(),
      fetchActiveFlashSales(),
      fetchStorefrontProducts({ page: 1, pageSize: 120 }),
    ]);

  const initialHomeStage =
    homeStageRes.status === 'fulfilled' ? homeStageRes.value : null;
  const campaigns =
    campaignsRes.status === 'fulfilled' ? campaignsRes.value : [];
  const flashSales =
    flashSalesRes.status === 'fulfilled' ? flashSalesRes.value : [];
  const products =
    productsRes.status === 'fulfilled' ? productsRes.value.products : [];

  const siteUrl = getSiteBaseUrl();
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Khuyến mãi & Flash Sale', path: '/khuyen-mai' },
  ]);
  const itemListLd = buildItemListJsonLd(
    siteUrl,
    'Chiến dịch & Thiết kế ưu đãi TryVibe',
    products.slice(0, 12).map((p) => ({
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
      <YaMePromotionsClient
        initialHomeStage={initialHomeStage}
        campaigns={campaigns}
        flashSales={flashSales}
        featuredProducts={products}
      />
    </InnerPageFrame>
  );
}
