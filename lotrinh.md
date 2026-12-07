# Lộ Trình Tái Thiết Kế Luồng Nghiệp Vụ Nhà Đối Tác (TryVibe Partner Portal) — Chuẩn Thực Tế Ngành Thời Trang Việt Nam

> **Mục tiêu tài liệu**: Đánh giá thẳng thắn mức độ thực tế của **Partner Portal (`:3002`)** hiện tại, chỉ rõ các rào cản khiến nhà cung cấp/xưởng may ngoài đời thực không sử dụng, và chuẩn hóa **Luồng Nghiệp Vụ Đối Tác Tinh Gọn (Mobile-First · 3 Chạm)** sẵn sàng triển khai trên nền tảng TryVibe mà không phá vỡ hạ tầng Backend/ERP hiện có.

---

## Phần I. Đánh Giá Thực Trạng Partner Portal Hiện Tại (`apps/partner-portal`)

### 1. Điểm làm tốt (Nền tảng kỹ thuật vững)
- **Bảo mật & Cô lập dữ liệu đa đối tác (Multi-Tenant Isolation)**: Đạt chuẩn cao (`SupplierRoleGuard`, khóa cứng theo `supplierId`, không bao giờ lộ giá vốn nội bộ hay đơn của đối tác khác).
- **Hạ tầng ERP phía sau đầy đủ**: Backend (`services/inventory`, `services/payment-promo`, `apps/bff/src/partner`) đã hỗ trợ trọn vẹn vòng đời thu mua `RFQ → PO → ASN → GRN/RTV → 3-Way Match → AP`, sẵn sàng mở rộng lên quy mô chuỗi lớn.

### 2. Tại sao thực tế "Nhà cung cấp sẽ KHÔNG sử dụng như hiện tại"? (7 Nỗi đau chí mạng)

Hệ thống hiện tại đang thiết kế theo mô hình **Tập đoàn siêu lớn (SAP Ariba / Oracle Procurement)** dành cho nhà máy có phòng kế toán + phòng xuất nhập khẩu riêng, **lệch pha hoàn toàn** với thực tế vận hành của xưởng may gia công, nhà cung cấp sỉ và local brand tại Việt Nam:

| # | Chức năng hiện tại (`apps/partner-portal`) | Thực tế ngoài đời của NCC thời trang VN | Hệ quả vận hành |
|---|---|---|---|
| **1** | **8 Tab ERP + dày đặc thuật ngữ Anh ngữ** (`RFQ`, `PO`, `ASN`, `GRN`, `RTV`, `AP`, `OTIF`, `SLA Tier A–D`, `MOQ`) | Chủ xưởng / quản lý sỉ làm việc chủ yếu qua **điện thoại & Zalo**, cần ngôn ngữ đơn giản: *Đơn hàng, Giao hàng, Kho đã nhận, Tiền về*. | Tỷ lệ từ chối sử dụng **>90%**, đối tác quay lại nhắn Zalo thủ công cho nhân viên thu mua. |
| **2** | **Quy trình ép buộc quá dài (`RFQ → Báo giá → PO → Tạo ASN → In tem QR → GRN → Upload XML TT78`)** | 95% đơn nhập lại mẫu cũ (restock) chỉ cần shop gửi đơn đặt → xưởng bấm **Nhận đơn** → gửi Grab/Ahamove/ViettelPost/chành xe → kho nhận & chuyển khoản. | Bắt tạo `ASN`, gõ biển số xe `29C-...`, mã lô `LOT-...`, mã thùng `CTN-01`, in tem QR là **thủ tục hành chính gây nghẽn hàng**. |
| **3** | **Bắt NCC tự gõ `skuId` UUID nội bộ** (`PartnerProfileCatalogTab.tsx`) | Không xưởng may nào nhớ hoặc biết mã UUID nội bộ của shop. | Không thể dùng thực tế nếu không chọn trực quan theo tên/ảnh sản phẩm. |
| **4** | **Bắt NCC tự chụp & nộp ảnh chuẩn `3:4` cho AI Try-On** (`PartnerSubmissionPanel.tsx`) | Xưởng chỉ gửi ảnh chụp điện thoại hoặc gửi mẫu vật lý. Chụp lookbook & tách nền 3:4 là việc của **Team Media/Catalog của TryVibe**. | NCC không có studio/kỹ năng chụp chuẩn 3:4 → tính năng bị bỏ trống. |
| **5** | **Mặc định bắt buộc Hóa đơn điện tử XML Thông tư 78** (`PartnerInvoicesPayablesTab.tsx`) | Rất nhiều xưởng may gia công & đầu mối sỉ tại VN là **Hộ kinh doanh / Xưởng nhỏ** không xuất hóa đơn VAT XML, chỉ đối soát bằng **Biên bản giao nhận + Bảng kê 01/TNDN**. | Khóa cứng quy trình thanh toán với nhóm xưởng gia công phổ biến nhất. |
| **6** | **Bắt buộc đăng nhập Web + 2FA OTP mỗi phiên & không có thông báo đẩy** | NCC không bao giờ mở trình duyệt ngồi F5 xem có đơn mới không. | Phản hồi chậm đơn gấp, nhân viên thu mua vẫn phải gọi điện/nhắn Zalo nhắc. |
| **7** | **Có AI Copilot cho NCC nhưng thiếu Chat trực tiếp với Nhân viên Thu mua** | Khi lệch 2 cái áo lỗi hoặc xin lùi lịch giao 1 ngày, NCC cần nhắn thẳng cho **người phụ trách thu mua/kho** để chốt ngay, không cần hỏi chatbot AI. | Giải quyết sự cố thực tế vẫn trôi ra ngoài Zalo, mất lịch sử đối soát trong hệ thống. |

