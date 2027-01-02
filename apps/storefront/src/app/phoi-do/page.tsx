import type { Metadata } from 'next';
import Link from 'next/link';
import {
  Gender,
  GenderAffinity,
  OutfitOccasion,
  type ProductSpuDto,
} from '@atelier/contracts';
import { OutfitStudio } from '@/features/outfit-studio/OutfitStudio';
import type { AnchorProductMeta } from '@/hooks/useUnifiedModelStyling';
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

const VALID_OCCASIONS = new Set<string>(Object.values(OutfitOccasion));

function normalizeOccasionQuery(
  raw: string | string[] | undefined,
): OutfitOccasion | 'ALL' {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (!candidate) return 'ALL';
  const upper = candidate.trim().toUpperCase();
  if (VALID_OCCASIONS.has(upper)) {
    return upper as OutfitOccasion;
  }
  return 'ALL';
}

function mapProductGenderToAffinity(gender: Gender): GenderAffinity {
  return gender === Gender.UNISEX ? GenderAffinity.UNISEX : GenderAffinity.MALE;
}

function buildAnchorMeta(
  productId: string | null,
  products: readonly ProductSpuDto[],
): AnchorProductMeta | null {
  if (!productId) return null;
  const matched = products.find(
    (p) => p.id === productId || p.slug === productId,
  );
  if (!matched) {
    return { id: productId };
  }
  return {
    id: matched.id,
    productId: matched.id,
    title: matched.name,
    slug: matched.slug,
    genderAffinity: mapProductGenderToAffinity(matched.gender),
    categoryName: matched.categoryName,
    categorySlug: matched.categorySlug,
  };
}

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  return {
    title: 'Thiết Kế & Phối Đồ Studio · TryVibe Fashion Store',
    description:
      'Studio Thiết Kế & Phối Đồ trên Người mẫu TryVibe Fashion Store: phối trọn bộ theo gu mặc, kiểm tra chất liệu 2×, tồn kho thực tế và đồng bộ tủ đồ cá nhân.',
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

  const rawPreset = Array.isArray(query.preset)
    ? query.preset[0]
    : (query.preset ??
      (Array.isArray(query.presetId) ? query.presetId[0] : query.presetId));
  const initialPresetId =
    typeof rawPreset === 'string' && rawPreset.trim().length > 0
      ? rawPreset.trim()
      : null;

  const rawProductId = Array.isArray(query.productId)
    ? query.productId[0]
    : query.productId;
  const anchorProductId =
    typeof rawProductId === 'string' && rawProductId.trim().length > 0
      ? rawProductId.trim()
      : null;

  const initialOccasion = normalizeOccasionQuery(query.occasion);

  const [bootstrap, catalog, flashSales] = await Promise.all([
    fetchStorefrontBootstrap({ compact: true }),
    fetchStorefrontProducts({ limit: 32 }),
    fetchActiveFlashSales(),
  ]);

  const rawProducts =
    catalog.products.length > 0
      ? catalog.products
      : bootstrap.featuredProducts;
  const products = withFlashSalePrices(rawProducts, flashSales);

  const anchorProductMeta = buildAnchorMeta(anchorProductId, products);

  return (
    <div
      data-nav-theme="light"
      className="flex min-h-[100svh] flex-col bg-[#FCFCFC] text-[#202020]"
    >
      {/* YaMe Editorial Clothing Design Studio Route Header */}
      <header className="border-b border-[#EEEEEE] bg-[#FFFFFF]">
        <div className="mx-auto max-w-[1400px] px-5 py-5 lg:px-10">
          <nav
            aria-label="Breadcrumb"
            className="flex flex-wrap items-center gap-2 text-[14px] text-[#121212]"
          >
            <Link href="/" className="transition-colors hover:underline">
              Trang chủ
            </Link>
            <span aria-hidden="true" className="text-[#777777]">
              ›
            </span>
            <span className="text-[#666666]">Thiết kế &amp; Phối đồ</span>
          </nav>

          <div className="mt-2.5 flex flex-col justify-between gap-4 md:flex-row md:items-end">
            <div>
              <h1 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] font-normal leading-tight text-[#000000] sm:text-[36px]">
                STUDIO THIẾT KẾ &amp; PHỐI ĐỒ TRÊN NGƯỜI MẪU
              </h1>
              <p className="mt-1 text-[14px] text-[#666666]">
                Kết hợp áo, quần, khoác ngoài và phụ kiện đúng gu — nhận ưu đãi Combo khi đặt trọn bộ.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <Link
                href={
                  anchorProductMeta?.slug
                    ? `/thu-do-ai?slug=${encodeURIComponent(anchorProductMeta.slug)}`
                    : '/thu-do-ai'
                }
                className="inline-flex h-[42px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-4 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                Phòng thử đồ 3D
              </Link>
              <Link
                href="/bo-suu-tap"
                className="inline-flex h-[42px] items-center justify-center rounded-none bg-[#1C2024] px-5 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Xem bộ sưu tập
              </Link>
            </div>
          </div>
        </div>
      </header>

      <div className="flex-1">
        <OutfitStudio
          products={products}
          packagingOptions={bootstrap.packagingOptions}
          initialShareCode={shareCode}
          initialPresetId={initialPresetId}
          anchorProductId={anchorProductMeta?.id ?? anchorProductId}
          anchorProductMeta={anchorProductMeta}
          initialOccasion={initialOccasion}
          showSizeAdvisor
        />
      </div>
    </div>
  );
}
