import Link from 'next/link';

const MENS_FIT_AND_CATEGORY_SPECS = [
  {
    line: 'Áo Thun, Polo & Tank Top',
    fabric: 'Cotton Compact 230–250 GSM / Coolmax thoáng khí, bo cổ chống dão',
    fitAndSize: 'F1 Athletic → F5 Boxy (S–XXL)',
    warranty: '365 ngày đường may',
    exchange: 'Đổi hàng 14 ngày*',
  },
  {
    line: 'Áo Sơ Mi & Áo Khoác Nam',
    fabric: 'Bamboo Oxford chống nhăn / Dù trượt nước & chống tia UV',
    fitAndSize: 'F2 Slim · F3 Regular · F4 Loose (S–XXL)',
    warranty: '365 ngày khuy & khóa',
    exchange: 'Đổi hàng 14 ngày*',
  },
  {
    line: 'Quần Jeans, Quần Tây & Kaki',
    fabric: 'Denim co giãn 4 chiều & Twill đứng ly, khóa kéo YKK chịu lực',
    fitAndSize: 'F2 Slim · F3 Straight · F5 Baggy (29–36)',
    warranty: '365 ngày khóa & đỉa',
    exchange: 'Đổi hàng 14 ngày*',
  },
  {
    line: 'Giày Loafer, Sneaker & Dép',
    fabric: 'Da Microfiber & đế EVA / đế trấu êm nhẹ theo chiều dài bàn chân',
    fitAndSize: 'Giày EU 39–45 · Dép đôi 40-41..44-45',
    warranty: '365 ngày keo & chỉ đế',
    exchange: 'Đổi size 14 ngày*',
  },
  {
    line: 'Nước Hoa Nam EDP No.01–No.10',
    fabric: 'Nồng độ Eau De Parfum lưu hương 8–12h (Gỗ, Cam Bergamot, Hổ phách)',
    fitAndSize: 'Chai bỏ túi 8ML · Chai tiêu chuẩn 50ML',
    warranty: 'Không áp dụng',
    exchange: 'Không đổi trả (niêm phong)',
  },
  {
    line: 'Balo, Ví RFID, Boxer & Tất Vớ',
    fabric: 'Vải trượt nước, da lót màng RFID, sợi tre kháng khuẩn Combo 3/5',
    fitAndSize: 'Free Size · Boxer S–XXL · Combo 3 / 5',
    warranty: '365 ngày (Balo/Ví/Dây nịt)',
    exchange: 'Không đổi trả Tất & Boxer',
  },
] as const;

const MANIFESTO_FAQS = [
  {
    question: 'HỆ PHOM NAM F1–F5, SIZE QUẦN 29–36 & GIÀY 39–45 CHỌN NHƯ THẾ NÀO?',
    answer:
      'TryVibe chuẩn hóa 5 cấp độ rộng cho nam giới Việt: F1 Ôm thể thao (Athletic), F2 Vừa tôn dáng (Slim), F3 Suông tiêu chuẩn (Regular), F4 Rộng thoải mái (Loose) và F5 Rộng thùng thình (Boxy/Baggy). Quần Jeans/Tây tính theo vòng lưng 29–36 và Giày/Dép quy đổi trực tiếp từ chiều dài bàn chân 24.0–28.5 cm sang size 39–45.',
  },
  {
    question: 'THẺ VIP 2 TRỤC (CHIẾT KHẤU 5%–15%) & FREESHIP TỪ 50.000Đ ÁP DỤNG RA SAO?',
    answer:
      'Chi tiêu tích lũy trọn đời mở khóa mức giảm VIP tức thì từ 5% đến 15% (+1% cho mỗi 1.000.000₫) trên các sản phẩm nguyên giá / giảm mặc định -5% tại cả Website và Cửa hàng (không cộng dồn trên hàng Mở Bán -20%, Flash Sale hay Outlet -30%..-63%). Mọi đơn online đạt tối thiểu 50.000₫ đều được Miễn phí vận chuyển 100% toàn quốc.',
  },
  {
    question: 'QUY TẮC BẢO HÀNH 365 NGÀY & ĐỔI HÀNG 14 NGÀY THEO TỪNG DANH MỤC?',
    answer:
      'Trang phục, giày dép, balo, ví và thắt lưng được bảo hành 365 ngày và đổi hàng trong 14 ngày (sản phẩm khuyến mãi sâu từ 20% hỗ trợ đổi size trên cùng mã/màu). Vì lý do vệ sinh và niêm phong, Nước hoa, Quần lót Boxer và Tất vớ không áp dụng đổi trả; Nước hoa & Đồ lót không áp dụng bảo hành 365 ngày.',
  },
] as const;