---

## Phần II. Luồng Nghiệp Vụ Nhà Đối Tác Chuẩn Thực Tế (Áp Dụng Cho TryVibe)

Để 100% nhà cung cấp **thật sự dùng được ngay trên điện thoại**, TryVibe phân loại rõ **2 loại hình đối tác** và áp dụng **Luồng Tinh Gọn 4 Bước (3 Chạm)**:

- **Loại 1 — Xưởng may / Nhà cung cấp sỉ (Wholesale & OEM)** *(Trọng tâm hiện tại của TryVibe)*:
  - Phân nhóm chứng từ rõ ràng: `Doanh nghiệp (Xuất VAT TT78)` vs `Xưởng / Hộ kinh doanh (Biên bản + Bảng kê, không bắt buộc XML)`.
- **Loại 2 — Đối tác Ký gửi / Local Brand (Consignment)** *(Mở rộng giai đoạn sau)*:
  - Gửi hàng ký gửi vào kho TryVibe, xem tồn kho & doanh số bán lẻ theo ngày, cuối tháng đối soát hoa hồng.

### Sơ đồ Luồng Nghiệp Vụ Chuẩn (End-to-End Thực Chiến)

```mermaid
flowchart LR
    A["1. Onboarding 2 phút\nAdmin mời qua SĐT/Email\nNCC nhập STK + Loại hình\n(DN xuất VAT / Xưởng nhỏ)"]
    B["2. Đặt hàng & Xác nhận (1 chạm)\nShop tạo Đơn đặt hàng\n-> Gửi thông báo Zalo/Email\n-> NCC bấm Xác nhận / Hẹn ngày"]
    C["3. Báo giao hàng nhanh\nNCC nhập SL gửi (tự điền sẵn)\nChọn đơn vị vận chuyển / Chành xe\n+ Dán mã vận đơn hoặc chụp phiếu"]
    D["4. Kho TryVibe kiểm nhận\nKho đếm thực tế & chụp ảnh lỗi\n-> NCC xem: Đặt 50 / Đạt 48 / Lỗi 2\n-> Bấm Đồng ý hoặc Chat Thu mua"]
    E["5. Đối soát & Chuyển tiền\nHệ thống tự tạo Bảng kê tiền hàng\nNCC bấm Xác nhận (tải VAT nếu có)\n-> Kế toán chuyển khoản + đính ảnh UNC"]

    A --> B --> C --> D --> E
```

### Chi tiết từng Bước Nghiệp Vụ

#### Bước 0: Onboarding Đối Tác (Tối đa 2 phút)
- Admin TryVibe tạo hồ sơ đối tác và gửi link kích hoạt qua Email/Zalo.
- Đối tác chỉ cần xác nhận 4 thông tin tối thiểu:
  1. Tên xưởng / Công ty & Người liên hệ (SĐT Zalo).
  2. **Loại hình đối tác**: `Doanh nghiệp có hóa đơn VAT` hoặc `Xưởng / Hộ kinh doanh (đối soát bảng kê)`.
  3. **Tài khoản ngân hàng nhận tiền** (Tên NH, STK, Chủ TK) + Mã số thuế (nếu có).
  4. Điều khoản thanh toán thỏa thuận (*Thanh toán ngay sau nghiệm thu / Cọc 30%–70% / Công nợ 15–30 ngày*).
- *(Loại bỏ hoàn toàn yêu cầu đối tác tự nhập `skuId` UUID.)*

