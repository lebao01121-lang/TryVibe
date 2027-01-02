import Link from 'next/link';
import {
  PublicAgencyFooterContact,
  PublicAgencyFooterCopyright,
} from '@/components/PublicAgencyContactBlock';

const DEFAULT_FOOTER_ADDRESS =
  '28 Tràng Tiền, Hoàn Kiếm, Hà Nội & 14 Xuân Thủy, Thảo Điền, TP.HCM · 08:30 – 22:00 hằng ngày';

export const FOOTER_LINK_COLUMNS = [
  {
    heading: 'Giới Thiệu & VIP',
    links: [
      { label: 'Về TryVibe Men’s Fashion', href: '/cam-hung' },
      { label: 'Thẻ VIP 5–15% & Ví Ưu Đãi', href: '/vip' },
      { label: 'Hệ thống Cửa hàng O2O', href: '/cua-hang' },
      { label: 'Mở Bán Mới -20% & Outlet', href: '/khuyen-mai' },
    ],
  },
  {
    heading: 'Danh Mục Đồ Nam',
    links: [
      { label: 'Áo Thun, Polo & Sơ Mi Nam', href: '/bo-suu-tap?category=ao-thun' },
      { label: 'Quần Jeans, Quần Tây & Short', href: '/bo-suu-tap?category=quan-jeans' },
      { label: 'Giày Dép Nam (Size 39–45)', href: '/bo-suu-tap?category=giay-dep' },
      { label: 'Nước Hoa EDP & Phụ Kiện Nam', href: '/bo-suu-tap?category=phu-kien' },
    ],
  },
  {
    heading: 'Hỗ Trợ & Chính Sách',
    links: [
      { label: 'Hướng dẫn chọn phom F1–F5 & Size', href: '/phoi-do' },
      { label: 'Tra cứu đơn hàng & Bảo hành', href: '/tra-cuu-don-hang' },
      { label: 'Bảo hành 365 ngày · Đổi hàng 14 ngày*', href: '/tra-cuu-don-hang' },
      { label: '100% Freeship đơn từ 50.000₫', href: '/thanh-toan' },
    ],
  },
  {
    heading: 'Xưởng Phối Đồ & Blog',
    links: [
      { label: 'Xưởng Phối Đồ Nam Studio', href: '/phoi-do' },
      { label: 'Phòng Thử Đồ 3D 60 FPS', href: '/thu-do-ai' },
      { label: 'Tạp chí Mặc Đúng Gu Nam', href: '/cam-hung' },
      { label: 'Tài khoản & Mã vạch VIP', href: '/tai-khoan' },
    ],
  },
] as const;

