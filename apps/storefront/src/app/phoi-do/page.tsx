import type { Metadata } from 'next';
import { HomeOutfitStudioBridge } from '@/components/HomeOutfitStudioBridge';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchActiveFlashSales,
  fetchStorefrontBootstrap,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import { withFlashSalePrices } from '@/lib/catalog-data';

export const dynamic = 'force-dynamic';

interface OutfitStudioPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  return {
    title: 'Phòng Phối Đồ Mix & Match · TryVibe Fashion Store',
    description:
      'Phòng Phối Đồ Mix & Match trực quan trên ma-nơ-canh, tự động tính ưu đãi Combo -5% / -10%, kiểm tra tồn kho theo size và chia sẻ liên kết bộ trang phục.',
    alternates: {
      canonical: `${siteUrl}/phoi-do`,
    },
  };
}

export default async function OutfitStudioPage({
  searchParams,
}: OutfitStudioPageProps) {
  const query = await searchParams;
  const shareCode =
    typeof query.share === 'string' && query.share.trim().length > 0
      ? query.share.trim()
      : null;

  const [bootstrap, catalog, flashSales] = await Promise.all([
    fetchStorefrontBootstrap(),
    fetchStorefrontProducts({ limit: 32 }),
    fetchActiveFlashSales(),
  ]);

  const products =
    catalog.products.length > 0
      ? catalog.products
      : bootstrap.featuredProducts;

  return (
    <InnerPageFrame>
      <HomeOutfitStudioBridge
        products={withFlashSalePrices(products, flashSales)}
        packagingOptions={bootstrap.packagingOptions}
        initialShareCode={shareCode}
        showSizeAdvisor
      />
    </InnerPageFrame>
  );
}