#### Bước 1: Chào Mẫu Mới Nhanh *(Tùy chọn, không ép buộc)*
- Thay vì ép đối tác nộp ảnh studio `3:4` chuẩn AI Try-On, đối tác chỉ cần:
  - Tải lên **1–3 ảnh chụp thực tế bằng điện thoại** (hoặc ghi chú *"Đã gửi mẫu thật về kho"*).
  - Nhập: Tên mẫu, Chất liệu, **Giá sỉ đề xuất**, Số lượng tối thiểu (nếu có), Dải size có thể sản xuất (`XS–XL`).
- Khi Admin TryVibe chọn duyệt mẫu → chuyển sang **Team Catalog/Media nội bộ của TryVibe** tự chụp ảnh lookbook & xử lý ảnh `3:4` cho Phòng Thử Đồ AI.

#### Bước 2: Nhận & Xác Nhận Đơn Đặt Hàng (Thay thế quy trình RFQ mặc định)
- **Luồng chính (90% đơn hàng)**: Nhân viên thu mua TryVibe tạo **Đơn đặt hàng (PO)** từ bảng giá đã chốt → Hệ thống gửi thông báo kèm link mở thẳng đơn trên điện thoại đối tác.
- Đối tác chỉ có **2 nút hành động chính**:
  - **`Xác nhận nhận đơn`** (1 chạm — mặc định chấp nhận số lượng & ngày giao đề xuất).
  - **`Đề xuất điều chỉnh`** (chọn ngày giao khác hoặc số lượng giao đợt 1 / đợt 2 + ghi chú ngắn).
- **Chế độ Đấu thầu / Hỏi giá (`RFQ`)**: Chuyển thành **mục Nâng cao (ẩn mặc định)**, chỉ hiển thị khi TryVibe thực sự mở đợt mời báo giá cho đơn hàng lớn hoặc tìm nhà cung cấp mới.

#### Bước 3: Báo Giao Hàng 1 Chạm (Đơn giản hóa `ASN`)
- Đối tác mở đơn hàng đang sản xuất → bấm **`Báo giao hàng`**:
  - Số lượng gửi từng size được **điền sẵn bằng số còn thiếu** (đối tác chỉ sửa nếu giao thiếu/giao từng đợt).
  - Chọn nhanh phương thức giao: `Xe xưởng giao trực tiếp` | `Ahamove / Grab` | `GHTK / Viettel Post / GHN` | `Gửi chành xe`.
  - Nhập **Mã vận đơn** hoặc **Chụp 1 ảnh phiếu gửi hàng / hóa đơn bán lẻ** (không bắt buộc nhập biển số xe, mã lô `LOT`, mã thùng `CTN`).
  - Nút **`In phiếu giao / Tem QR`** vẫn giữ lại dưới dạng **tùy chọn phụ** cho các đơn lớn nhiều thùng carton.

#### Bước 4: Nghiệm Thu Kho Minh Bạch & Xử Lý Hàng Lỗi (Đơn giản hóa `GRN & RTV`)
- Khi hàng tới kho TryVibe, thủ kho kiểm đếm thực tế và nhập kết quả trên Admin Portal (có **ảnh chụp thực tế** nếu phát sinh hàng lỗi/rách/sai màu).
- Trên giao diện đối tác, kết quả hiển thị trực quan ngay bên trong chính Đơn hàng đó:
  - Ví dụ: `Đặt: 50 · Đã gửi: 50 · Kho nhận đạt: 48 · Trả lại lỗi: 2 (Xem 2 ảnh lỗi)`.
- Đối tác bấm **`Xác nhận kết quả kiểm kho`** hoặc bấm **`Nhắn cho Thu mua`** để trao đổi trực tiếp (có lưu lịch sử theo đúng mã đơn, thay thế việc nhắn rời rạc ngoài Zalo).

#### Bước 5: Tiền Hàng, Đối Soát & Thanh Toán Minh Bạch (Trọng tâm số 1 của Đối tác)
- Đây là màn hình đối tác vào xem nhiều nhất, hiển thị rõ **3 con số tiền thật**:
  1. **Chờ thanh toán** (đơn đã nghiệm thu đạt chuẩn, đang chờ đến kỳ chi).
  2. **Dự kiến về tuần này** (kèm ngày thanh toán dự kiến cụ thể).
  3. **Đã nhận trong tháng** (kèm **ảnh Ủy nhiệm chi / Mã giao dịch ngân hàng** để đối tác đối chiếu ngay).
