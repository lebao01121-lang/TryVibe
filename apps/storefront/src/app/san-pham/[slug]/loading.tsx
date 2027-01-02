export default function ProductDetailLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] pt-20 pb-20 text-[#202020]"
      aria-busy="true"
      aria-label="Đang tải chi tiết sản phẩm"
    >
      <div className="mx-auto max-w-[1200px] px-5 py-6 lg:px-[50px]">
        {/* Breadcrumb */}
        <div className="mb-6 flex items-center gap-2">
          <div className="atelier-skeleton h-3.5 w-20 rounded-none" />
          <div className="atelier-skeleton h-3.5 w-28 rounded-none" />
          <div className="atelier-skeleton h-3.5 w-44 rounded-none" />
        </div>

        {/* Asymmetric 2-column YaMe PDP split */}
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-12 lg:gap-12">
          {/* Left: 5:6 Studio image frame + 84x84 square thumbnail strip */}
          <div className="space-y-3 lg:col-span-7">
            <div className="atelier-skeleton aspect-[5/6] w-full rounded-none bg-[#F4F4F4]" />
            <div className="flex gap-2.5 overflow-hidden">
              {Array.from({ length: 5 }).map((_, idx) => (
                <div
                  key={`pdp-thumb-${idx}`}
                  className="atelier-skeleton h-[84px] w-[84px] shrink-0 rounded-none bg-[#F4F4F4]"
                />
              ))}
            </div>
          </div>

          {/* Right: Sticky YaMe Buy Box skeleton */}
          <div className="space-y-5 lg:col-span-5">
            <div className="space-y-2.5">
              <div className="atelier-skeleton h-8 w-5/6 rounded-none" />
              <div className="flex items-center gap-3 pt-1">
                <div className="atelier-skeleton h-5 w-24 rounded-none" />
                <div className="atelier-skeleton h-6 w-32 rounded-none" />
                <div className="atelier-skeleton h-5 w-24 rounded-full" />
              </div>
              <div className="atelier-skeleton h-3.5 w-40 rounded-none" />
            </div>

            {/* Pill size selector skeleton */}
            <div className="space-y-2.5">
              <div className="atelier-skeleton h-3.5 w-24 rounded-none" />
              <div className="flex flex-wrap gap-2">
                {Array.from({ length: 5 }).map((_, idx) => (
                  <div
                    key={`pdp-size-${idx}`}
                    className="atelier-skeleton h-[38px] min-w-[52px] rounded-[40px] border border-[#CCCCCC]"
                  />
                ))}
              </div>
            </div>

            <div className="border-t border-[#202020]/[0.08]" />

            {/* O2O + Quantity + Add to cart skeleton */}
            <div className="space-y-3">
              <div className="h-[47px] w-full rounded-none border border-[#1C2024]/30 bg-[#FFFFFF]" />
              <div className="h-[47px] w-[142px] rounded-none border border-[#202020]/30 bg-[#FFFFFF]" />
              <div className="h-[47px] w-full rounded-none bg-[#1C2024]/20" />
            </div>

            {/* Circular color swatches skeleton */}
            <div className="space-y-2.5 pt-2">
              <div className="atelier-skeleton h-3.5 w-28 rounded-none" />
              <div className="flex gap-3">
                {Array.from({ length: 4 }).map((_, idx) => (
                  <div
                    key={`pdp-swatch-${idx}`}
                    className="atelier-skeleton h-[42px] w-[42px] rounded-full"
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
