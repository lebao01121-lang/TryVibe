import Link from 'next/link';
import { FooterNewsletterForm } from '@/components/FooterNewsletterForm';
import { PerformanceTierToggle } from '@/lib/performance/AdaptivePerformanceProvider';

export function CustomerFooter() {
  return (
    <footer className="border-t border-[#B08A4A]/25 bg-[#1C1410] text-[#FBF7EF]">
      <div className="mx-auto grid max-w-7xl gap-10 px-6 py-14 md:grid-cols-2 lg:grid-cols-4 lg:px-10">
        <div>
          <p className="font-editorial text-2xl text-[#EBCF8F]">
            TryVibe Fashion Store
          </p>
          <p className="mt-3 text-sm leading-relaxed text-[#FBF7EF]/75">
            Cửa hàng thời trang Quiet Luxury may sẵn cao cấp. Tuyển chọn lụa tơ
            tằm Bảo Lộc, linen tự nhiên và dạ Merino sẵn kho đủ size XS–XL.
          </p>
          <p className="mt-4 text-xs leading-relaxed tracking-wider text-[#EBCF8F]/80">
            28 Tràng Tiền, Hoàn Kiếm, Hà Nội &amp; 14 Xuân Thủy, Thảo Điền,
            TP.HCM · 09:00 – 21:00 hằng ngày
          </p>
        </div>

        <div>
          <p className="atelier-eyebrow text-[#EBCF8F]">Khám phá TryVibe</p>
          <ul className="mt-4 space-y-2.5 text-sm text-[#FBF7EF]/80">
            <li>
              <Link href="/bo-suu-tap" className="hover:text-[#EBCF8F]">
                Bộ sưu tập &amp; Dress Code
              </Link>
            </li>
            <li>
              <Link href="/khuyen-mai" className="hover:text-[#EBCF8F]">
                Chiến dịch &amp; Flash Sale
              </Link>
            </li>
            <li>
              <Link href="/cam-hung" className="hover:text-[#EBCF8F]">
                Lookbook &amp; Cảm hứng
              </Link>
            </li>
            <li>
              <Link href="/phoi-do" className="hover:text-[#EBCF8F]">
                Mix &amp; Match Outfit Studio
              </Link>
            </li>
            <li>
              <Link href="/thu-do-ai" className="hover:text-[#EBCF8F]">
                Phòng Thử Đồ AI Riêng Tư
              </Link>
            </li>
            <li>
              <Link href="/thanh-toan" className="hover:text-[#EBCF8F]">
                Thanh toán &amp; Tùy chọn gói quà
              </Link>
            </li>
          </ul>
        </div>

        <div>
          <p className="atelier-eyebrow text-[#EBCF8F]">Chăm sóc khách hàng</p>
          <ul className="mt-4 space-y-2.5 text-sm text-[#FBF7EF]/80">
            <li>
              <Link href="/tai-khoan" className="hover:text-[#EBCF8F]">
                Tài khoản VIP, Điểm thưởng &amp; Số đo
              </Link>
            </li>
            <li>
              <Link href="/tra-cuu-don-hang" className="hover:text-[#EBCF8F]">
                Tra cứu đơn hàng trực tuyến
              </Link>
            </li>
            <li>Đổi size miễn phí tận nhà trong 14 ngày</li>
            <li>Giao hỏa tốc 2 giờ tại nội thành Hà Nội &amp; TP.HCM</li>
            <li>Ảnh thử đồ AI tự động hủy sau 15 phút bảo mật</li>
          </ul>
        </div>

        <div>
          <FooterNewsletterForm />
        </div>
      </div>

      <div className="border-t border-[#B08A4A]/15 px-6 py-5">
        <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-3 text-center text-xs tracking-widest text-[#FBF7EF]/55 sm:flex-row sm:text-left lg:px-4">
          <span>
            © {new Date().getFullYear()} TryVibe Fashion Store · Bản quyền trải nghiệm khách hàng
          </span>
          <PerformanceTierToggle />
        </div>
      </div>
    </footer>
  );
}