- **Xử lý hóa đơn linh hoạt theo thực tế Việt Nam**:
  - Với **Doanh nghiệp có VAT**: Cho phép tải lên file `PDF` hoặc `XML TT78` (hệ thống tự đọc thông tin nếu có XML, tự động đối soát 3 chiều ở backend).
  - Với **Xưởng / Hộ kinh doanh không xuất VAT**: Hệ thống **tự sinh Bảng kê xác nhận tiền hàng** từ số lượng kho đã nhận đạt → Đối tác chỉ bấm **`Xác nhận đúng số tiền`** để kế toán duyệt chi.

---

## Phần III. Rút Gọn Giao Diện Partner Portal: Từ 8 Tab ERP → 4 Tab Thực Chiến

> **Nguyên tắc kiến trúc**: **KHÔNG xóa API hay logic kiểm soát nội bộ ở Backend/Admin**. Admin & Kế toán TryVibe vẫn giữ đủ 3-way match, quản trị SLA, kiểm định QC và nhật ký kiểm toán. Chỉ **tái cấu trúc UX phía Đối tác** cho gọn nhẹ, thân thiện mobile và dùng 100% tiếng Việt đời thường.

| Giao diện Cũ (8 Tab ERP phức tạp) | Giao diện Mới (4 Tab Thực Chiến · Mobile-First) | Mục đích & Tác động |
|---|---|---|
| `1. Tổng quan` + `7. Điểm SLA & Dự báo` | **Tab 1: `Trang chủ & Việc cần làm`** | Gộp thành 1 màn hình: 3 thẻ tiền hàng & đơn gấp + danh sách hành động 1 chạm (*"2 đơn chờ xác nhận"*, *"1 bảng kê chờ duyệt"*) + chỉ số giao đúng hẹn đơn giản (ẩn bảng điểm phạt Tier A–D nặng nề sang xem chi tiết). |
| `2. Báo giá RFQ` + `3. Đơn đặt hàng PO` + `4. Phiếu giao hàng ASN & QR` + `5. Nhập kho GRN & RTV` | **Tab 2: `Đơn hàng & Giao hàng`** | Gộp toàn bộ vòng đời 1 đơn hàng vào **1 màn hình chi tiết dạng Timeline** (`Chờ xác nhận` → `Đang làm` → `Đã gửi hàng` → `Kho đã kiểm nhận`). Nút *Báo giao hàng* và *Xem kết quả kho nhận* nằm ngay trong từng đơn! Mục *Hỏi giá (RFQ)* chỉ hiện 1 sub-tab nhỏ khi có lời mời báo giá đang mở. |
| `6. Hóa đơn & Công nợ AP` | **Tab 3: `Tiền hàng & Đối soát`** | Hiển thị trực quan tiền chờ về / đã chuyển khoản (có ảnh UNC), bảng kê đối soát tự động 1 chạm xác nhận, và hỗ trợ 2 chế độ: *Tải hóa đơn VAT (PDF/XML)* cho Doanh nghiệp & *Xác nhận Bảng kê* cho Xưởng/Hộ kinh doanh. |
| `8. Hồ sơ KYC & Bảng giá MOQ` + `PartnerCopilotDrawer` | **Tab 4: `Mẫu hàng & Tài khoản`** + **Nút `Chat với Thu mua`** | Cho phép gửi mẫu mới bằng ảnh điện thoại + giá sỉ, xem danh sách sản phẩm đang cung cấp bằng **ảnh + tên sản phẩm** (bỏ gõ `skuId`), quản lý STK nhận tiền, và thay AI Copilot bằng **kênh Chat trực tiếp với Nhân viên Thu mua TryVibe**. |

---

## Phần IV. Lộ Trình Triển Khai Kỹ Thuật (4 Giai Đoạn — Không Phá Vỡ Hệ Thống Cũ)

### Giai đoạn 1 — Tinh gọn UX Partner Portal (8 Tab → 4 Tab, 100% Tiếng Việt thực chiến)
- **Phạm vi**: `apps/partner-portal/src/**` (giữ nguyên 100% API `/api/v1/partner/*` hiện có).
- **Hạng mục**:
  1. Chuyển điều hướng từ 8 tab sang **4 tab chính** (`Trang chủ`, `Đơn hàng & Giao hàng`, `Tiền hàng & Đối soát`, `Mẫu hàng & Tài khoản`), thiết kế **Mobile-First** (bottom navigation trên màn hình nhỏ).
  2. Gộp luồng `PO → Báo giao hàng nhanh → Kết quả kho nhận (GRN/RTV)` vào **1 Drawer/Detail Timeline duy nhất theo mã đơn**.
  3. Loại bỏ toàn bộ thuật ngữ ERP nặng khỏi nhãn hiển thị (`RFQ`, `ASN`, `GRN`, `RTV`, `AP`, `OTIF`, `3-Way Match`) sang ngôn ngữ bán buôn dễ hiểu; giữ các tính năng nâng cao (in tem QR, đấu thầu RFQ) dưới dạng tùy chọn mở rộng.
  4. Thay ô nhập tay `skuId` UUID bằng danh sách chọn trực quan có ảnh & tên sản phẩm; nới lỏng form gửi mẫu mới chấp nhận ảnh chụp thường (bỏ bắt buộc ảnh studio `3:4`).

