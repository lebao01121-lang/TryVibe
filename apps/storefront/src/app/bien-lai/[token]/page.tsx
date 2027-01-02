import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { ReceiptVerifyClient } from './ReceiptVerifyClient';

interface ReceiptVerifyPageProps {
  params: Promise<{ token: string }>;
}

export const metadata: Metadata = {
  title: 'Xác thực Biên lai Điện tử (QR) · TryVibe Fashion Store',
  description:
    'Kiểm tra tính toàn vẹn, chữ ký số HMAC-SHA256 và thông tin bảo hành điện tử 365 ngày của Biên lai mua hàng TryVibe Fashion Store trực tuyến.',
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
