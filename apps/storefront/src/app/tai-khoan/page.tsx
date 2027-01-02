import { CustomerAccountClient } from '@/components/CustomerAccountClient';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';

interface CustomerAccountPageProps {
  searchParams?: Promise<{
    tab?: string | string[];
    order?: string | string[];
    orderCode?: string | string[];
  }>;
}

function pickParam(val: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(val) ? val[0] : val;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export default async function CustomerAccountPage({
  searchParams,
}: CustomerAccountPageProps) {
  const query = (await searchParams) ?? {};
  return (
    <InnerPageFrame>
      <div className="w-full bg-[#FCFCFC] text-[#202020]">
        <CustomerAccountClient
          initialTab={pickParam(query.tab)}
          initialOrderCode={pickParam(query.order) ?? pickParam(query.orderCode)}
        />
      </div>
    </InnerPageFrame>
  );
}