export function SiteFooter() {
  return (
    <footer
      data-testid="yame-site-footer"
      className="bg-[#000000] pb-[calc(58px+var(--safe-bottom,0px))] text-[#FFFFFF] min-[1025px]:pb-0"
    >
      {/* Top 4-Column Trust Bar */}
      <div className="border-b border-white/10">
        <div className="mx-auto grid max-w-[1200px] grid-cols-2 gap-5 px-5 py-10 lg:grid-cols-4">
          <div className="flex items-start gap-3.5">
            <svg
              width="32"
              height="32"
              viewBox="0 0 32 32"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
              className="shrink-0 text-[#FFFFFF]"
            >
              <rect x="3" y="8" width="17" height="14" />
              <path d="M20 12h5l4 4v6h-9V12Z" />
              <circle cx="8.5" cy="24.5" r="2.5" />
              <circle cx="24.5" cy="24.5" r="2.5" />
            </svg>
            <div>
              <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#FFFFFF]">
                MIỄN PHÍ SHIP TOÀN QUỐC
              </p>
              <p className="mt-1 text-[12px] text-[#CCCCCC]">
                100% đơn online từ 50.000₫
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3.5">
            <svg
              width="32"
              height="32"
              viewBox="0 0 32 32"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
              className="shrink-0 text-[#FFFFFF]"
            >
              <path d="M16 3 6 7v8c0 6.8 4.3 11.7 10 14 5.7-2.3 10-7.2 10-14V7L16 3Z" />
              <path d="m11.5 16 3 3 6-6.5" />
            </svg>
            <div>
              <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#FFFFFF]">
                BẢO HÀNH 365 NGÀY
              </p>
              <p className="mt-1 text-[12px] text-[#CCCCCC]">
                Đường may, phụ liệu &amp; đổi hàng 14 ngày*
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3.5">
            <svg
              width="32"
              height="32"
              viewBox="0 0 32 32"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
              className="shrink-0 text-[#FFFFFF]"
            >
              <path d="M5 13V27h22V13" />
              <path d="M3 13 6 5h20l3 8H3Z" />
              <path d="M13 27v-8h6v8" />
            </svg>
            <div>
              <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#FFFFFF]">
                THẺ VIP 5% – 15%
              </p>
              <p className="mt-1 text-[12px] text-[#CCCCCC]">
                Tích lũy trọn đời &amp; giữ đồ 0₫ tại shop
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3.5">
            <svg
              width="32"
              height="32"
              viewBox="0 0 32 32"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
              className="shrink-0 text-[#FFFFFF]"
            >
              <path d="M16 7a2.5 2.5 0 1 1 2.5-2.5c0 1.4-1.1 2-2.5 3v2" />
              <path d="M4 22 16 10l12 12H4Z" />
              <path d="M10 22v5h12v-5" />
            </svg>
            <div>
              <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#FFFFFF]">
                STUDIO PHỐI ĐỒ NAM
              </p>
              <p className="mt-1 text-[12px] text-[#CCCCCC]">
                Phom F1–F5 &amp; Thử đồ 3D 60 FPS
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Main 5-Column Link Grid */}
      <div className="mx-auto grid max-w-[1200px] grid-cols-2 gap-6 px-5 py-14 md:grid-cols-5">
        {FOOTER_LINK_COLUMNS.map((col) => (
          <div key={col.heading}>
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#FFFFFF]">
              {col.heading}
            </p>
            <ul className="mt-4 space-y-2.5 text-[13px] text-[#CCCCCC]">
              {col.links.map((item) => (
                <li key={item.label}>
                  <Link
                    href={item.href}
                    className="transition-colors hover:text-[#FFFFFF] hover:underline hover:underline-offset-4"
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}

        {/* Column 5: Cộng Đồng TryVibe */}
        <div className="col-span-2 md:col-span-1">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#FFFFFF]">
            Cộng Đồng TryVibe
          </p>
          <p className="mt-3 text-[12px] leading-relaxed text-[#CCCCCC]">
            TryVibe.vn — Thời trang, Giày dép, Nước hoa EDP &amp; Phụ kiện Nam giới Việt Nam.
          </p>

          <PublicAgencyFooterContact fallbackAddress={DEFAULT_FOOTER_ADDRESS} />

          <div className="mt-4 flex items-center gap-2">
            <a
              href="https://facebook.com"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="TryVibe trên Facebook"
              className="inline-flex h-8 w-8 items-center justify-center rounded-none border border-white/20 text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-white/10"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M13.5 21v-8h2.7l.4-3h-3.1V8.1c0-.9.3-1.5 1.6-1.5h1.7V3.9c-.3 0-1.3-.1-2.5-.1-2.5 0-4.1 1.5-4.1 4.2V10H7.5v3h2.7v8h3.3Z" />
              </svg>
            </a>
            <a
              href="https://instagram.com"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="TryVibe trên Instagram"
              className="inline-flex h-8 w-8 items-center justify-center rounded-none border border-white/20 text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-white/10"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" />
                <circle cx="12" cy="12" r="4" />
                <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
              </svg>
            </a>
            <a
              href="https://tiktok.com"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="TryVibe trên TikTok"
              className="inline-flex h-8 w-8 items-center justify-center rounded-none border border-white/20 text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-white/10"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M16.6 5.8A4.3 4.3 0 0 1 15.2 3h-3v11.6a2.6 2.6 0 1 1-2.2-2.6V9a5.6 5.6 0 1 0 5.2 5.6V8.5a7.2 7.2 0 0 0 4.2 1.4V7a4.3 4.3 0 0 1-2.8-1.2Z" />
              </svg>
            </a>
            <a
              href="https://youtube.com"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="TryVibe trên YouTube"
              className="inline-flex h-8 w-8 items-center justify-center rounded-none border border-white/20 text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-white/10"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M21.6 7.2a2.7 2.7 0 0 0-1.9-1.9C18 4.8 12 4.8 12 4.8s-6 0-7.7.5a2.7 2.7 0 0 0-1.9 1.9C2 8.9 2 12 2 12s0 3.1.4 4.8a2.7 2.7 0 0 0 1.9 1.9c1.7.5 7.7.5 7.7.5s6 0 7.7-.5a2.7 2.7 0 0 0 1.9-1.9c.4-1.7.4-4.8.4-4.8s0-3.1-.4-4.8ZM10 15.2V8.8l5.5 3.2-5.5 3.2Z" />
              </svg>
            </a>
          </div>

          <div
            data-testid="footer-verified-ecommerce-badge"
            className="mt-4 inline-flex items-center gap-2 rounded-none border border-white/20 bg-white/[0.04] px-3 py-2"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="1.8"
              aria-hidden="true"
            >
              <path d="M12 3 4 6v6c0 5.2 3.4 9 8 11 4.6-2 8-5.8 8-11V6l-8-3Z" />
              <path d="m8.5 12 2.5 2.5 4.5-5" />
            </svg>
            <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF]">
              ĐÃ THÔNG BÁO BỘ CÔNG THƯƠNG
            </span>
          </div>
        </div>
      </div>

      {/* Bottom Copyright & Legal Strip */}
      <div className="border-t border-white/10 px-5 py-6 text-center text-[11px] text-[#CCCCCC]">
        <PublicAgencyFooterCopyright defaultBrandName="TryVibe Fashion Store" />
        <span className="mx-2 text-white/30">·</span>
        <span>
          TRYVIBE FASHION STORE — Thời trang &amp; Phụ kiện Nam (*Không bảo hành nước hoa &amp; đồ lót; không đổi trả tất/vớ, boxer &amp; nước hoa).
        </span>
      </div>
    </footer>
  );
}
