export default function AdminPortalLoading() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Đang tải cổng quản trị TryVibe Fashion Store"
      className="flex min-h-screen w-full bg-[#F6F6F7] text-[#111111]"
    >
      {/* Modern Retail Dark Sidebar Rail Skeleton */}
      <aside
        aria-hidden="true"
        className="hidden w-[248px] shrink-0 flex-col border-r border-white/10 bg-[#111214] text-[#F4F4F5] lg:flex"
      >
        <div className="flex h-15 items-center gap-2.5 border-b border-white/10 px-4">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-sm font-bold tracking-tight text-[#111214]">
            TV
          </span>
          <div className="min-w-0 space-y-1.5">
            <div className="h-3.5 w-24 animate-pulse rounded bg-white/20" />
            <div className="h-2 w-32 animate-pulse rounded bg-white/12" />
          </div>
        </div>

        <div className="flex-1 space-y-5 px-3 py-5">
          {[4, 5, 4].map((count, groupIdx) => (
            <div key={groupIdx} className="space-y-2">
              <div className="mx-2 h-2.5 w-24 animate-pulse rounded bg-white/15" />
              <div className="space-y-1.5">
                {Array.from({ length: count }).map((_, itemIdx) => (
                  <div
                    key={itemIdx}
                    className="flex items-center gap-2.5 rounded-lg px-3 py-2"
                  >
                    <div className="h-4 w-4 shrink-0 animate-pulse rounded bg-white/15" />
                    <div
                      className="h-3 animate-pulse rounded bg-white/10"
                      style={{ width: `${62 + ((groupIdx * 11 + itemIdx * 9) % 28)}%` }}
                    />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </aside>

      {/* Right Main Column Skeleton */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          aria-hidden="true"
          className="flex h-15 items-center justify-between gap-4 border-b border-[#E5E5E3] bg-[#FFFFFF]/95 px-5"
        >
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="h-4 w-40 animate-pulse rounded bg-[#E5E5E3]" />
              <div className="h-5 w-28 animate-pulse rounded-full bg-emerald-600/12" />
            </div>
            <div className="h-2.5 w-60 animate-pulse rounded bg-[#E5E5E3]" />
          </div>

          <div className="flex items-center gap-2">
            <div className="hidden h-8 w-24 animate-pulse rounded-lg bg-[#F6F6F5] sm:block" />
            <div className="h-8 w-24 animate-pulse rounded-lg bg-[#F6F6F5]" />
            <div className="h-8 w-8 animate-pulse rounded-lg bg-[#F6F6F5]" />
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 space-y-5 px-4 py-6 sm:px-6 lg:px-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1.5">
              <p className="ledger-eyebrow text-[#666660]">
                TryVibe Fashion Store · Điều hành bán lẻ
              </p>
              <div className="h-7 w-60 animate-pulse rounded-lg bg-[#E5E5E3]" />
            </div>
            <div className="inline-flex items-center gap-2 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-1.5 text-xs text-[#666660]">
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-[#111111] border-t-transparent" />
              <span>Đang khởi tạo không gian quản trị...</span>
            </div>
          </div>

          <div
            aria-hidden="true"
            className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"
          >
            {Array.from({ length: 4 }).map((_, idx) => (
              <div
                key={idx}
                className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-4"
              >
                <div className="h-2.5 w-24 animate-pulse rounded bg-[#E5E5E3]" />
                <div className="mt-3 h-7 w-28 animate-pulse rounded bg-[#E5E5E3]" />
                <div className="mt-2.5 h-2.5 w-36 animate-pulse rounded bg-[#F6F6F5]" />
              </div>
            ))}
          </div>

          <div
            aria-hidden="true"
            className="overflow-hidden rounded-xl border border-[#E5E5E3] bg-[#FFFFFF]"
          >
            <div className="flex items-center justify-between gap-3 border-b border-[#E5E5E3] bg-[#F6F6F5] px-5 py-3.5">
              <div className="h-4 w-44 animate-pulse rounded bg-[#E5E5E3]" />
              <div className="flex gap-2">
                <div className="h-8 w-40 animate-pulse rounded-lg bg-[#E5E5E3]" />
                <div className="h-8 w-24 animate-pulse rounded-lg bg-[#E5E5E3]" />
              </div>
            </div>
            <div className="divide-y divide-[#E5E5E3] p-5">
              {Array.from({ length: 6 }).map((_, rowIdx) => (
                <div
                  key={rowIdx}
                  className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                >
                  <div className="h-3.5 w-28 animate-pulse rounded bg-[#E5E5E3]" />
                  <div className="h-3.5 w-44 animate-pulse rounded bg-[#F6F6F5]" />
                  <div className="h-5 w-20 animate-pulse rounded-full bg-[#F6F6F5]" />
                </div>
              ))}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
