import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { OrderDetailClient } from '@/features/orders/OrderDetailClient';

interface OrderDetailPageProps {
  params: Promise<{ code: string }>;
  searchParams?: Promise<{
    t?: string | string[];
    action?: string | string[];
    section?: string | string[];
  }>;
}

function pickFirstParam(val: string | string[] | undefined): string | null {
  const raw = Array.isArray(val) ? val[0] : val;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

export async function generateMetadata({
  params,
}: OrderDetailPageProps): Promise<Metadata> {
  const { code } = await params;
  return {
    title: `Đơn hàng #${code} · TryVibe Fashion Store`,
    description:
      'Theo dõi hành trình đơn hàng thời trang, chứng từ biên lai & hóa đơn điện tử, bảo hành 365 ngày và đổi size 14 ngày tại TryVibe.',
  };
}

export default async function OrderDetailPage({
  params,
  searchParams,
}: OrderDetailPageProps) {
  const { code } = await params;
  const query = (await searchParams) ?? {};
  return (
    <InnerPageFrame>
      <div className="w-full bg-[#FCFCFC] text-[#202020]">
        <OrderDetailClient
          orderCode={decodeURIComponent(code)}
          emailAccessToken={pickFirstParam(query.t)}
          initialAction={pickFirstParam(query.action)}
          initialSection={pickFirstParam(query.section)}
        />
      </div>
    </InnerPageFrame>
  );
}
