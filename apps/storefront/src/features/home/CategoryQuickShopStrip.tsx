import Link from 'next/link';
import type { ReactNode } from 'react';

export interface CategoryQuickShopStripProps {
  categoryCounts?: Record<string, number>;
  activeFlashSaleCount?: number;
}

interface QuickShopCategory {
  readonly id: string;
  readonly slug: string | null;
  readonly label: string;
  readonly href: string;
  readonly isPromo?: boolean;
  readonly icon: ReactNode;
}

const QUICK_SHOP_CATEGORIES: readonly QuickShopCategory[] = [
  {
    id: 'all',
    slug: null,
    label: 'Tất cả',
    href: '/bo-suu-tap',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    ),
  },
  {
    id: 'ao-blazer',
    slug: 'ao-blazer',
    label: 'Áo & Blazer',
    href: '/bo-suu-tap?category=ao-blazer',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M9 3 6 6l-3 2 2 5 2-1v9h10v-9l2 1 2-5-3-2-3-3" />
        <path d="M9 3 12 10 15 3" />
      </svg>
    ),
  },
  {
    id: 'ao-so-mi',
    slug: 'ao-so-mi',
    label: 'Áo Sơ Mi',
    href: '/bo-suu-tap?category=ao-so-mi',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8 4 5 7 3 12l3 1 1-2v9h10v-9l1 2 3-1-2-5-3-3" />
        <path d="M8 4a4 4 0 0 0 8 0" />
        <path d="M12 8v12" />
      </svg>
    ),
  },
  {
    id: 'dam-du-tiec',
    slug: 'dam-du-tiec',
    label: 'Đầm Dự Tiệc',
    href: '/bo-suu-tap?category=dam-du-tiec',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M9 3 7 8l2 3-4 10h14l-4-10 2-3-2-5" />
        <path d="M9 3c1 1.5 5 1.5 6 0" />
      </svg>
    ),
  },
  {
    id: 'quan-chan-vay',
    slug: 'quan-chan-vay',
    label: 'Quần & Chân Váy',
    href: '/bo-suu-tap?category=quan-chan-vay',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M6 4h12l1.5 17H14l-2-9-2 9H4.5L6 4Z" />
        <path d="M6 8h12" />
      </svg>
    ),
  },
  {
    id: 'ao-khoac',
    slug: 'ao-khoac',
    label: 'Áo Khoác',
    href: '/bo-suu-tap?category=ao-khoac',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8 3 4 7l-1 10 4 1v3h10v-3l4-1-1-10-4-4" />
        <path d="M12 3v18" />
        <path d="M9 11h1.5" />
        <path d="M13.5 11H15" />
      </svg>
    ),
  },
  {
    id: 'phu-kien',
    slug: 'phu-kien',
    label: 'Phụ Kiện',
    href: '/bo-suu-tap?category=phu-kien',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M6 9h12l1 11H5L6 9Z" />
        <path d="M9 9V6.5a3 3 0 0 1 6 0V9" />
      </svg>
    ),
  },
  {
    id: 'flash-sale',
    slug: null,
    label: 'Ưu đãi Flash Sale',
    href: '/khuyen-mai',
    isPromo: true,
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M13 2 4 14h7l-1 8 10-12h-7l0-8Z" />
      </svg>
    ),
  },
];

export function CategoryQuickShopStrip({
  categoryCounts,
  activeFlashSaleCount = 0,
}: CategoryQuickShopStripProps) {
  return (
    <section
      data-testid="category-quick-shop-strip"
      data-nav-theme="light"
      aria-label="Danh mục mua sắm nhanh"
      className="relative border-b border-[#B08A4A]/25 bg-[#FBF7EF] text-[#2B2019]"
    >
      <div className="mx-auto max-w-7xl px-6 py-5 lg:px-10">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span
              className="h-1.5 w-1.5 rounded-full bg-[#B08A4A]"
              aria-hidden="true"
            />
            <p className="atelier-eyebrow text-[#8A672C]">
              Mua sắm nhanh theo danh mục · Sẵn kho XS–XL
            </p>
          </div>
          <Link
            href="/bo-suu-tap"
            className="text-xs font-medium text-[#8A672C] transition-colors hover:text-[#1C1410]"
          >
            Xem toàn bộ danh mục →
          </Link>
        </div>

        <nav
          aria-label="Danh mục sản phẩm TryVibe"
          className="flex items-center gap-2.5 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {QUICK_SHOP_CATEGORIES.map((item) => {
            const count = item.slug ? categoryCounts?.[item.slug] : undefined;

            if (item.isPromo) {
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  data-testid={`quick-shop-cat-${item.id}`}
                  className="group inline-flex shrink-0 items-center gap-2 rounded-full border border-[#B08A4A] bg-[#1C1410] px-4 py-2.5 text-xs font-medium tracking-[0.04em] text-[#EBCF8F] shadow-[0_8px_22px_-12px_rgba(28,20,16,0.65)] transition-all duration-200 hover:-translate-y-0.5 hover:border-[#EBCF8F] hover:bg-[#2A1E17]"
                >
                  <span className="text-[#EBCF8F]">{item.icon}</span>
                  <span>{item.label}</span>
                  {activeFlashSaleCount > 0 ? (
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#EBCF8F] px-1.5 font-mono text-[10px] font-semibold text-[#1C1410]">
                      {activeFlashSaleCount}
                    </span>
                  ) : null}
                </Link>
              );
            }

            return (
              <Link
                key={item.id}
                href={item.href}
                data-testid={`quick-shop-cat-${item.id}`}
                className="group inline-flex shrink-0 items-center gap-2 rounded-full border border-[#B08A4A]/30 bg-[#F4EBDA]/60 px-4 py-2.5 text-xs font-medium tracking-[0.03em] text-[#2B2019] transition-all duration-200 hover:-translate-y-0.5 hover:border-[#8A672C] hover:bg-[#1C1410] hover:text-[#FBF7EF]"
              >
                <span className="text-[#8A672C] transition-colors group-hover:text-[#EBCF8F]">
                  {item.icon}
                </span>
                <span>{item.label}</span>
                {typeof count === 'number' && count > 0 ? (
                  <span className="rounded-full bg-[#FBF7EF]/90 px-1.5 py-0.5 font-mono text-[10px] text-[#7A6A5B] transition-colors group-hover:bg-[#EBCF8F]/20 group-hover:text-[#EBCF8F]">
                    {count}
                  </span>
                ) : null}
              </Link>
            );
          })}
        </nav>
      </div>
    </section>
  );
}