### Giai đoạn 2 — Hỗ trợ 2 Loại Hình NCC Việt Nam & Nghiệm Thu Có Ảnh Bằng Chứng
- **Phạm vi**: `packages/contracts`, `services/inventory`, `services/payment-promo`, `apps/bff/src/partner`, `apps/partner-portal`.
- **Hạng mục**:
  1. Bổ sung trường `supplier_tax_type` (`VAT_ENTERPRISE` | `HOUSEHOLD_WORKSHOP`) trên hồ sơ đối tác:
     - `VAT_ENTERPRISE`: Hỗ trợ upload PDF/XML TT78 & đối soát 3 chiều tự động.
     - `HOUSEHOLD_WORKSHOP`: Tự động sinh **Bảng kê đối soát tiền hàng** từ số lượng GRN đạt chuẩn, không bắt buộc XML TT78 mới được duyệt chi.
  2. Cho phép tạo nhanh **Phiếu báo giao hàng (ASN Lite)** chỉ với: số lượng gửi + phương thức giao (`Xe xưởng / Grab / ViettelPost / Chành xe`) + mã vận đơn hoặc ảnh chụp phiếu gửi.
  3. Bổ sung trường ảnh chụp bằng chứng hàng lỗi (`qc_defect_photo_urls`) khi kho lập GRN/RTV và hiển thị ảnh Ủy nhiệm chi (`payment_proof_url`) khi kế toán xác nhận đã chuyển khoản.

### Giai đoạn 3 — Thông Báo Chủ Động & Chat Trực Tiếp Đối Tác ↔ Thu Mua
- **Phạm vi**: `services/notify-review`, `apps/bff/src/realtime`, `apps/partner-portal`, `apps/admin-portal`.
- **Hạng mục**:
  1. Tích hợp thông báo tự động (Email ngay lập tức + webhook sẵn sàng cho Zalo ZNS) tại 4 sự kiện quan trọng: *Có đơn đặt hàng mới*, *Kho đã kiểm nhận xong (có/không có hàng lỗi)*, *Có bảng kê chờ xác nhận*, *Đã chuyển khoản tiền hàng*.
  2. Bổ sung cơ chế **Magic Link xác nhận nhanh** (có thời hạn ngắn + gắn mã đơn) cho phép chủ xưởng mở xem đơn ngay trên điện thoại mà không phải vượt quá nhiều bước đăng nhập lặp lại (vẫn giữ 2FA khi thay đổi Số tài khoản ngân hàng hoặc duyệt công nợ lớn).
  3. Chuyển nút trợ lý góc phải từ AI Copilot sang **Chat trực tiếp với Nhân viên Thu mua / Kho TryVibe** (tận dụng sẵn Socket.io realtime đang chạy ở `apps/bff`), gắn ngữ cảnh tự động theo từng mã đơn hàng.

### Giai đoạn 4 *(Tùy chọn mở rộng)* — Chế Độ Đối Tác Ký Gửi (Consignment / Multi-Brand)
- Khi TryVibe mở rộng sang hợp tác bán hàng ký gửi với các Local Brand khác:
  - Bổ sung chế độ `CONSIGNMENT` cho phép đối tác xem **Tồn kho thực tế tại kho TryVibe**, **Doanh số bán lẻ theo ngày/size**, và **Báo cáo chốt hoa hồng cuối tháng** (tự động khấu trừ phí sàn/vận hành và chốt lịch chuyển khoản).

---

## Phần V. Tiêu Chí Nghiệm Thu Chuẩn Thực Tế (Definition of Done)

