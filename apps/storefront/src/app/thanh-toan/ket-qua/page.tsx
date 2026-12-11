import type { Metadata } from 'next';
import { Suspense } from 'react';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { PaymentResultClient } from '@/features/checkout/PaymentResultClient';

export const metadata: Metadata = {
  title: 'Kết quả thanh toán · TryVibe Fashion Store',
  description:
    'Kiểm tra và theo dõi kết quả thanh toán đơn hàng TryVibe qua chuyển khoản QR tự động SePay MB Bank, VNPay và MoMo.',
};

export default function PaymentResultPage() {
  return (
    <InnerPageFrame>
      <Suspense
        fallback={
          <div className="mx-auto max-w-3xl px-4 py-16 text-center text-sm text-[#7A6A5B]">
            Đang tải thông tin đối soát thanh toán từ TryVibe…
          </div>
        }
      >
        <PaymentResultClient />
      </Suspense>
    </InnerPageFrame>
  );
}
