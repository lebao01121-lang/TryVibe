export default function CollectionLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] text-[#202020]"
      aria-busy="true"
      aria-label="Đang tải bộ sưu tập TryVibe Fashion Store"
    >
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        {/* Left-aligned breadcrumb + Classical Serif H1 skeleton */}
        <div className="h-4 w-36 animate-pulse rounded-none bg-[#EEEEEE]" />
        <div className="mt-3 mb-6 flex flex-col justify-between gap-4 md:flex-row md:items-end">
          <div className="h-10 w-72 max-w-full animate-pulse rounded-none bg-[#EEEEEE]" />
          <div className="h-[45px] w-full max-w-[440px] animate-pulse rounded-none border border-[#E5E5E5] bg-[#FFFFFF]" />
        </div>

        {/* YaMe Horizontal Filter & Sort Bar skeleton */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-y border-[#EEEEEE] py-3.5">
          <div className="flex flex-wrap items-center gap-4">
            {Array.from({ length: 5 }).map((_, idx) => (
              <div
                key={`collection-facet-${idx}`}
                className="h-5 w-20 animate-pulse rounded-none bg-[#EEEEEE]"
              />
            ))}
          </div>
          <div className="h-5 w-44 animate-pulse rounded-none bg-[#EEEEEE]" />
        </div>

        {/* 3-column YaMe gallery product grid (aspect-[3/4] zero CLS) */}
        <div className="mt-7 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={`collection-card-${idx}`} className="flex flex-col">
              <div className="aspect-[3/4] w-full animate-pulse rounded-none bg-[#F5F5F5]" />
              <div className="mt-3 space-y-2">
                <div className="flex gap-1.5">
                  <span className="h-3.5 w-3.5 rounded-full bg-[#EEEEEE]" />
                  <span className="h-3.5 w-3.5 rounded-full bg-[#EEEEEE]" />
                </div>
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
