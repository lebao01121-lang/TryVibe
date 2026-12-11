import type { Metadata } from 'next';
import type { ProductSpuDto, TryOnLineContext } from '@atelier/contracts';
import { TryOnPageClient } from '@/components/TryOnPageClient';
import {
  fetchStorefrontBrandLineDetail,
  fetchStorefrontBrands,
  fetchStorefrontProducts,
  getSiteBaseUrl,
} from '@/lib/bootstrap';

export const dynamic = 'force-dynamic';

interface VirtualTryOnPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  return {
    title: 'Phòng Thử Đồ AI · TryVibe Fashion Store',
    description:
      'Trải nghiệm Phòng Thử Đồ AI TryVibe trên vóc dáng thật với Gương Camera Thông Minh, Tải Ảnh Của Bạn và Dáng Mẫu Thử Nhanh. Tự động xóa ảnh sau 15 phút.',
    alternates: {
      canonical: `${siteUrl}/thu-do-ai`,
    },
  };
}

export default async function VirtualTryOnPage({
  searchParams,
}: VirtualTryOnPageProps) {
  const query = await searchParams;
  const initialSlug =
    typeof query.slug === 'string' && query.slug.trim().length > 0
      ? query.slug.trim()
      : null;
  const initialVariantId =
    typeof query.variantId === 'string' && query.variantId.trim().length > 0
      ? query.variantId.trim()
      : null;
  const lineSlug =
    typeof query.dong === 'string' && query.dong.trim().length > 0
      ? query.dong.trim()
      : null;
  const brandSlugParam =
    typeof query['thuong-hieu'] === 'string' &&
    query['thuong-hieu'].trim().length > 0
      ? query['thuong-hieu'].trim()
      : typeof query.brand === 'string' && query.brand.trim().length > 0
        ? query.brand.trim()
        : null;

  const [{ products }, resolvedLineDetail] = await Promise.all([
    fetchStorefrontProducts({ limit: 36 }),
    (async () => {
      if (!lineSlug) return null;
      if (brandSlugParam) {
        const direct = await fetchStorefrontBrandLineDetail(
          brandSlugParam,
          lineSlug,
        );
        if (direct) return direct;
      }
      const brands = await fetchStorefrontBrands();
      for (const overview of brands) {
        const matchedLine = overview.lines.find((l) => l.slug === lineSlug);
        if (matchedLine) {
          const detail = await fetchStorefrontBrandLineDetail(
            overview.brand.slug,
            matchedLine.slug,
          );
          if (detail) return detail;
        }
      }
      return null;
    })(),
  ]);

  let mergedProducts: ProductSpuDto[] = products;
  let initialLineContext: TryOnLineContext | null = null;

  if (resolvedLineDetail) {
    const linePool =
      resolvedLineDetail.tryonProducts.length > 0
        ? resolvedLineDetail.tryonProducts
        : resolvedLineDetail.products;
    initialLineContext = {
      productLineId: resolvedLineDetail.line.id,
      productLineSlug: resolvedLineDetail.line.slug,
      brandSlug: resolvedLineDetail.brand.slug,
      productLineName: resolvedLineDetail.line.nameVi,
      lineProductIds: linePool.map((p) => p.id),
    };

    const seen = new Set<string>();
    const combined: ProductSpuDto[] = [];
    for (const p of [...resolvedLineDetail.tryonProducts, ...resolvedLineDetail.products, ...products]) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      combined.push(p);
    }
    mergedProducts = combined;
  }

  return (
    <div
      data-nav-theme="dark"
      className="min-h-[100svh] w-full overflow-hidden bg-[#18120E] text-[#FBF7EF]"
    >
      <TryOnPageClient
        products={mergedProducts}
        initialSlug={initialSlug}
        initialVariantId={initialVariantId}
        initialLineContext={initialLineContext}
      />
    </div>
  );
}
