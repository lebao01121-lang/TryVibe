import type { Metadata } from 'next';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { OrderLookupClient } from '@/features/orders/OrderLookupClient';

export const metadata: Metadata = {
  title: 'Tra cứu đơn hàng & Bảo hành 365 ngày · TryVibe Fashion Store',
  description:
    'Tra cứu hành trình giao vận đa kho, chứng từ biên lai điện tử, đơn đổi size liên kết và bảo hành 365 ngày tại TryVibe Fashion Store mà không cần đăng nhập.',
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
