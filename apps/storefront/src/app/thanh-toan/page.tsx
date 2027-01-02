import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { CheckoutPageClient } from '@/features/checkout/CheckoutPageClient';

export const metadata: Metadata = {
  title: 'Thanh toán đơn hàng · TryVibe Fashion Store',
  description:
    'Hoàn tất đơn hàng thời trang Nam TryVibe với 100% miễn phí giao hàng từ 50.000₫, đặc quyền VIP trọn đời 5%–15%, giao hỏa tốc 2 giờ và chuyển khoản QR tự động SePay MB Bank.',
};

export default function CheckoutPage() {
  return (
    <InnerPageFrame>
      <div className="w-full bg-[#FCFCFC] text-[#202020]">
        <CheckoutPageClient />
      </div>
    </InnerPageFrame>
  );
}