export function YaMeEditorialManifesto() {
  const eyebrowText =
    'TRYVIBE MEN · HỆ PHOM F1–F5 · VIP 5–15% · FREESHIP TỪ 50.000Đ'.normalize('NFC');
  const headingText =
    'Tủ Đồ Nam Giới Chuẩn Phom Việt — Bền Bỉ Từ Sợi Vải Đến Giày Dép, Nước Hoa & Phụ Kiện'.normalize(
      'NFC',
    );

  return (
    <article
      id="yame-home-article"
      data-testid="yame-editorial-manifesto"
      data-nav-theme="light"
      aria-labelledby="yame-manifesto-heading"
      className="mt-16 border-t border-[#EEEEEE] bg-[#FDFCFA] px-6 py-14 text-[#202020]"
    >
      <div className="mx-auto max-w-[960px]">
        <p className="inline-flex items-center gap-2.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-[#202020]">
          <span
            aria-hidden="true"
            className="inline-block h-2 w-2 rounded-full bg-[#FBB118]"
          />
          <span>{eyebrowText}</span>
        </p>

        <h2
          id="yame-manifesto-heading"
          className="mt-4 font-[family-name:var(--yame-serif,Georgia,serif)] text-[clamp(30px,4.2vw,46px)] leading-[1.15] font-normal text-[#000000]"
        >
          {headingText}
        </h2>

        <p className="mt-4 text-[15px] leading-[1.7] text-[#454A4C]">
          TryVibe xây dựng hệ sinh thái thời trang &amp; phụ kiện nam toàn diện: từ áo thun, sơ mi chống nhăn, quần Jeans 29–36 đến giày dép 39–45, nước hoa EDP No.01–No.10 và balo/ví RFID — minh bạch giá gốc kết thúc bằng ...7.000₫, ưu đãi mở bán mới -20% và tích lũy VIP 5%–15% trọn đời.
        </p>

        <blockquote className="mt-7 rounded-none border-l-[3px] border-[#FBB118] bg-[#F1F0EC] px-6 py-4 text-[15px] leading-[1.65] text-[#202020]">
          “Mặc bền · Mặc mềm · Không lỗi mốt: chọn chuẩn ngay lần đầu với hệ phom F1–F5, kiểm kho cửa hàng gần nhất, giữ đồ 0₫ tại shop và nhận 100% Freeship toàn quốc cho mọi đơn từ 50.000₫.”
        </blockquote>

        {/* Men's F1-F5, Waist 29-36, Shoes 39-45 & Policy Table (6 fixed design rows <= 8) */}
        <div className="mt-8 overflow-x-auto w-full rounded-none border border-[#EEEEEE] bg-[#FFFFFF]">
          <table className="w-full border-collapse text-left text-[13px] text-[#202020]">
            <thead>
              <tr className="border-b border-[#EEEEEE] bg-[#F5F5F5] text-[11px] font-semibold uppercase tracking-[0.08em] text-[#202020]">
                <th scope="col" className="px-4 py-3 whitespace-nowrap">
                  Nhóm sản phẩm Nam
                </th>
                <th scope="col" className="px-4 py-3 whitespace-nowrap">
                  Cấu trúc chất liệu
                </th>
                <th scope="col" className="px-4 py-3 whitespace-nowrap tabular-nums">
                  Hệ phom &amp; Thang size
                </th>
                <th scope="col" className="px-4 py-3 whitespace-nowrap tabular-nums">
                  Bảo hành
                </th>
                <th scope="col" className="px-4 py-3 whitespace-nowrap tabular-nums">
                  Đổi hàng
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EEEEEE]">
              {MENS_FIT_AND_CATEGORY_SPECS.map((row) => (
                <tr key={row.line} className="hover:bg-[#FCFCFC]">
                  <td className="px-4 py-3 font-medium text-[#111111] whitespace-nowrap">
                    {row.line}
                  </td>
                  <td
                    title={row.fabric}
                    className="max-w-[260px] truncate px-4 py-3 text-[#454A4C]"
                  >
                    {row.fabric}
                  </td>
                  <td className="px-4 py-3 text-[#202020] whitespace-nowrap tabular-nums">
                    {row.fitAndSize}
                  </td>
                  <td className="px-4 py-3 font-medium text-[#111111] whitespace-nowrap tabular-nums">
                    {row.warranty}
                  </td>
                  <td className="px-4 py-3 text-[#454A4C] whitespace-nowrap tabular-nums">
                    {row.exchange}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-8 flex flex-wrap items-center gap-3">
          <Link
            href="/phoi-do"
            className="inline-flex h-[47px] items-center justify-center rounded-none bg-[#1C2024] px-7 text-[12px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] whitespace-nowrap transition-colors hover:bg-[#000000]"
          >
            Xưởng phối đồ Nam Studio →
          </Link>
          <Link
            href="/vip"
            className="inline-flex h-[47px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-7 text-[12px] font-semibold uppercase tracking-[0.1em] text-[#202020] whitespace-nowrap transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
          >
            Đặc quyền Thẻ VIP 5%–15% →
          </Link>
          <Link
            href="/cua-hang"
            className="inline-flex h-[47px] items-center justify-center rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-6 text-[12px] font-semibold uppercase tracking-[0.1em] text-[#202020] whitespace-nowrap transition-colors hover:border-[#000000]"
          >
            Hệ thống Cửa hàng O2O →
          </Link>
        </div>

        <div className="mt-10 divide-y divide-[#EEEEEE] border-y border-[#EEEEEE]">
          {MANIFESTO_FAQS.map((faq) => (
            <details key={faq.question} className="group py-4">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-[12px] sm:text-[13px] font-semibold uppercase tracking-[0.05em] text-[#202020] [&::-webkit-details-marker]:hidden">
                <span>{faq.question}</span>
                <span
                  aria-hidden="true"
                  className="shrink-0 font-mono text-base leading-none text-[#666666] transition-transform duration-200 group-open:rotate-45"
                >
                  +
                </span>
              </summary>
              <p className="mt-3 pr-6 text-[14px] leading-[1.65] text-[#454A4C]">
                {faq.answer}
              </p>
            </details>
          ))}
        </div>
      </div>
    </article>
  );
}
