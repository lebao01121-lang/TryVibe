---
trigger: always_on
description: Quy tắc bắt buộc về phân trang (pagination) và chống vỡ giao diện cho 100% bảng dữ liệu và danh sách dài trên Admin Portal (:3001) và Storefront (:3000) của TryVibe.
---

# Quy Tắc Bắt Buộc Về Phân Trang Bảng & Danh Sách (TryVibe)

Quy tắc này áp dụng bắt buộc cho **mọi tính năng mới và mọi chỉnh sửa UI** trên cả hai portal của TryVibe v9.0:
- **Admin Portal** (`apps/admin-portal`, port `:3001`)
- **Storefront** (`apps/storefront`, port `:3000`)

---

## 1. Bắt buộc phân trang 100% bảng dữ liệu & danh sách dài

- **Tuyệt đối không** render toàn bộ mảng dữ liệu lớn trực tiếp ra DOM bằng `.map(...)` không có phân trang, gây phình trang dọc vô tận, chậm trình duyệt hoặc vỡ layout.
- Mọi `<table>` và mọi danh sách/lưới mục động có khả năng vượt quá 10 phần tử đều **bắt buộc phải có phân trang**:
  - **Admin Portal (`:3001`)**: Tồn kho (Inventory theo SKU/kho, sổ cái biến động tồn kho/stock ledger, phiếu chuyển kho, cảnh báo tồn thấp, lô giá vốn FIFO/WAC), Đơn hàng (OMS/POS), Sản phẩm / Biến thể / SKU, Nhập hàng & Mua hàng (Nhà cung cấp, PO, GRN, RTV, Thanh toán), Hóa đơn điện tử & Biên lai / Thuế, Khách hàng & Loyalty, Marketing (Flash Sale, Voucher, KOL / Affiliate / UTM, Remarketing), Đánh giá (Reviews), Phiên Chatbot & RAG, Báo cáo BI, Nhật ký hệ thống / Outbox.
  - **Storefront (`:3000`)**: Bộ sưu tập / Catalog, Chiến dịch / Flash Sale, Kết quả tìm kiếm, Đánh giá sản phẩm (PDP Reviews), Hồ sơ & Tài khoản khách hàng (Lịch sử đơn hàng, Hóa đơn / Biên lai, Lịch sử điểm thưởng Loyalty, Lịch sử thử đồ AI / Lookbook cá nhân, Danh sách yêu thích Wishlist, Sổ địa chỉ, Thông báo), và mọi bảng tra cứu dữ liệu dài.
- **Ngoại lệ duy nhất**: Các danh sách tĩnh, hữu hạn nhỏ theo thiết kế (≤ 8 mục cố định như thanh điều hướng, bước checkout, hàng 3–5 thẻ KPI tổng quan, bảng quy đổi 4–6 kích cỡ S/M/L/XL).

---

## 2. Kích thước trang (Page Size) mặc định & tùy chọn

| Loại giao diện | Mặc định | Tùy chọn kích thước trang |
| :--- | :--- | :--- |
| **Bảng quản trị dày dữ liệu (Admin)** — Tồn kho, Đơn hàng, SKU, Log, Hóa đơn, Nhập kho, BI | `10` hoặc `20` dòng/trang (có thể dùng `15` cho bảng SKU dài) | Bắt buộc có `[10, 20, 50, 100]` (có thể thêm `15` nếu phù hợp) |
| **Lưới / danh sách thẻ sản phẩm Storefront** (grid 4 cột) | `12` hoặc `16` mục/trang (bội số của 4 cột) | `[12, 24, 48]` hoặc `[16, 32, 48]` |
| **Bảng / danh sách phụ** trong modal, drawer, tab con hoặc card lịch sử | `10` dòng/trang | `[10, 20, 50]` (hoặc `[5, 10, 20, 50]`) |

---

## 3. Chuẩn UX thanh phân trang (`PaginationBar`)

Mọi thanh phân trang trên dự án phải đảm bảo đầy đủ các thành phần sau:
1. **Thông tin phạm vi bản ghi rõ ràng**: Hiển thị theo chuẩn tiếng Việt `Hiển thị X–Y / tổng Z mục` (hoặc `dòng` / `sản phẩm` đúng ngữ cảnh). Khi `Z = 0`, hiển thị trạng thái rỗng hợp lệ (không bao giờ hiện `Hiển thị 1–0`).
2. **Nút điều hướng biên**: Nút **Trang trước** (`Trước`) và **Trang sau** (`Sau`), tự động `disabled` khi ở trang đầu (`page <= 1`) hoặc trang cuối (`page >= totalPages`), có `aria-label` đầy đủ.
3. **Danh sách số trang rút gọn**: Hiển thị nút chọn trang có dấu `…` (ellipsis) khi có nhiều trang (giữ trang đầu, trang cuối và cụm trang lân cận trang hiện tại) để thanh phân trang không bao giờ tràn hoặc vỡ dòng.
4. **Bộ chọn số dòng/trang**: Dropdown/selector đổi `pageSize` rõ ràng, giữ trạng thái ổn định.
5. **Đồng bộ thiết kế từng portal**: Tuân thủ đúng hệ màu, typography và phong cách hiện có của Admin Portal và Storefront (Storefront: nền kem `#FBF7EF`, chữ nâu đậm `#1C1410`, nhấn vàng đồng `#B08A4A` / `#8A672C`). Với danh sách/lưới dài trên Storefront, khuyến nghị cuộn mượt lên đầu danh sách khi đổi trang.

