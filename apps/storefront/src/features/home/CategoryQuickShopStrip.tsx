import Link from 'next/link';
import type { ProductSpuDto } from '@atelier/contracts';
import { productMatchesCategorySlug } from '@/lib/catalog-data';

export interface CategoryQuickShopStripProps {
  products?: ProductSpuDto[];
  categoryCounts?: Record<string, number>;
  activeFlashSaleCount?: number;
}

interface EditorialCategoryTile {
  readonly id: string;
  readonly title: string;
  readonly sizeHint: string;
  readonly href: string;
  readonly photoUrl: string;
  readonly categorySlugs: readonly string[];
}

const EDITORIAL_CATEGORY_TILES: readonly EditorialCategoryTile[] = [
  {
    id: 'ao-thun-polo',
    title: 'Áo Thun, Polo & Dệt Kim Nam',
    sizeHint: 'Phom F1–F5 · S–XXL',
    href: '/bo-suu-tap?category=ao-thun',
    photoUrl: '/campaigns/tile-ao-thun-polo.webp',
    categorySlugs: ['ao', 'ao-thun', 'ao-polo'],
  },
  {
    id: 'so-mi-ao-khoac',
    title: 'Áo Sơ Mi & Áo Khoác Nam',
    sizeHint: 'Chống nhăn & Trượt nước · S–XXL',
    href: '/bo-suu-tap?category=ao-khoac',
    photoUrl: '/campaigns/tile-so-mi-ao-khoac.webp',
    categorySlugs: ['ao-so-mi', 'ao-khoac', 'ao-blazer'],
  },
  {
    id: 'quan-jeans-dai-tay',
    title: 'Quần Jeans, Quần Tây & Short',
    sizeHint: 'Vòng lưng 29–36 · S–XXL',
    href: '/bo-suu-tap?category=quan-jeans',
    photoUrl: '/campaigns/tile-quan-jeans-dai-tay.webp',
    categorySlugs: ['quan', 'quan-jeans', 'quan-dai', 'quan-tay', 'quan-short'],
  },
  {
    id: 'nuoc-hoa-giay-phu-kien',
    title: 'Nước Hoa EDP, Giày Dép & Phụ Kiện',
    sizeHint: 'Giày 39–45 · EDP 8ml/50ml · Combo 3/5',
    href: '/bo-suu-tap?category=phu-kien',
    photoUrl: '/campaigns/tile-nuoc-hoa-giay-phu-kien.webp',
    categorySlugs: ['phu-kien', 'giay-dep', 'nuoc-hoa', 'balo-tui', 'vi-that-lung'],
  },
];

function resolveTileCount(
  tile: EditorialCategoryTile,
  products?: ProductSpuDto[],
  categoryCounts?: Record<string, number>,
): number {
  if (products && products.length > 0) {
    return products.filter((p) =>
      tile.categorySlugs.some((slug) => productMatchesCategorySlug(p, slug)),
    ).length;
  }
  if (!categoryCounts) return 0;
  return tile.categorySlugs.reduce(
    (sum, slug) => sum + (categoryCounts[slug] ?? 0),
    0,
  );
}

export function CategoryQuickShopStrip({
  products,
  categoryCounts,
}: CategoryQuickShopStripProps) {
  const headingText =
    'ÁO QUẦN PHOM F1–F5, GIÀY DÉP & NƯỚC HOA NAM — THIẾT YẾU, BỀN BỈ, ĐÚNG GU.'.normalize(
      'NFC',
    );

  return (
    <section
      data-testid="category-quick-shop-strip"
      data-nav-theme="light"
      aria-labelledby="yame-lookbook-split-heading"
      className="bg-[#FCFCFC] text-[#202020]"
    >
      <div className="mx-auto grid max-w-[1400px] grid-cols-1 items-end gap-6 px-5 pt-16 pb-6 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <h2
            id="yame-lookbook-split-heading"
            className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] leading-[1.18] font-normal text-[#000000] sm:text-[38px] lg:text-[42px]"
          >
            {headingText}
          </h2>
        </div>
        <div className="lg:col-span-5">
          <p className="text-[15px] leading-[1.65] text-[#454A4C]">
            Trọn bộ tủ đồ nam giới chuẩn hình thể Việt: hệ phom F1–F5 rõ ràng, quần Jeans &amp; Quần Tây 29–36, giày dép 39–45, nước hoa EDP No.01–No.10 cùng chính sách giảm mặc định -5% và mở bán mới -20%.
          </p>
        </div>
      </div>

      <div className="mx-auto max-w-[1400px] px-5 pb-4">
        <nav
          aria-label="Danh mục thiết kế nam chủ lực"
          className="grid grid-cols-2 gap-5 lg:grid-cols-4"
        >
          {EDITORIAL_CATEGORY_TILES.map((tile) => {
            const count = resolveTileCount(tile, products, categoryCounts);
            const countLabel =
              count > 0 ? `${count} thiết kế · ${tile.sizeHint}` : tile.sizeHint;

            return (
              <Link
                key={tile.id}
                href={tile.href}
                data-testid={`station-card-${tile.id}`}
                className="group relative block aspect-[3/4] w-full overflow-hidden rounded-none bg-[#F4F4F4]"
              >
                <img
                  src={tile.photoUrl}
                  alt={tile.title}
                  width={480}
                  height={640}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover object-top transition-transform duration-500 group-hover:scale-[1.04]"
                />

                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/25 to-transparent"
                />

                <div className="absolute inset-x-0 bottom-0 z-10 p-4 sm:p-5 text-[#FFFFFF]">
                  <p className="text-[11px] font-medium uppercase tracking-[0.06em] text-white/80 whitespace-nowrap tabular-nums">
                    {countLabel}
                  </p>
                  <h3 className="mt-1 text-[15px] sm:text-[16px] font-medium leading-snug text-[#FFFFFF]">
                    {tile.title}
                  </h3>
                  <span className="mt-2 inline-block text-[13px] font-normal text-[#FFFFFF] underline underline-offset-4 transition-opacity group-hover:opacity-85">
                    Xem sản phẩm
                  </span>
                </div>
              </Link>
            );
          })}
        </nav>
      </div>
    </section>
  );
}
