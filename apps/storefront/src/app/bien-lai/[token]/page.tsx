import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { ReceiptVerifyClient } from './ReceiptVerifyClient';

interface ReceiptVerifyPageProps {
  params: Promise<{ token: string }>;
}

export const metadata: Metadata = {
  title: 'Xác thực Biên lai Điện tử (QR) · TryVibe Fashion Atelier',
  description:
    'Kiểm tra tính toàn vẹn và chữ ký số HMAC-SHA256 của Biên lai mua hàng TryVibe Fashion Atelier trực tuyến.',
  robots: {
    index: false,
    follow: false,
  },
};

export default async function ReceiptVerifyPage({ params }: ReceiptVerifyPageProps) {
  const { token } = await params;
  return (
    <InnerPageFrame>
      <ReceiptVerifyClient token={decodeURIComponent(token)} />
    </InnerPageFrame>
  );
}
