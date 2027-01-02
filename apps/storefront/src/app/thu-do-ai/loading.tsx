export default function VirtualTryOnLoading() {
  return (
    <div
      className="min-h-[100svh] bg-[#FCFCFC] pb-16 text-[#202020]"
      aria-busy="true"
      aria-label="Đang mở phòng thử đồ 3D riêng tư"
    >
      <div className="border-b border-[#EEEEEE] bg-[#FFFFFF] px-5 py-4 lg:px-10">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-4">
          <div className="h-4 w-56 animate-pulse rounded-none bg-[#E5E5E3]" />
          <div className="flex gap-2">
            <div className="h-[36px] w-28 animate-pulse rounded-none border border-[#CCCCCC] bg-[#FFFFFF]" />
            <div className="h-[36px] w-28 animate-pulse rounded-none bg-[#1C2024]/20" />
          </div>
        </div>
      </div>

      <div className="mx-auto mt-6 max-w-[1400px] px-5 lg:px-10">
        <div className="grid gap-6 lg:grid-cols-12">
          <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 lg:col-span-7">
            <div className="flex aspect-[3/4] max-h-[68svh] w-full flex-col items-center justify-center rounded-none bg-[#F4F4F4]">
              <div className="h-12 w-12 animate-pulse rounded-none border border-[#1C2024]/30 bg-[#FFFFFF]" />
              <div className="mt-4 h-3.5 w-48 animate-pulse rounded-none bg-[#E5E5E3]" />
            </div>
          </div>

          <div className="flex flex-col justify-between gap-5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 lg:col-span-5">
            <div className="space-y-4">
              <div className="h-4 w-40 animate-pulse rounded-none bg-[#E5E5E3]" />
              <div className="grid grid-cols-2 gap-3">
                {Array.from({ length: 4 }).map((_, idx) => (
                  <div
                    key={`tryon-garment-${idx}`}
                    className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-2.5"
                  >
                    <div className="aspect-[3/4] w-full animate-pulse rounded-none bg-[#F4F4F4]" />
                    <div className="mt-2.5 h-3 w-4/5 animate-pulse rounded-none bg-[#E5E5E3]" />
                  </div>
                ))}
              </div>
            </div>
            <div className="h-[47px] w-full animate-pulse rounded-none bg-[#1C2024]/20" />
          </div>
        </div>
      </div>
    </div>
  );
}
