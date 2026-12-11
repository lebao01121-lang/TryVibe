import type { Metadata } from 'next';
import Link from 'next/link';
import { CampaignDetailClient } from '@/components/CampaignDetailClient';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  fetchActiveFlashSales,
  fetchCampaignBySlug,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';
import {
  buildBreadcrumbListJsonLd,
  buildItemListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';

export const dynamic = 'force-dynamic';

interface CampaignSlugPageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({
  params,
}: CampaignSlugPageProps): Promise<Metadata> {
  const { slug } = await params;
  const campaign = await fetchCampaignBySlug(slug);
  const siteUrl = getSiteBaseUrl();
  const canonical = `${siteUrl}/khuyen-mai/${encodeURIComponent(slug)}`;

  const title = campaign
    ? `${campaign.seoTitle || campaign.name} | TryVibe Fashion Store`
    : 'Chiến dịch Ưu đãi | TryVibe Fashion Store';
  const description =
    campaign?.seoDescription ||
    campaign?.subtitle ||
    campaign?.description ||
    'Khám phá bộ sưu tập và ưu đãi giới hạn tại TryVibe Fashion Store.';

  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title,
      description,
      url: canonical,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
    },
  };
}

export default async function CampaignDetailPage({
  params,
}: CampaignSlugPageProps) {
  const { slug } = await params;

  const [campaignRes, flashRes, allProductsRes] = await Promise.allSettled([
    fetchCampaignBySlug(slug),
    fetchActiveFlashSales(),
    fetchStorefrontProducts({ limit: 36 }),
  ]);

  const campaign = campaignRes.status === 'fulfilled' ? campaignRes.value : null;
  const activeFlashSales = flashRes.status === 'fulfilled' ? flashRes.value : [];
  const allProducts =
    allProductsRes.status === 'fulfilled' ? allProductsRes.value.products : [];

  if (!campaign) {
    return (
      <InnerPageFrame>
        <div className="mx-auto max-w-xl px-6 py-20 text-center">
          <div className="rounded-3xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-10">
            <p className="atelier-eyebrow text-[#8A672C]">Chiến dịch TryVibe</p>
            <h1 className="font-editorial mt-2 text-4xl font-light text-[#1C1410]">
              Chiến dịch không còn hoạt động
            </h1>
            <p className="mt-3 text-sm text-[#7A6A5B]">
              Chương trình ưu đãi &ldquo;{slug}&rdquo; đã kết thúc hoặc chưa mở bán.
              Khám phá các chương trình đang diễn ra tại TryVibe nhé!
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/khuyen-mai"
                className="rounded-full bg-[#1C1410] px-6 py-3 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
              >
                Xem ưu đãi đang mở
              </Link>
              <Link
                href="/bo-suu-tap"
                className="rounded-full border border-[#8A672C] px-6 py-3 text-xs uppercase tracking-[0.18em] text-[#8A672C]"
              >
                Về Bộ sưu tập
              </Link>
            </div>
          </div>
        </div>
      </InnerPageFrame>
    );
  }

  const normalizedStatus = (campaign.status || '').trim().toUpperCase();
  const endsAtMs = campaign.endsAt ? Date.parse(campaign.endsAt) : Number.NaN;
  const isEndedCampaign =
    campaign.isEnded === true ||
    normalizedStatus === 'ENDED' ||
    normalizedStatus === 'EXPIRED' ||
    normalizedStatus === 'COMPLETED' ||
    normalizedStatus === 'ARCHIVED' ||
    normalizedStatus === 'CANCELLED' ||
    (Number.isFinite(endsAtMs) && endsAtMs <= Date.now());

  let campaignProducts = isEndedCampaign
    ? allProducts
    : Array.isArray(campaign.products) && campaign.products.length > 0
      ? campaign.products
      : allProducts;

  if (!isEndedCampaign) {
    const targetSlugs =
      campaign.targetProductSlugs && campaign.targetProductSlugs.length > 0
        ? campaign.targetProductSlugs
        : campaign.featuredProductSlugs ?? [];
    const targetIds = campaign.targetProductIds ?? [];

    if ((!campaign.products || campaign.products.length === 0) && targetSlugs.length > 0) {
      const slugSet = new Set(targetSlugs);
      const matched = allProducts.filter((p) => slugSet.has(p.slug));
      if (matched.length > 0) campaignProducts = matched;
    } else if ((!campaign.products || campaign.products.length === 0) && targetIds.length > 0) {
      const idSet = new Set(targetIds);
      const matched = allProducts.filter((p) => idSet.has(p.id));
      if (matched.length > 0) campaignProducts = matched;
    } else if (
      (!campaign.products || campaign.products.length === 0) &&
      campaign.targetCategorySlugs &&
      campaign.targetCategorySlugs.length > 0
    ) {
      const catSet = new Set(campaign.targetCategorySlugs);
      const matched = allProducts.filter((p) => catSet.has(p.categorySlug));
      if (matched.length > 0) campaignProducts = matched;
    }
  }

  // Strictly pass ZERO flash sales when campaign has ended/expired
  const combinedFlashSales = isEndedCampaign
    ? []
    : campaign.flashSales && campaign.flashSales.length > 0
      ? campaign.flashSales
      : activeFlashSales;

  const siteUrl = getSiteBaseUrl();
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Ưu đãi & Chiến dịch', path: '/khuyen-mai' },
    { name: campaign.name, path: `/khuyen-mai/${encodeURIComponent(campaign.slug)}` },
  ]);
  const itemListLd = buildItemListJsonLd(
    siteUrl,
    campaign.name,
    campaignProducts.slice(0, 20).map((p) => ({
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
      <CampaignDetailClient
        campaign={campaign}
        products={campaignProducts}
        flashSales={combinedFlashSales}
      />
    </InnerPageFrame>
  );
}
