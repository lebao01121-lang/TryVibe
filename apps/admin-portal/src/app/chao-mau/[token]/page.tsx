import type { Metadata } from 'next';
import { PublicSupplierPortalView } from '@/components/supplier-portal/PublicSupplierPortalView';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Cổng Đối Tác Cung Ứng & Chào Mẫu · TryVibe Fashion Store',
  description:
    'Cổng tiếp nhận mẫu chào hàng và bảng giá sỉ bảo mật dành riêng cho xưởng đối tác của TryVibe Fashion Store.',
  robots: {
    index: false,
    follow: false,
  },
};

interface SupplierSamplePortalPageProps {
  params: Promise<{ token: string }>;
}

export default async function SupplierSamplePortalPage({
  params,
}: SupplierSamplePortalPageProps) {
  const { token } = await params;
  return <PublicSupplierPortalView token={token} />;
}
