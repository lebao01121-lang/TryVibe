# Quy Tắc Bắt Buộc Về Giao Diện Tiếng Việt Bán Lẻ & 100% Ảnh Sản Phẩm Thật Từ CSDL (TryVibe)

Quy tắc này áp dụng bắt buộc cho **mọi tính năng mới, chỉnh sửa UI và kiểm định tự động** trên cả hai cổng giao diện của nền tảng TryVibe:
- **Storefront Bán Lẻ** (`apps/storefront`, cổng `:3000`)
- **Admin Portal Quản Trị** (`apps/admin-portal`, cổng `:3001`)

---

## 1. 100% Tiếng Việt Bán Lẻ Tự Nhiên Cho Khách Hàng & Nhân Viên Cửa Hàng

- **Toàn bộ văn bản hiển thị ra màn hình** — bao gồm tiêu đề trang, tiêu đề cột bảng (`<th>`), nhãn ô nhập (`<label>`), gợi ý nhập (`placeholder`), nút thao tác, huy hiệu trạng thái (status badges), màn hình trống (empty states), thông báo nổi (toasts) và chú thích rê chuột (`title` / tooltip) — **bắt buộc viết bằng tiếng Việt bán lẻ tự nhiên**, dễ hiểu ngay lần đầu đọc đối với khách mua sắm và nhân viên vận hành shop.
- **Chuẩn hóa toàn bộ mã trạng thái sang tiếng Việt**:
  - Trạng thái kệ hàng: `PUBLISHED` → `Đang bán` / `Đang hiển thị`, `DRAFT` → `Bản nháp`, `SCHEDULED` → `Đã lên lịch`, `ENDED` / `EXPIRED` → `Đã kết thúc`, `PAUSED` → `Tạm dừng`, `ARCHIVED` → `Lưu trữ`.
  - Tồn kho & đơn hàng: `IN_STOCK` → `Còn hàng`, `LOW_STOCK` → `Sắp hết`, `OUT_OF_STOCK` → `Tạm hết hàng`, `NHAP_AI` → `Đề xuất tự động chờ duyệt`.
  - Hạ tầng & hệ thống: `UP` → `Hoạt động tốt`, `DEGRADED` → `Phản hồi chậm`, `DOWN` → `Ngưng kết nối`.
  - Mã kho nội bộ (`CENTRAL_WH`, `HN_ATELIER`, `HCM_SHOWROOM`) khi hiển thị cho nhân viên phải kèm tên tiếng Việt thân thiện (`Kho Trung Tâm Miền Bắc`, `Cửa hàng Flagship Hà Nội`, `Cửa hàng Thảo Điền TP.HCM`).

---

## 2. Tuyệt Đối Cấm Rò Rỉ Tên Biến, Gói Nội Bộ, Hạ Tầng & Đường Dẫn API Thô

1. **Cấm in tên biến `camelCase` / `snake_case` hoặc tên bảng SQL lên nhãn UI**:
   - Tuyệt đối không hiển thị các hậu tố kỹ thuật trong ngoặc như `(packQty)`, `(volumeMl)`, `(warrantyPolicy)`, `(exchangePolicy)`, `(outfitSlot)`, `(genderAffinity)`, `(costPriceVnd)`, `(isTryonEnabled)`, `(fabricCompositionVi)`, `(openingHoursVi)`, `(streetAddress)`, `(isPublicShowroom)`, `(tagsIntact)`, `(unwashed)`, `(noStainsOrOdor)`, hoặc tên trường/bảng như `model_outfit_combos`, `frontImageUrl`, `pinXPct`, `pinYPct`.
2. **Cấm lộ định danh gói mã nguồn, bucket lưu trữ & thuật ngữ hạ tầng nội bộ**:
   - Không hiển thị `@atelier/contracts`, `atelier-assets`, `MinIO`, `BFF Live`, `2FA VERIFIED`, `Payload`, `Embedding`, `Chunks` trên giao diện vận hành bán lẻ.
