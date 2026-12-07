import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { CheckoutPageClient } from '@/features/checkout/CheckoutPageClient';

export const metadata: Metadata = {
  title: 'Thanh toán an toàn · TryVibe Fashion Store',
  description:
    'Hoàn tất đơn hàng thời trang TryVibe với giao hàng tiêu chuẩn miễn phí từ 2.000.000₫, giao hỏa tốc 2 giờ, ưu đãi Combo Set và chuyển khoản QR tự động SePay MB Bank.',
};

export default function CheckoutPage() {
  return (
    <InnerPageFrame>
      <CheckoutPageClient />
    </InnerPageFrame>
  );
}
