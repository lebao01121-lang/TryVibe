export default function OrdersLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] pt-20 pb-20 text-[#202020]"
      aria-busy="true"
      aria-label="Đang tải danh sách đơn hàng"
    >
      <div className="mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        <div className="mb-8 space-y-3 border-b border-[#E5E5E3] pb-6">
          <div className="atelier-skeleton h-3 w-36 rounded-none" />
          <div className="atelier-skeleton h-9 w-72 rounded-none" />
        </div>

        <div className="mb-6 flex flex-wrap gap-2">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div
              key={`order-tab-${idx}`}
              className="atelier-skeleton h-9 w-28 rounded-none"
            />
          ))}
        </div>

        <div className="space-y-4">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div
              key={`order-card-${idx}`}
              className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5"
            >
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-[#EEEEEE] pb-3">
                <div className="flex items-center gap-3">
                  <div className="atelier-skeleton h-4 w-36 rounded-none" />
                  <div className="atelier-skeleton h-6 w-24 rounded-none" />
                </div>
                <div className="atelier-skeleton h-5 w-32 rounded-none" />
              </div>
              <div className="flex items-center gap-4">
                <div className="atelier-skeleton aspect-[3/4] w-16 shrink-0 rounded-none bg-[#F4F4F4]" />
                <div className="flex-1 space-y-2">
                  <div className="atelier-skeleton h-4 w-2/3 rounded-none" />
                  <div className="atelier-skeleton h-3 w-1/3 rounded-none" />
                </div>
                <div className="atelier-skeleton hidden h-10 w-32 rounded-none sm:block" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
