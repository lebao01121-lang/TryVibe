import type { ReactNode } from 'react';

export interface InnerPageFrameProps {
  children: ReactNode;
}

export function InnerPageFrame({ children }: InnerPageFrameProps) {
  return (
    <div
      data-nav-theme="light"
      className="flex min-h-[calc(100svh-var(--storefront-header-h,80px))] flex-col bg-[#FCFCFC] text-[#202020]"
    >
      <div className="flex-1">{children}</div>
    </div>
  );
}