---

## 4. An toàn trạng thái phân trang (State Safety)

- **Bắt buộc tự động reset `page = 1`** ngay khi người dùng thay đổi bất kỳ điều kiện nào làm thay đổi tập kết quả:
  - Ô tìm kiếm (search query)
  - Bộ lọc (trạng thái, danh mục, kho hàng, khoảng thời gian, đánh giá…)
  - Tiêu chí sắp xếp (sort)
  - Chuyển tab dữ liệu
  - Thay đổi kích thước trang (`pageSize`)
- **Bắt buộc tự động kẹp biên `page <= totalPages`** (`Math.min(page, Math.max(1, totalPages))`):
  - Khi bản ghi bị xóa hoặc tập kết quả sau khi lọc/tải lại ngắn hơn khiến trang hiện tại vượt quá `totalPages`, trạng thái phải tự lùi về trang hợp lệ cuối cùng — **tuyệt đối không để người dùng rơi vào trang trống ảo** trong khi vẫn còn dữ liệu ở các trang trước.
- Bộ đếm `totalItems` phải luôn khớp chính xác với tập dữ liệu sau lọc (client-side) hoặc `total` do API trả về (server-side).

---

## 5. Chuẩn chống vỡ giao diện bảng (Layout & Overflow)

- **Container chống tràn ngang bắt buộc**: 100% thẻ `<table>` phải được bọc trong wrapper có `overflow-x-auto w-full` — không bao giờ để bảng làm xuất hiện thanh cuộn ngang cho cả trang.
- **Chống gãy dòng cho dữ liệu có cấu trúc**: Các cột số lượng, giá tiền, phần trăm, mã SKU/đơn hàng, ngày giờ và badge trạng thái bắt buộc dùng `whitespace-nowrap tabular-nums`.
- **Cắt gọn văn bản dài an toàn**: Các cột tên sản phẩm, địa chỉ, mô tả, ghi chú dài phải đặt giới hạn chiều rộng kết hợp `truncate` (ví dụ `max-w-[240px] truncate`) hoặc `line-clamp-*`, kèm thuộc tính `title={fullText}` để người dùng xem đầy đủ khi rê chuột.
- **Cột hành động không đè/vỡ dòng**: Nhóm nút thao tác phải dùng `whitespace-nowrap` / `shrink-0` với layout `flex items-center gap-...` gọn gàng, không chồng lấn chữ hoặc tràn ô.
- **Giữ nguyên thiết kế & tương tác hiện có**: Không thay đổi trái phép theme, cấu trúc trực quan hay hành vi UX đã khóa chuẩn của portal (ví dụ giữ nguyên cơ chế hover zoom mượt trên `lookbookUrl` ở thẻ sản phẩm Storefront).

---

## 6. Chiến lược Server-side vs Client-side Pagination

- **Ưu tiên Server-side Pagination**: Bất kỳ endpoint backend nào đã hỗ trợ `page` / `limit` (hoặc `offset` / `cursor`) và trả về `total` phải truyền đúng tham số phân trang lên server và điều khiển `PaginationBar` theo metadata từ server.
- **Bắt buộc bọc Client-side Pagination khi chưa có API phân trang**: Với endpoint trả về toàn bộ danh sách hoặc dữ liệu đã tải sẵn / lọc trực tiếp ở client, **bắt buộc** bọc qua shared hook `usePagination` và component `PaginationBar` của portal tương ứng:
  - Admin Portal: `apps/admin-portal/src/hooks/usePagination.ts` và `apps/admin-portal/src/components/PaginationBar.tsx`
  - Storefront: `apps/storefront/src/hooks/usePagination.ts` và `apps/storefront/src/components/PaginationBar.tsx`
- **Không để lọt bất kỳ bảng/danh sách nào**: Không tự viết rải rác logic `slice` thủ công thiếu reset trang hoặc thiếu kẹp `totalPages`; luôn dùng thống nhất `usePagination` + `PaginationBar`.

---

## 7. Checklist kiểm tra trước khi hoàn tất tác vụ UI

1. Mọi `<table>` và mọi `.map(...)` danh sách động mới/đã sửa đều có phân trang?
2. Page size mặc định đúng chuẩn (`10`/`20` cho Admin, `12`/`16` cho grid Storefront, `10` cho modal/drawer) và có selector đổi kích thước trang?
3. Đổi filter / search / sort / tab / kho hàng có tự động về `page = 1`? Xóa dòng ở trang cuối có tự kẹp về trang hợp lệ?
4. `PaginationBar` hiển thị đủ `Hiển thị X–Y / tổng Z`, nút Trước/Sau, rút gọn `…`, và đồng bộ theme?
5. Mọi `<table>` đã bọc `overflow-x-auto w-full`, cột số/tiền/ngày/badge có `whitespace-nowrap tabular-nums`, text dài có `max-w-* truncate` + `title`?
6. `typecheck` và `lint` của portal tương ứng đạt 0 lỗi?