1. **Quy tắc "3 Chạm trên Điện thoại"**: Chủ xưởng nhận thông báo đơn mới → mở trên màn hình `390×844` → xác nhận đơn trong **≤ 15 giây**, báo giao hàng trong **≤ 30 giây** mà không cần gõ bất kỳ mã UUID hay thuật ngữ tiếng Anh ERP nào.
2. **Hỗ trợ trọn vẹn 2 nhóm NCC Việt Nam**: Xưởng nhỏ không có hóa đơn VAT vẫn chạy trọn vòng đời `Nhận đơn → Giao hàng → Kho kiểm → Xác nhận bảng kê → Nhận tiền (có ảnh UNC)` mượt mà 100%; Doanh nghiệp lớn vẫn dùng đầy đủ `XML TT78` + `In tem QR` + `RFQ`.
3. **Zero-Breaking Backend & Bảo mật**: Giữ nguyên cô lập dữ liệu theo `supplierId`, giữ 2FA cho các thao tác tài chính nhạy cảm (đổi STK ngân hàng / chốt công nợ), và vượt qua 100% `pnpm typecheck`, `pnpm lint`, `pnpm test`, `verify-partner-e2e`.


---

## Phần V. Bảo Toàn Kiến Trúc Self-Hosted VTON (Giai đoạn 0 -> 4) & Tổng Kết Giai đoạn 5 (Kiến trúc v9.0 — 2 Portals)

> **Quyết định Kiến trúc v9.0 (Giai đoạn 5)**: Gỡ bỏ hoàn toàn Partner Portal (`:3002`) và nhóm API `/api/v1/partner/*`, chuyển hệ thống về **2 Portals (`:3000` Storefront & `:3001` Admin Portal)** với luồng Thu mua nội bộ (`PO_CONFIRMED` -> `GRN` có Landed Cost -> Moving WAC & FIFO Cost Lots -> `OUTBOUND_SHIP` -> RMA Restock), đồng thời **bảo toàn 100% thành quả Self-Hosted AI Virtual Try-On (Giai đoạn 0 -> 4)** dưới đây:

### Bất biến Hạ tầng AI Virtual Try-On Tự Chủ (100% Offline trên RTX 3050 Ti 4 GB VRAM)
- **Cấu hình mặc định bắt buộc**:
  - `TRYON_ENGINE_STRATEGY=self_hosted`
  - `TRYON_ALLOW_ZEROGPU_FALLBACK=false`
  - Toàn bộ cache, venv và trọng số mô hình cô lập trên ổ `D:` (`.project-data/`), 0 byte ghi tràn ổ `C:`.
- **Phần cứng mục tiêu**: Laptop GPU **RTX 3050 Ti** (**4 GB VRAM**) chạy local inference 100% offline (`services/ai-tryon-worker` cổng `:4019`), kết hợp huấn luyện LoRA trên **Colab/Kaggle T4** (`ml/vton-train/`).
- **Zero-PII Guard tuyệt đối**: Cấm tuyệt đối mọi tập dữ liệu huấn luyện trỏ vào bucket `atelier-private-tryon` hoặc bảng `temp_user_images` (`zero_pii_guard.py` khóa cứng exit code 2).

