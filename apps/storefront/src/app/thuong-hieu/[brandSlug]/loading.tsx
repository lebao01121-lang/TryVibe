export default function BrandVitrineLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] text-[#202020]"
      aria-busy="true"
      aria-label="Đang tải không gian thương hiệu"
    >
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        <div className="h-4 w-48 animate-pulse rounded-none bg-[#EEEEEE]" />

        {/* Sharp YaMe light brand header card skeleton */}
        <div className="mt-4 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 lg:p-10">
          <div className="grid items-center gap-8 lg:grid-cols-12">
            <div className="space-y-4 lg:col-span-7">
              <div className="h-5 w-40 animate-pulse rounded-none bg-[#EEEEEE]" />
              <div className="h-10 w-72 max-w-full animate-pulse rounded-none bg-[#EEEEEE]" />
              <div className="h-4 w-[460px] max-w-full animate-pulse rounded-none bg-[#EEEEEE]" />
              <div className="h-[45px] w-56 animate-pulse rounded-none bg-[#EEEEEE]" />
            </div>
            <div className="aspect-[4/5] w-full animate-pulse rounded-none bg-[#F5F5F5] lg:col-span-5" />
          </div>
        </div>

        {/* 3-column YaMe gallery skeleton */}
        <div className="mt-10 flex items-center justify-between border-b border-[#EEEEEE] pb-4">
          <div className="h-8 w-56 animate-pulse rounded-none bg-[#EEEEEE]" />
          <div className="h-5 w-32 animate-pulse rounded-none bg-[#EEEEEE]" />
        </div>
        <div className="mt-7 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={`brand-card-${idx}`} className="flex flex-col">
              <div className="aspect-[3/4] w-full animate-pulse rounded-none bg-[#F5F5F5]" />
              <div className="mt-3 space-y-2">
                <div className="h-3 w-20 animate-pulse rounded-none bg-[#EEEEEE]" />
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
