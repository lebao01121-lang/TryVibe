export default function StorefrontLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FFFFFF] text-[#111111]"
      aria-busy="true"
      aria-label="Đang tải không gian mua sắm TryVibe Fashion Store"
    >
      {/* Hero viewport reservation (zero CLS) */}
      <div className="relative flex h-[72svh] min-h-[520px] flex-col justify-end overflow-hidden bg-[#F6F6F5] px-6 pb-16 sm:px-14 border-b border-[#E5E5E3]">
        <div className="relative z-10 max-w-2xl space-y-4">
          <div className="h-3 w-40 animate-pulse rounded bg-[#E5E5E3]" />
          <div className="h-12 w-3/4 animate-pulse rounded-lg bg-[#E5E5E3] sm:h-16" />
          <div className="h-4 w-full max-w-lg animate-pulse rounded bg-[#E5E5E3]" />
          <div className="flex items-center gap-3 pt-2">
            <div className="h-11 w-44 animate-pulse rounded-lg bg-[#111111]/15" />
            <div className="h-11 w-36 animate-pulse rounded-lg bg-[#E5E5E3]" />
          </div>
        </div>
      </div>

      {/* Minimalist Retail 4-column product grid skeleton (aspect-[3/4]) */}
      <div className="mx-auto max-w-7xl px-6 py-14 lg:px-10">
        <div className="mb-8 flex items-end justify-between gap-4">
          <div className="space-y-2.5">
            <div className="h-3 w-36 animate-pulse rounded bg-[#E5E5E3]" />
            <div className="h-8 w-64 animate-pulse rounded-lg bg-[#E5E5E3]" />
          </div>
          <div className="hidden h-9 w-32 animate-pulse rounded-lg bg-[#F6F6F5] sm:block" />
        </div>

        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div
              key={`loading-card-${idx}`}
              className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-3"
            >
              <div className="aspect-[3/4] w-full animate-pulse rounded-lg bg-[#F6F6F5]" />
              <div className="mt-3.5 space-y-2 px-0.5">
                <div className="h-2.5 w-20 animate-pulse rounded bg-[#E5E5E3]" />
                <div className="h-5 w-4/5 animate-pulse rounded bg-[#E5E5E3]" />
                <div className="flex items-center justify-between pt-1.5">
                  <div className="flex gap-1.5">
                    <span className="h-3.5 w-3.5 animate-pulse rounded-full bg-[#E5E5E3]" />
                    <span className="h-3.5 w-3.5 animate-pulse rounded-full bg-[#E5E5E3]" />
                  </div>
                  <div className="h-4 w-20 animate-pulse rounded bg-[#E5E5E3]" />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
