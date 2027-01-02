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
      <div className="w-full bg-[#FCFCFC] text-[#202020]">
        <Suspense
          fallback={
            <div className="mx-auto max-w-[840px] px-5 py-16 text-center text-[14px] text-[#666660]">
              Đang tải thông tin đối soát thanh toán từ TryVibe…
            </div>
          }
        >
          <PaymentResultClient />
        </Suspense>
      </div>
    </InnerPageFrame>
  );
}
