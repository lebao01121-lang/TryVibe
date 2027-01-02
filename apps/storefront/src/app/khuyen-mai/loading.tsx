export default function PromotionsLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] text-[#202020]"
      aria-busy="true"
      aria-label="Đang tải ưu đãi TryVibe Fashion Store"
    >
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        <div className="h-4 w-44 animate-pulse rounded-none bg-[#EEEEEE]" />
        <div className="mt-3 border-b border-[#EEEEEE] pb-7">
          <div className="h-3 w-52 animate-pulse rounded-none bg-[#EEEEEE]" />
          <div className="mt-3 h-10 w-96 max-w-full animate-pulse rounded-none bg-[#EEEEEE]" />
          <div className="mt-3 h-4 w-[520px] max-w-full animate-pulse rounded-none bg-[#EEEEEE]" />
        </div>

        <div className="mt-8 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={`promo-skeleton-${idx}`} className="flex flex-col">
              <div className="aspect-[3/4] w-full animate-pulse rounded-none bg-[#F5F5F5]" />
              <div className="mt-3 space-y-2">
                <div className="h-4 w-4/5 animate-pulse rounded-none bg-[#EEEEEE]" />
                <div className="h-4 w-24 animate-pulse rounded-none bg-[#EEEEEE]" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
