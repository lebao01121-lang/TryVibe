import type { Metadata } from 'next';
import Link from 'next/link';
import {
  resolveCanonicalYaMeLineSlug,
  type ProductSpuDto,
  type TryOnLineContext,
} from '@atelier/contracts';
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
    title: 'Phòng Thử Đồ 3D · TryVibe Fashion Store',
    description:
      'Trải nghiệm Phòng Thử Đồ 3D & AI TryVibe trên vóc dáng thật với Gương Camera Thông Minh, Tải Ảnh Của Bạn và Dáng Mẫu Thử Nhanh. Tự động xóa ảnh sau 15 phút.',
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

  const canonicalLineSlug = lineSlug
    ? resolveCanonicalYaMeLineSlug(lineSlug) || lineSlug
    : null;

  const [{ products }, directLineDetail, preloadedBrands] = await Promise.all([
    fetchStorefrontProducts({ limit: 36 }),
    canonicalLineSlug && brandSlugParam
      ? fetchStorefrontBrandLineDetail(brandSlugParam, canonicalLineSlug)
      : Promise.resolve(null),
    canonicalLineSlug && !brandSlugParam
      ? fetchStorefrontBrands()
      : Promise.resolve(null),
  ]);

  let resolvedLineDetail = directLineDetail;
  if (!resolvedLineDetail && canonicalLineSlug) {
    const brands = preloadedBrands ?? (await fetchStorefrontBrands());
    const candidatePairs = brands.flatMap((overview) => {
      if (brandSlugParam && overview.brand.slug === brandSlugParam) return [];
      const matchedLine = overview.lines.find(
        (l) => l.slug === canonicalLineSlug || l.slug === lineSlug,
      );
      return matchedLine
        ? [[overview.brand.slug, matchedLine.slug] as const]
        : [];
    });
    if (candidatePairs.length > 0) {
      const details = await Promise.all(
        candidatePairs.map(([bSlug, lSlug]) =>
          fetchStorefrontBrandLineDetail(bSlug, lSlug),
        ),
      );
      resolvedLineDetail = details.find((detail) => detail !== null) ?? null;
    }
  }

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
    for (const p of [
      ...resolvedLineDetail.tryonProducts,
      ...resolvedLineDetail.products,
      ...products,
    ]) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      combined.push(p);
    }
    mergedProducts = combined;
  }

  return (
    <div
      data-nav-theme="light"
      className="min-h-[100svh] w-full bg-[#FCFCFC] text-[#202020]"
    >
      {/* YaMe Editorial 3D Virtual Try-On Route Header */}
      <header className="border-b border-[#EEEEEE] bg-[#FFFFFF]">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center justify-between gap-3 px-5 py-3.5 lg:px-10">
          <div className="flex flex-wrap items-center gap-3">
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-2 text-[13px] text-[#121212]"
            >
              <Link href="/" className="hover:underline">
                Trang chủ
              </Link>
              <span aria-hidden="true" className="text-[#777777]">
                ›
              </span>
              <span className="font-medium text-[#202020]">Phòng thử đồ 3D</span>
            </nav>
            <span className="hidden border-l border-[#E5E5E3] pl-3 text-[12px] text-[#666666] sm:inline">
              Ảnh thử đồ riêng tư tự động xóa cứng sau 15 phút
            </span>
          </div>

          <div className="flex items-center gap-2">
            <Link
              href="/phoi-do"
              className="inline-flex h-[36px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-3.5 text-[12px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
            >
              Studio phối đồ
            </Link>
            <Link
              href="/bo-suu-tap"
              className="inline-flex h-[36px] items-center justify-center rounded-none bg-[#1C2024] px-3.5 text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Bộ sưu tập
            </Link>
          </div>
        </div>
      </header>

      <TryOnPageClient
        products={mergedProducts}
        initialSlug={initialSlug}
        initialVariantId={initialVariantId}
        initialLineContext={initialLineContext}
      />
    </div>
  );
}
