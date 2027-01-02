import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { getSiteBaseUrl } from '@/lib/bootstrap';
import {
  buildBreadcrumbListJsonLd,
  serializeSafeJsonLd,
} from '@/lib/seo-jsonld';
import { YaMeVipClient } from './YaMeVipClient';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const siteUrl = getSiteBaseUrl();
  const canonical = `${siteUrl}/vip`;
  return {
    title: 'Đặc Quyền Thành Viên VIP 5%–15% & Ví Ưu Đãi | TryVibe Nam',
    description:
      'Chính sách VIP 2 trục TryVibe: Chiết khấu trọn đời 5%–15% (+1% mỗi 1.000.000₫), 6 hạng thẻ 12 tháng SLEEPING đến DIAMOND, mã vạch VIP động quét POS và Ví ưu đãi cá nhân.',
    alternates: { canonical },
    openGraph: {
      title: 'Đặc Quyền Thành Viên VIP 5%–15% & Ví Ưu Đãi | TryVibe Nam',
      description:
        'Tích lũy trọn đời nhận chiết khấu VIP 5%–15%, mở Ví ưu đãi Sinh nhật/Hoàn tiền và Freeship toàn quốc cho mọi đơn từ 50.000₫.',
      url: canonical,
      type: 'website',
      locale: 'vi_VN',
      siteName: 'TryVibe Fashion Store',
    },
  };
}

export default function VipMembershipPage() {
  const siteUrl = getSiteBaseUrl();
  const breadcrumbLd = buildBreadcrumbListJsonLd(siteUrl, [
    { name: 'Trang chủ', path: '/' },
    { name: 'Thành viên VIP & Ví ưu đãi', path: '/vip' },
  ]);

  return (
    <InnerPageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeSafeJsonLd(breadcrumbLd),
        }}
      />
      <YaMeVipClient />
    </InnerPageFrame>
  );
}
