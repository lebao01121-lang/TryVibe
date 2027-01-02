import type { Metadata } from 'next';
import { PublicKolPortalView } from '@/components/kol-portal/PublicKolPortalView';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Cổng Đối Tác Nhà Sáng Tạo KOL · TryVibe Fashion Store',
  description:
    'Cổng đối soát tiến độ KPI sản lượng, nộp video quảng bá và theo dõi thưởng lượt xem minh bạch dành riêng cho đối tác KOL của TryVibe Fashion Store.',
  robots: {
    index: false,
    follow: false,
  },
};

interface PublicKolPortalPageProps {
  params: Promise<{ token: string }>;
}

export default async function PublicKolPortalPage({
  params,
}: PublicKolPortalPageProps) {
  const { token } = await params;
  return <PublicKolPortalView token={token} />;
}
