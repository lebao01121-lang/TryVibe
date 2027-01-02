export default function CartLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] pt-20 pb-20 text-[#202020]"
      aria-busy="true"
      aria-label="Đang tải giỏ hàng của bạn"
    >
      <div className="mx-auto max-w-[1200px] px-5 py-10 lg:px-[50px]">
        <div className="mb-6 flex items-baseline justify-between border-b border-[#E5E5E3] pb-5">
          <div className="h-9 w-64 animate-pulse rounded-none bg-[#E5E5E3]" />
          <div className="h-4 w-32 animate-pulse rounded-none bg-[#E5E5E3]" />
        </div>

        <div className="mb-6 h-14 w-full animate-pulse rounded-none border border-[#E5E5E3] bg-[#F6F6F5]" />

        <div className="border border-[#E5E5E3] bg-[#FFFFFF]">
          <div className="grid grid-cols-12 border-b border-[#E5E5E3] px-5 py-3.5">
            <div className="col-span-7 h-3 w-24 animate-pulse rounded-none bg-[#E5E5E3]" />
            <div className="col-span-3 h-3 w-20 animate-pulse rounded-none bg-[#E5E5E3]" />
            <div className="col-span-2 ml-auto h-3 w-12 animate-pulse rounded-none bg-[#E5E5E3]" />
          </div>
          {Array.from({ length: 3 }).map((_, idx) => (
            <div
              key={`cart-row-${idx}`}
              className="grid grid-cols-12 items-center gap-4 border-b border-[#EEEEEE] px-5 py-5 last:border-b-0"
            >
              <div className="col-span-7 flex items-start gap-4">
                <div className="aspect-[3/4] w-[84px] shrink-0 animate-pulse rounded-none bg-[#F4F4F4]" />
                <div className="flex-1 space-y-2.5 pt-1">
                  <div className="h-4 w-3/4 animate-pulse rounded-none bg-[#E5E5E3]" />
                  <div className="h-3.5 w-24 animate-pulse rounded-none bg-[#F4F4F4]" />
                  <div className="h-3.5 w-36 animate-pulse rounded-none bg-[#F4F4F4]" />
                </div>
              </div>
              <div className="col-span-3">
                <div className="h-[44px] w-[132px] animate-pulse rounded-none border border-[#E5E5E3] bg-[#F6F6F5]" />
              </div>
              <div className="col-span-2 flex justify-end">
                <div className="h-5 w-24 animate-pulse rounded-none bg-[#E5E5E3]" />
              </div>
            </div>
          ))}
        </div>

        <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="h-24 animate-pulse rounded-none border border-[#E5E5E3] bg-[#FFFFFF] lg:col-span-7" />
          <div className="space-y-4 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 lg:col-span-5">
            <div className="flex justify-between">
              <div className="h-5 w-40 animate-pulse rounded-none bg-[#E5E5E3]" />
              <div className="h-6 w-28 animate-pulse rounded-none bg-[#E5E5E3]" />
            </div>
            <div className="h-4 w-full animate-pulse rounded-none bg-[#F4F4F4]" />
            <div className="h-[47px] w-full animate-pulse rounded-none bg-[#1C2024]/20" />
          </div>
        </div>
      </div>
    </div>
  );
}
