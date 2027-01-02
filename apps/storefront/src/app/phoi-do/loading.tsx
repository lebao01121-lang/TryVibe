export default function StylingStudioLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] pb-10 text-[#202020]"
      aria-busy="true"
      aria-label="Đang khởi tạo studio thiết kế và phối đồ"
    >
      <div className="border-b border-[#EEEEEE] bg-[#FFFFFF] px-5 py-5 lg:px-10">
        <div className="mx-auto max-w-[1400px] space-y-2.5">
          <div className="h-3.5 w-44 animate-pulse rounded-none bg-[#E5E5E3]" />
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="h-9 w-96 max-w-full animate-pulse rounded-none bg-[#E5E5E3]" />
            <div className="flex gap-2.5">
              <div className="h-[42px] w-36 animate-pulse rounded-none border border-[#CCCCCC] bg-[#FFFFFF]" />
              <div className="h-[42px] w-36 animate-pulse rounded-none bg-[#1C2024]/20" />
            </div>
          </div>
        </div>
      </div>

      <div className="mx-auto mt-6 flex min-h-[640px] max-w-[1400px] flex-col gap-5 px-5 lg:flex-row lg:px-10">
        {/* Left wardrobe rail skeleton */}
        <aside className="hidden w-80 shrink-0 flex-col gap-4 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4 lg:flex">
          <div className="flex items-center justify-between">
            <div className="h-4 w-32 animate-pulse rounded-none bg-[#E5E5E3]" />
            <div className="h-6 w-16 animate-pulse rounded-none bg-[#F4F4F4]" />
          </div>
          <div className="h-10 w-full animate-pulse rounded-none border border-[#E5E5E3] bg-[#FCFCFC]" />
          <div className="grid flex-1 grid-cols-2 gap-3 overflow-hidden">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={`studio-wardrobe-card-${idx}`}
                className="flex flex-col rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-2"
              >
                <div className="aspect-[3/4] w-full animate-pulse rounded-none bg-[#F4F4F4]" />
                <div className="mt-2 h-3 w-4/5 animate-pulse rounded-none bg-[#E5E5E3]" />
                <div className="mt-1.5 h-2.5 w-1/2 animate-pulse rounded-none bg-[#F4F4F4]" />
              </div>
            ))}
          </div>
        </aside>

        {/* Center model stage skeleton */}
        <section className="flex flex-1 flex-col items-center justify-between rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5">
          <div className="flex w-full items-center justify-between gap-2 border-b border-[#EEEEEE] pb-3">
            <div className="h-5 w-48 animate-pulse rounded-none bg-[#E5E5E3]" />
            <div className="h-7 w-36 animate-pulse rounded-none bg-[#F4F4F4]" />
          </div>
          <div className="my-6 flex flex-col items-center gap-4">
            <div className="aspect-[3/4] h-[380px] animate-pulse rounded-none bg-[#F4F4F4] sm:h-[440px]" />
            <div className="h-9 w-52 animate-pulse rounded-none border border-[#CCCCCC] bg-[#FFFFFF]" />
          </div>
          <div className="flex items-center gap-2 border-t border-[#EEEEEE] pt-3">
            <div className="h-9 w-28 animate-pulse rounded-none bg-[#F4F4F4]" />
            <div className="h-9 w-28 animate-pulse rounded-none bg-[#1C2024]/20" />
            <div className="h-9 w-28 animate-pulse rounded-none bg-[#F4F4F4]" />
          </div>
        </section>

        {/* Right outfit summary dock skeleton */}
        <aside className="hidden w-80 shrink-0 flex-col justify-between gap-4 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4 xl:flex">
          <div className="space-y-3">
            <div className="h-4 w-36 animate-pulse rounded-none bg-[#E5E5E3]" />
            {Array.from({ length: 4 }).map((_, idx) => (
              <div
                key={`studio-slot-${idx}`}
                className="flex items-center gap-3 rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-2.5"
              >
                <div className="h-14 w-11 shrink-0 animate-pulse rounded-none bg-[#F4F4F4]" />
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-3/4 animate-pulse rounded-none bg-[#E5E5E3]" />
                  <div className="h-2.5 w-1/2 animate-pulse rounded-none bg-[#F4F4F4]" />
                </div>
              </div>
            ))}
          </div>
          <div className="space-y-3 rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-4">
            <div className="flex items-center justify-between">
              <div className="h-3 w-20 animate-pulse rounded-none bg-[#E5E5E3]" />
              <div className="h-5 w-28 animate-pulse rounded-none bg-[#E5E5E3]" />
            </div>
            <div className="h-[47px] w-full animate-pulse rounded-none bg-[#1C2024]/20" />
          </div>
        </aside>
      </div>
    </div>
  );
}
