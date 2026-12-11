import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { OrderLookupClient } from '@/features/orders/OrderLookupClient';

export const metadata: Metadata = {
  title: 'Tra cứu đơn hàng trực tuyến · TryVibe Fashion Atelier',
  description:
    'Tra cứu hành trình giao vận đa kho, mã vận đơn ViettelPost / GHN / GHTK / AhaMove và đơn đổi size liên kết tại TryVibe Fashion Atelier mà không cần đăng nhập.',
};

interface OrderLookupPageProps {
  searchParams?: Promise<{
    orderCode?: string;
    code?: string;
    contact?: string;
    phone?: string;
    email?: string;
  }>;
}

export default async function OrderLookupPage({ searchParams }: OrderLookupPageProps) {
  const params = (await searchParams) ?? {};
  const initialOrderCode = (params.orderCode ?? params.code ?? '').trim();
  const initialContact = (params.contact ?? params.phone ?? params.email ?? '').trim();

  return (
    <InnerPageFrame>
      <OrderLookupClient
        initialOrderCode={initialOrderCode}
        initialContact={initialContact}
      />
    </InnerPageFrame>
  );
}