3. **Cấm in đường dẫn REST API thô trên tiêu đề / nhãn**:
   - Không dùng chuỗi `GET / POST / PUT / PATCH / DELETE /api/v1/...` làm eyebrow hoặc mô tả trong modal, drawer hay bảng dữ liệu dành cho nhân viên cửa hàng.

---

## 3. 100% Ảnh Sản Phẩm Thật Từ PostgreSQL 16 (`:5432`) & Kho Lưu Trữ Dự Án

- **Mọi danh sách và thẻ hiển thị sản phẩm / biến thể SKU** — gồm kệ sản phẩm Storefront (`:3000`), danh mục sản phẩm Admin, đơn giao Online, bán tại quầy (POS), lịch giữ đồ cửa hàng (O2O), vận đơn xuất kho, phiếu đổi trả / bảo hành (RMA), kiểm kệ & nhập hàng xưởng, duyệt đánh giá sao, chiến dịch Flash Sale và bảng xếp hạng báo cáo doanh thu — **bắt buộc hiển thị ảnh sản phẩm thật** truy xuất từ CSDL PostgreSQL và kho lưu trữ đối tượng của dự án (chuẩn hóa qua `normalizeAdminMediaUrl` / `<SkuVisualCell>`).
- Khi bản nháp chưa được tải ảnh lên, hiển thị khung trạng thái trung thực bằng tiếng Việt (`Chưa tải ảnh` hoặc biểu tượng phác thảo trang phục tối giản).
- **Nghiêm cấm tuyệt đối** nhúng URL ảnh demo hoặc placeholder từ tên miền bên ngoài trong mã nguồn UI:
  - `images.unsplash.com`
  - `picsum.photos`
  - `placehold.co`
  - `via.placeholder.com`
  - `pravatar.cc`

---

## 4. Danh Mục Danh Từ Riêng & Ký Hiệu Chuyên Ngành Được Phép Giữ Nguyên

Các thuật ngữ chuẩn hóa sau được phép giữ nguyên để đảm bảo chính xác nghiệp vụ thời trang & thanh toán tại Việt Nam:
- **Thương hiệu & đối tác**: `TryVibe`, `VietQR`, `SePay`, `Zalo`, `Shopee`, `TikTok Shop`, `Facebook`, `Instagram`, `Google`, `GHN`, `GHTK`, `Viettel Post`, `AhaMove`.
- **Kích cỡ trang phục chuẩn**: `XXS`, `XS`, `S`, `M`, `L`, `XL`, `XXL`, `2XL`, `3XL`, `FREESIZE`.
- **Đơn vị đo lường & tiền tệ**: `VND`, `₫`, `cm`, `mm`, `kg`, `g`, `ml`, `gsm`, `%`.
- **Viết tắt phổ thông ngành bán lẻ**: `SKU`, `POS`, `O2O`, `COD`, `VAT`, `VIP`, `KOL`, `AI`, `3D`, `QR`, `PDF`, `CSV`, `XML`.

---

## 5. Cổng Kiểm Định Tự Động (`pnpm run verify:ui`)

Mọi thay đổi giao diện trên `apps/admin-portal` và `apps/storefront` bắt buộc vượt qua cổng kiểm định tĩnh `scripts/verify-ui-atelier.mjs` (`pnpm run verify:ui`):
1. `0` nhãn JSX rò rỉ tên biến kỹ thuật trong ngoặc hoặc `@atelier/contracts`.
2. `0` URL ảnh demo/placeholder ngoại lai (`unsplash`, `picsum`, `placehold.co`, `via.placeholder.com`, `pravatar.cc`).
3. Kết hợp đầy đủ với quy tắc phân trang `.agent/rules/pagination-and-tables.md` và vệ sinh tệp `.agent/rules/auto-prune-unused-files.md`.