### Lộ trình 5 chặng Self-Hosted VTON (Giai đoạn 0 -> 4) + Giai đoạn 5 (ERP v9.0)
- **Giai đoạn 0**: Chuẩn hóa cấu hình `.env`, cô lập ổ `D:` (`.project-data`), khóa `TRYON_ENGINE_STRATEGY=self_hosted` và `TRYON_ALLOW_ZEROGPU_FALLBACK=false`.
- **Giai đoạn 1**: Dựng bộ dữ liệu & Zero-PII Guard trong `ml/vton-train/` (tách sạch khỏi `atelier-private-tryon` và `temp_user_images`), chuẩn hóa kiểm thử khô (`--dry-run`).
- **Giai đoạn 2**: Huấn luyện **SegFormer** local 4 GB VRAM và tinh chỉnh **CatVTON** LoRA trên **Colab/Kaggle T4** (`TryVibe_VTON_Train_Colab_T4.ipynb` -> `tryvibe_catvton_lora.safetensors`).
- **Giai đoạn 3**: Triển khai **services/ai-tryon-worker** (`:4019`) tối ưu cho **RTX 3050 Ti 4 GB VRAM** (`fp16`, `cpu_offload`, `vae_tiling`, `vae_slicing`, `attention_slicing`, auto-unload VRAM sau 60s nhàn rỗi).
- **Giai đoạn 4**: Nối 5 lớp Zero-Trust Shields tại `services/ai-tryon` (`:4009`) và `apps/bff` (`:4000`), kiểm định toàn diện bằng `pnpm verify:vton-selfhosted`.
- **Giai đoạn 5 (v9.0 — 2 Portals `:3000` & `:3001`)**: Gỡ sạch Partner Portal (`:3002`) & `/api/v1/partner/*`, khóa đăng nhập `SUPPLIER`, chuẩn hóa ma trận sản phẩm `DRAFT -> Outbox (catalog.variants.created) -> Inventory (stock=0) -> PUBLISHED` (khóa ảnh `3:4`), Outbox Relay + Idempotent Consumers, vá cụm lỗi P0 (`B1, B2, B3, B4, B6, B7, B9, B11, B12`) và động cơ giá vốn Moving WAC + FIFO Cost Lots + Landed Cost + SQL P&L Waterfall + Layer-5 Redaction.
- **Giai đoạn 6 (v9.0 — 2 Portals `:3000` & `:3001`)**: Hoàn thiện Đại phẫu Admin OMS/POS Đa kho 1:N, 4 hãng ship (+ViettelPost), AWB QR chuẩn ISO/IEC 18004, chống RMA trùng `409 Conflict`, đơn đổi `ORD-EX-...`, đối soát COD & Chuyển kho 2 bước (vá `B5, B8, B10, B11`); đồng thời triển khai trọn vẹn **Internal-Led Inbound ERP** trực tiếp trên Admin (`:3001`) với 4 sub-tabs thực chiến: Đặt xưởng `Planned PO` (tự tra giá MOQ, xuất `zalo-sheet` PDF ma trận Màu×Size, chốt đơn `PO_CONFIRMED` đính ảnh Zalo & tiền cọc, lịch sử `po_revisions`), Nhập sỉ 1 bước `Quick Direct GRN` (`POST /api/v1/admin/procurement/quick-grn`), Xuất trả lỗi `RTV` (in phiếu PDF + tự cấn trừ Debit Note), Đối soát 2 chế độ pháp lý (`VAT_ENTERPRISE` 3-way match vs `HOUSEHOLD_WORKSHOP` tự sinh Bảng kê `INTERNAL_STATEMENT` 0% VAT không bị chặn XML), Quét mã `VietQR` động (`GET .../vietqr`), lưu ảnh Ủy nhiệm chi và tự động cập nhật `supplier_sla_snapshots`.
- **Giai đoạn 7 (v9.0 — 2 Portals `:3000` & `:3001`)**: Hoàn thiện hệ thống Biên lai Mua hàng điện tử (`BL-YYYY-XXXXXX`, PDF + ISO/IEC 18004 QR + HMAC-SHA256 lưu MinIO `atelier-documents`, trang công khai `/bien-lai/[token]` ẩn PII & từ chối token giả mạo) và Hóa đơn Điện tử GTGT chuẩn **NĐ 123/2020/NĐ-CP & TT 78/2021/TT-BTC** (`1C26TTR` cấp số liên tục bằng `SELECT ... FOR UPDATE` tách hoàn toàn bước ký XML / T-VAN HTTP / render PDF / lưu MinIO ra ngoài phạm vi khóa; khóa bất biến PostgreSQL Trigger `TAX_DOCUMENT_IMMUTABLE` khi `CQT_SIGNED`; phân bổ chiết khấu 3 tầng `voucher_discount_allocated_vnd`, `combo_discount_allocated_vnd`, `loyalty_discount_allocated_vnd` khớp `0₫` chênh lệch; tự động phát hành HĐĐT `ADJUSTMENT_DECREASE` khi duyệt hoàn tiền RMA; tích hợp tự động bóc tách file `.xml` TT 78 & kiểm tra MST cho HĐĐT đầu vào ngay trên `ProcurementTab` (`:3001`) kèm đối soát 3 chiều và nút xuất **Bảng kê Thuế GTGT Đầu ra + Đầu vào** trên `EInvoiceFinancePanel` (`:3001`)).
- **Giai đoạn 8 (v9.0 — 2 Portals `:3000` & `:3001`)**: Hoàn thiện Động cơ Marketing, Flash Sale khóa hạn mức nguyên tử Redis Lua (0% oversell), Voucher Rule Engine v2 (`BXGY`, bậc thang chi tiêu, lô mã dùng 1 lần, cộng dồn `1 PRODUCT + 1 SHIPPING`, chặn `EXCLUSIVE` & `budget_cap_vnd`, chốt chặn biên lãi `min_margin_guard_pct` đối chiếu `Moving WAC` ẩn 100% giá vốn với `CATALOG_AI_OPERATOR`), 6 luồng Remarketing tự động in-process (nối trực tiếp `GRN` & `Quick Direct GRN` → `inventory.stock.replenished` báo có hàng lại, `TRYON_SCARCITY_2H` nối VTON + tồn `<= 3`, trần `<= 2` tin/tuần & giờ yên tĩnh `22:00–08:00`), Affiliate/KOL UTM Attribution (`tv_attrib_v1` 30 ngày, mở khóa `DELIVERED + 14d` & `CLAWBACK_RMA`), Kinh tế điểm Loyalty (`1 điểm = 1.000₫`, tối đa 20%, nối thẳng `einvoice_items.loyalty_discount_allocated_vnd` 0₫ chênh lệch), Server Wishlist + Phân khúc RFM, SEO 2.0 (`sitemap.ts` live DB, `opengraph-image.tsx`, JSON-LD, 3 Social Feeds XML/CSV/JSON mở công khai), Shoppable Lookbook Hotspots, vá triệt để lỗi **B12** (`color_family` `"Kem"` → `"Kem Ngà"` / `"Kem Sữa"`, facet động DB/CMS) và đầy đủ tab **Marketing & Tăng trưởng** trên Admin (`:3001`).
- **Giai đoạn 9A (v9.0 — 2 Portals `:3000` & `:3001`, đúng 2 kênh `STOREFRONT` & `ADMIN_MCP`)**: Hoàn thiện Quản lý Phiên Chatbot AI, Human Handover Realtime & Vòng lặp RAG (vá triệt để `B13, B14, B15`): 5 bảng quản trị phiên trên `rag_vector_db` (`svc_rag`, giữ cứng `transactionalDbConnections === 0`), mở rộng `maskPii()` che CCCD 9–12 số & số thẻ/STK ngân hàng + mã hóa AES-256-GCM giải che `unmask-pii` chỉ cho `SUPER_ADMIN + 2FA + audit_logs` và job in-process ẩn danh sau 90 ngày, cửa sổ trượt 12 lượt hội thoại + gộp phiên guest, lưu đủ `matchedRules/sessionId/userId` khi chặn Prompt Injection, sửa nút duyệt HITL `GARMENT_IMAGE_PROCESSED` vào API thật, gỡ bỏ hoàn toàn route `/internal/partner-copilot/*` (`404`) và chỉ hiển thị 2 kênh `STOREFRONT` & `ADMIN_MCP`, Socket.io `chat:<sessionId>` & `admin:chat-queue` (7 sự kiện + Redis replay 60s), khóa cứng LLM khi `ai_muted = true`, nút **Tạo 1 chạm vào Kho Tri thức RAG** (re-index HNSW 768d), tab thứ 5 `chatbot-sessions` trong nhóm **AI HUB** trên Admin (`:3001`), lưu bền vững đa phiên trên `McpCopilotDrawer` và nâng cấp đa phiên + CSAT 👍/👎 + *Gặp nhân viên tư vấn* trên `StorefrontChatDrawer` (`:3000`).
- **Giai đoạn 9B (v9.0 — Khóa Sổ Production 2 Portals `:3000` & `:3001`)**: Hoàn thiện Kho Báo Cáo SQL & Materialized Views (`bi_daily_pnl_facts`, `bi_sku_inventory_health_facts` đủ 6 chỉ số `STR / Turnover / DOI / Tuổi lô 4 mốc / GMROI / ROP`, `bi_supplier_profitability_facts`, làm mới `REFRESH MATERIALIZED VIEW CONCURRENTLY` không cắt ở `limit=200/1000` kể cả quy mô `>= 10.000` đơn); Động cơ hoạch định vốn **`NHAP_AI v2`** xóa vĩnh viễn giá vốn cứng `850.000₫`, tính lượng nhập đa tín hiệu (`ROP` + VTON + Chatbot + `GMROI` + `SLA OTIF` + `AP` + bậc giá `MOQ`/`Moving WAC`), nối thẳng nút **Tải ngay PDF Phiếu Đặt Hàng gửi Zalo xưởng** 1 chạm trên `McpCopilotDrawer` & đề xuất xả kho `CLEARANCE_ODD_SIZE`; hoàn thiện BI trực quan (`AnalyticsBiTab.tsx`, xuất `CSV / Excel / PDF` chuẩn `UTF-8 BOM`), cá nhân hóa đa tín hiệu trên Storefront (`PersonalizedRecommendationsShelf.tsx`), bộ kiểm thử E2E 2 Portals (`verify-stage9b-e2e.mjs`), Stress & Ledger Integrity Test (`verify-stage9b-stress.mjs` + `stage9b-bi-pnl-10k-scale.spec.ts`) và đạt **100% PASS** cả 6 cổng kiểm định chốt sổ (`typecheck`, `lint`, `test`, `eval:ai`, `verify:vton-selfhosted`, `verify:all`).
