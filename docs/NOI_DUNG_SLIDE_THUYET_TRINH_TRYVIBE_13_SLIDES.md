# Nội Dung Slide Thuyết Trình Đồ Án TryVibe Fashion Store (13 Slides)

> **Định vị hệ thống:** **TryVibe Fashion Store (v9.0)** — Nền tảng Thương mại Thời trang Thông minh B2C – O2O, Quản trị ERP Thực chiến & Trí tuệ Nhân tạo Cục bộ `0₫`.  
> **Chuẩn kiến trúc thực chứng:** `2 Cổng Web (:3000 & :3001 · 4 nhóm / 12 phân hệ)` · `12 Dịch vụ Backend & AI Worker (:4000..:4010, :4019)` (`14` cổng ứng dụng đồng bộ) · `10 CSDL PostgreSQL 16 Cô lập (10 role svc_*)` · `5 Vai trò RBAC Zero-Trust` · `0₫ Phí Cloud AI API` · `Tự xóa ảnh thử đồ sau 900s (15 phút)`.

---

## Bảng Tổng Quan & Phân Bổ Thời Lượng 13 Slide (~10–12 Phút)

| Slide | Chủ đề trọng tâm | Phân hệ / Cổng minh họa | Thời lượng gợi ý |
| :---: | :--- | :--- | :---: |
| **Slide 1** | Trang Bìa & Định Vị Hệ Sinh Thái TryVibe Fashion Store | Tổng quan `Storefront (:3000)` & `Admin Portal (:3001)` | `~45 giây` |
| **Slide 2** | Bài Toán Thực Tiễn Ngành Bán Lẻ Thời Trang & Lời Giải Hợp Nhất | Chuỗi giá trị khép kín B2C – O2O – Local AI – ERP | `~50 giây` |
| **Slide 3** | Kiến Trúc Tổng Thể 2 Cổng, 14 Cổng Ứng Dụng & 10 CSDL Cô Lập Đa HĐH | `:3000/:3001` → `BFF (:4000)` → `:4001..:4019` · `./run --status` | `~55 giây` |
| **Slide 4** | Phân Quyền 5 Vai Trò (RBAC) & 6 Chốt Chặn Bảo Mật Zero-Trust | `JWT RS256` · `OAuth2 PKCE` · `2FA` · `Layer-5 Redaction` · `AES-256-GCM` | `~55 giây` |
| **Slide 5** | Cổng Khách Hàng Storefront (`:3000`) — Bán Lẻ Tối Giản & Cá Nhân Hóa | `http://localhost:3000/` · `/bo-suu-tap` · `/cam-hung` · `/vip` | `~50 giây` |
| **Slide 6** | Xưởng Phối Đồ & Phòng Thử Đồ Ảo AI Cục Bộ `0₫` (`3D & CatVTON`) | `http://localhost:3000/phoi-do` · `/thu-do-ai` · `:4009` & `:4019` | `~60 giây` |
| **Slide 7** | Thương Mại O2O Đa Kênh — Showroom Động & Đặt Giữ Mẫu Tại Quầy `0 VNĐ` | `http://localhost:3000/cua-hang` · `/san-pham/[slug]` (`RESERVE_IN_STORE`) | `~50 giây` |
| **Slide 8** | Thanh Toán Tự Động 24/7, Chứng Từ Pháp Lý Số & Bảo Hành 365 Ngày | `/thanh-toan` · `/bien-lai/[token]` (`HMAC`) · HĐĐT `1C26TTR` · `/tra-cuu-don-hang` | `~55 giây` |
| **Slide 9** | Trung Tâm CSKH Đa Kênh Bảo Mật, Thị Giác CPU Khử PII & `@TryVibe AI Whisper` | `http://localhost:3001/admin/chatbot-sessions` · `RapidOCR` · `Hybrid RAG 768d` | `~55 giây` |
| **Slide 10** | ERP Nội Bộ (Phần 1): Đơn Hàng (OMS/POS), Thu Mua (`PO/GRN/RTV`) & Kho (`Moving WAC`) | `/admin/dashboard` · `/admin/orders` · `/admin/procurement` · `/admin/inventory` | `~55 giây` |
| **Slide 11** | ERP Nội Bộ (Phần 2): Trưng Bày, Marketing, KOL Affiliate, Khách VIP & Tài Chính P&L | `/admin/catalog` · `/admin/hero-stage` · `/admin/campaigns-flash-sale` · `/admin/payments` | `~55 giây` |
| **Slide 12** | Trợ Lý Điều Hành Quản Trị `MCP Copilot`: Biểu Đồ BI & Phê Duyệt `100% HITL + 2FA` | Ngăn kéo `MCP Copilot (:3001 ↔ :4010)` · `Ollama qwen3.5:4b` · `NHAP_AI` | `~55 giây` |
| **Slide 13** | Kết Quả Kiểm Chứng Thực Nghiệm, Giá Trị Thương Mại & Định Hướng Mở Rộng | `./run --verify` (5 cổng `100% PASS`) · Mô hình D2C O2O & Private AI ERP | `~50 giây` |
| **Tổng** | **Trọn vẹn hành trình Kiến trúc → B2C/O2O/VTON → CSKH/ERP/Copilot → Kiểm định** | **Toàn hệ sinh thái TryVibe v9.0** | **`~11 phút 30 giây`** |

---

## Hướng Dẫn Thiết Kế Nhanh Trên PowerPoint / Canva

1. **Bảng màu nhận diện đồng bộ 2 Cổng giao diện:**
   - **Nhóm Slide Tổng quan & Cổng Khách hàng Storefront (Slides 1–8, 13):** Dùng nền sáng biên tập tối giản `#FFFFFF` / `#FCFCFC`, chữ tiêu đề và nội dung chính màu than đậm `#1C2024`, chữ chú thích phụ `#666666`, đường kẻ mảnh `#EEEEEE` và màu nhấn thương hiệu **Đỏ TryVibe `#E60000`** cho thẻ chỉ số KPI quan trọng hoặc viền tiêu điểm.
   - **Nhóm Slide Quản trị ERP & Điều hành AI (Slides 9–12):** Giữ khung slide nền sáng `#FCFCFC` để dễ đọc trên máy chiếu hội trường, đặt ảnh chụp màn hình **Admin Portal (`:3001`)** ở chế độ **Dark ERP (`#0F1115` / `#181B22`)** hoặc **Light ERP** có độ tương phản cao; dùng nhấn xanh lá `#15803D` cho trạng thái đối khớp `PASS / 0 VNĐ` và vàng hổ phách `#D97706` cho thẻ cố vấn `@TryVibe AI Whisper` / chờ duyệt `HITL`.
2. **Phông chữ & Định dạng số liệu:**
   - Khuyến nghị dùng thống nhất họ chữ không chân **`Be Vietnam Pro`** (hoặc `Inter` / `Montserrat` trên Canva): Tiêu đề Slide `26–30 pt Bold`, Thông điệp trọng tâm `15–16 pt Medium Italic`, Nội dung trong thẻ `13–14 pt Regular`, bật căn chỉnh chữ số đều cột (`tabular-nums`) cho mọi con số cổng mạng, tiền tệ và thời gian.
3. **Tỷ lệ Vàng Chữ – Hình (`50% : 50%` hoặc `45% : 55%`):**
   - **Tuyệt đối không dán đoạn văn dài lên mặt slide:** Chỉ đưa phần trong mục **`1. Nội dung đặt lên Slide`** vào các hộp thẻ (Cards / KPI Pills) tối đa `2–3` dòng mỗi ý.
   - Phần còn lại dành trọn cho **Ảnh chụp màn hình thực tế** trên `http://localhost:3000` và `http://localhost:3001` kết hợp **Sơ đồ luồng Mermaid** (có thể xuất SVG sắc nét từ [mermaid.live](https://mermaid.live)). Toàn bộ phần diễn giải sâu nằm ở mục **`3. Kịch bản Lời thuyết trình (Speaker Notes)`**.

---

## Slide 1: Trang Bìa & Định Vị Hệ Sinh Thái TryVibe Fashion Store

### 1. Nội dung đặt lên Slide

- **Tiêu đề chính:** **TRYVIBE FASHION STORE (v9.0)**
- **Tiêu đề phụ:** Nền tảng Thương mại Thời trang Thông minh B2C – O2O, Quản trị ERP Thực chiến & Trí tuệ Nhân tạo Cục bộ `0₫`
- **Thông điệp trọng tâm:** *Hợp nhất trọn vẹn hành trình mua sắm — thử đồ ảo — giữ mẫu Showroom O2O và sổ cái quản trị ERP giá vốn thực trên một kiến trúc tự chủ 100% dữ liệu, không tốn phí Cloud AI.*
- **4 Thẻ Chỉ Số Trụ Cột (Hero KPI Cards):**
  - **`2 Cổng Web Thuần Nhất (:3000 & :3001)`** — Cổng Mua sắm Khách hàng (`Storefront :3000`) & Cổng Quản trị ERP Nội bộ (`Admin Portal :3001` · 4 nhóm / 12 phân hệ).
  - **`14 Cổng Ứng Dụng & Tiến Trình Tự Chủ`** — `2` cổng Web kết nối `12` dịch vụ Backend & Worker (`BFF :4000`, `8 Microservices DDD :4001..:4008`, `Local AI :4009, :4010, :4019`).
  - **`10 CSDL PostgreSQL 16 Cô Lập`** — Mô hình *Database-per-Service* tách biệt `10 role svc_*` đặc quyền tối thiểu, chống truy cập chéo vật lý.
  - **`0₫ Phí Cloud AI API`** — Suy luận cục bộ 100% với `Ollama (qwen3.5:4b)` & `CatVTON Offline`, tự động xóa sạch ảnh thử đồ sau `900s` (15 phút).

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Hero Split Layout — Tỷ lệ 55% Chữ : 45% Hình):**
  - **Nửa trái (55%):** Đặt nền sáng tinh gọn `#FCFCFC` / `#FFFFFF`, chữ tiêu đề đậm màu than `#1C2024`, thanh nhấn thương hiệu đỏ `#E60000` dưới tiêu đề chính và dải 4 thẻ KPI bo góc đặt ngang ở chân slide.
  - **Nửa phải (45%):** Ghép khung thiết bị kép (Mockup Laptop + Màn hình phụ): lớp trước hiển thị trang chủ `Storefront (:3000)` với ảnh Lookbook tỷ lệ `3:4` sắc nét; lớp sau hiển thị `Admin Portal (:3001)` ở chế độ Dark/Light ERP (phân hệ *Bàn Trực Hôm Nay*).
- **Sơ đồ định vị nhanh 3 trụ cột giá trị (Mermaid):**

```mermaid
flowchart LR
    B2C["Thương mại B2C & O2O (:3000)"] --> CORE["Hệ sinh thái TryVibe v9.0"]
    ERP["Quản trị ERP & Giá vốn WAC (:3001)"] --> CORE
    AI["Local AI 0₫ & Bảo mật Zero-Trust"] --> CORE
    CORE --> VAL["Tăng chuyển đổi · Chuẩn sổ cái · Tự chủ dữ liệu"]
```

- **Ảnh chụp thực tế cần đưa vào slide:**
  1. Ảnh chụp toàn màn hình Trang chủ `http://localhost:3000` (thấy rõ thanh điều hướng Mega-Menu, Hero Banner và lưới sản phẩm phân trang).
  2. Ảnh chụp góc nghiêng `http://localhost:3001/admin/dashboard` (thấy rõ thanh bên 4 nhóm điều hướng / 12 phân hệ quản trị của Admin Portal).

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Kính chào Hội đồng. Nhóm chúng em xin trân trọng giới thiệu đồ án **TryVibe Fashion Store phiên bản v9.0** — nền tảng thương mại thời trang thông minh kết hợp mô hình bán lẻ B2C – O2O, quản trị ERP thực chiến và trí tuệ nhân tạo vận hành cục bộ 100%.
>
> Thay vì xây dựng một website bán quần áo đơn thuần chỉ có giỏ hàng và trang quản trị danh mục cơ bản, TryVibe giải quyết bài toán vận hành thực tế của một thương hiệu thời trang đa kênh thông qua 4 con số kiến trúc cốt lõi trên màn hình: **2 cổng giao diện chuyên biệt** gồm Storefront cổng `3000` và Admin Portal cổng `3001`; **14 cổng ứng dụng và tiến trình dịch vụ** hoạt động đồng bộ; **10 cơ sở dữ liệu PostgreSQL 16 cô lập hoàn toàn** theo từng miền nghiệp vụ; và đặc biệt là chi phí **Cloud AI bằng 0 đồng** nhờ tự chủ mô hình ngôn ngữ Ollama cùng phòng thử đồ ảo CatVTON ngay trên hạ tầng nội bộ. Để thấy rõ vì sao kiến trúc này ra đời, xin mời Hội đồng cùng nhìn vào 4 điểm nghẽn thực tế của ngành bán lẻ thời trang ở slide tiếp theo."

---

## Slide 2: Bài Toán Thực Tiễn Ngành Bán Lẻ Thời Trang & Lời Giải Hợp Nhất

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **4 ĐIỂM NGHẼN THỰC TẾ CỦA BÁN LẺ THỜI TRANG & LỜI GIẢI KHÉP KÍN TRYVIBE**
- **Thông điệp trọng tâm:** *Xóa bỏ rào cản "mua quần áo online sợ lệch size" ở đầu khách hàng, đồng thời khép kín mạch dữ liệu Tồn kho – Giá vốn WAC – CSKH đa kênh ở đầu vận hành.*
- **Bảng đối chiếu 4 Điểm nghẽn ↔ 4 Lời giải TryVibe:**

| Điểm nghẽn thực tế tại Shop / Thương hiệu | Hệ quả kinh doanh | Lời giải khép kín trên TryVibe v9.0 |
| :--- | :--- | :--- |
| **1. Mua online không thử được dáng & sợ lệch size** | Tỷ lệ bỏ giỏ & hoàn trả đổi size cao | **Phòng thử đồ ảo CatVTON cục bộ `0₫`** + Tư vấn size giải phẫu & xưởng phối đồ đa món |
| **2. Đứt gãy tồn kho giữa Web, Sàn & Showroom** | Bán lố hàng hết, khách ghé cửa hàng không còn mẫu | **Sổ cái kho đa điểm thời gian thực** + Đặt giữ mẫu **Showroom O2O `0 VNĐ`** và bán tại quầy **POS** |
| **3. Quá tải CSKH đa kênh, rủi ro lộ PII & giá vốn lên Cloud AI** | Phản hồi chậm, rò rỉ dữ liệu khách & biên lợi nhuận | **Bàn trực CSKH 5 kênh + Trợ lý AI Ollama `0₫`**, thị giác CPU khử PII, mã hóa `AES-256-GCM`, xóa ảnh `900s` |
| **4. Rời rạc giữa Bán hàng, Nhập xưởng, Giá vốn & Thuế** | Sai lệch lãi lỗ thực, khó kiểm soát công nợ xưởng | **ERP nội bộ khép kín**: `PO → GRN → Moving WAC/FIFO` → Đối soát VietQR/COD → HĐĐT TT78 & **P&L 4 tầng** |

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (2 Cột Đối Xứng — Pain Points vs. Unified Solution):**
  - **Cột trái (Nền xám nhạt `#F5F5F5`, viền nhấn đỏ `#E60000`):** 4 thẻ "Điểm nghẽn" kèm biểu tượng cảnh báo ngắn gọn (*Thử đồ & Size · Đứt gãy O2O · Quá tải & Rò rỉ AI · Mù mờ Giá vốn P&L*).
  - **Cột phải (Nền trắng `#FFFFFF`, viền nhấn than đậm `#1C2024`):** 4 thẻ "Lời giải TryVibe" nối thẳng sang từng điểm nghẽn tương ứng bằng mũi tên ngang, làm nổi bật tính **liên thông một mạch duy nhất**.
- **Sơ đồ dòng chảy giá trị khép kín (Mermaid):**

```mermaid
flowchart LR
    P1["Khách chọn đồ & Tư vấn Size"] --> P2["Thử đồ ảo CatVTON 0₫ (Xóa ảnh 900s)"]
    P2 --> P3["Đặt giao tận nơi hoặc Giữ mẫu Showroom O2O"]
    P3 --> P4["Kho trừ tồn thực & Ghi nhận giá vốn WAC/FIFO"]
    P4 --> P5["Đối soát dòng tiền, Hóa đơn TT78 & P&L 4 tầng"]
```

- **Ảnh chụp minh họa gợi ý:** Ghép 2 ảnh nhỏ đối lập ở góc dưới — bên trái là giao diện Phòng thử đồ AI trên `Storefront (:3000/thu-do-ai)`, bên phải là Thác lợi nhuận P&L 4 tầng & Sổ cái kho WAC trên `Admin Portal (:3001/admin/payments)`.

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Khi khảo sát thực tế vận hành các cửa hàng và thương hiệu thời trang Việt Nam, nhóm nhận thấy 4 điểm nghẽn lớn luôn đi cùng nhau. Thứ nhất, khách mua online rất ngại chốt đơn vì không biết mặc lên dáng ra sao, chọn size nào vừa, dẫn đến tỷ lệ đổi trả cao. Thứ hai, tồn kho giữa website, sàn thương mại điện tử và showroom vật lý bị tách rời, dễ xảy ra tình trạng khách đặt trên web hoặc ghé cửa hàng thì mẫu đó vừa hết.
>
> Thứ ba, đội ngũ CSKH bị quá tải tin nhắn từ Website, Zalo OA, Messenger, Shopee, TikTok; nhưng nếu đưa hội thoại và dữ liệu nội bộ lên các Cloud AI trả phí bên ngoài thì doanh nghiệp vừa gánh chi phí biến đổi lớn, vừa đối mặt nguy cơ lộ thông tin cá nhân khách hàng và lộ giá nhập xưởng. Thứ tư là sự đứt gãy giữa phần mềm bán hàng với phần mềm thu mua, tính giá vốn bình quân gia quyền WAC và báo cáo lãi lỗ P&L. TryVibe giải quyết trọn vẹn cả 4 bài toán trên trong một nền tảng hợp nhất duy nhất — và để vận hành khối nghiệp vụ đó thật an toàn, ổn định, nhóm đã thiết kế kiến trúc vi dịch vụ cô lập ở slide số 3."

---

## Slide 3: Kiến Trúc Tổng Thể 2 Cổng, 14 Cổng Ứng Dụng & 10 CSDL Cô Lập Đa Hệ Điều Hành

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **KIẾN TRÚC VI DỊCH VỤ DDD: 2 CỔNG WEB · 12 DỊCH VỤ BACKEND/AI · 10 POSTGRESQL 16 CÔ LẬP**
- **Thông điệp trọng tâm:** *Mọi luồng truy cập đều đi qua chốt chặn BFF Zero-Direct-DB; mỗi miền nghiệp vụ sở hữu một CSDL vật lý riêng và khởi chạy nhất quán bằng một lệnh `./run` trên Windows, macOS, Linux.*
- **4 Cụm Kiến Trúc Trọng Tâm:**
  - **Tầng Giao diện 2 Cổng (`Next.js` — `:3000 & :3001`):** `Storefront (:3000)` chuẩn bán lẻ tối giản & `Admin Portal (:3001)` gồm **4 nhóm / 12 phân hệ quản trị** toàn diện.
  - **Tầng Điều phối `BFF Gateway (:4000)`:** Kiến trúc **Zero-Direct-DB** (`0` kết nối trực tiếp xuống CSDL), xác thực tập trung, nén luồng phản hồi và đẩy sự kiện thời gian thực qua `Socket.io (/realtime)`.
  - **Tầng `8 Microservices DDD (:4001..:4008)` & `10 CSDL Cô lập`:** Tách rời `auth_db`, `catalog_db`, `media_db`, `inventory_db`, `cart_db`, `order_db`, `payment_db`, `notify_db`, `tryon_db`, `rag_vector_db` với `10 role svc_*` riêng biệt (`REVOKE ALL FROM PUBLIC`) + đồng bộ sự kiện **Transactional Outbox**.
  - **Tầng `Local AI (:4009, :4019, :4010)` & Đa Hệ Điều Hành (`./run`):** Kết hợp `FastAPI Try-On (:4009)` + `CatVTON Worker (:4019)` + `MCP Copilot (:4010)` & `Ollama (qwen3.5:4b)`; hỗ trợ cả `Docker Compose` lẫn `LOCAL_DEV_HARNESS` (không cần Docker) và cô lập toàn bộ dữ liệu tạm vào `.project-data/`.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày:** Đặt sơ đồ kiến trúc tổng thể rộng `70%` diện tích trung tâm slide; cột bên phải `30%` đặt hộp thông tin **"Vận hành Đa Nền Tảng `./run`"** và ảnh chụp bảng trạng thái terminal `./run --status` xanh toàn bộ `14` cổng ứng dụng (`:3000..:4019`).
- **Sơ đồ Kiến trúc Tổng thể TryVibe v9.0 (Mermaid):**

```mermaid
flowchart LR
    subgraph PORTALS["Tầng Giao diện 2 Cổng Web"]
        SF["Storefront (:3000)"]
        ADM["Admin Portal (:3001 · 4 nhóm / 12 phân hệ)"]
    end

    subgraph GATEWAY["Tầng Cổng Bảo mật & Realtime"]
        BFF["BFF Gateway (:4000 · Zero-Direct-DB · Socket.io)"]
    end

    subgraph DDD["8 Microservices Miền DDD (:4001..:4008)"]
        S1["auth-customer (:4001) & catalog-lookbook (:4002)"]
        S2["media-pipeline (:4003) & inventory (:4004)"]
        S3["cart-outfit (:4005) & order-rma (:4006)"]
        S4["payment-promo (:4007) & notify-review (:4008)"]
    end

    subgraph LOCAL_AI["Cụm Local AI 0₫ (:4009 · :4019 · :4010)"]
        TRY["ai-tryon (:4009) & CatVTON Worker (:4019)"]
        MCP["MCP Copilot (:4010 · Hybrid RAG Read-Only)"]
        OLL["Ollama Local LLM (qwen3.5:4b · nomic-embed-text)"]
    end

    subgraph DATA["10 CSDL PostgreSQL 16 Cô lập & Hạ tầng"]
        PG["10 DB vật lý · 10 role svc_* · Transactional Outbox"]
        INF["Redis 7 · RabbitMQ · Meilisearch · MinIO S3"]
    end

    SF --> BFF
    ADM --> BFF
    BFF --> S1
    BFF --> S2
    BFF --> S3
    BFF --> S4
    BFF --> TRY
    BFF --> MCP
    MCP --> OLL
    S1 --> PG
    S2 --> PG
    S3 --> PG
    S4 --> PG
    TRY --> PG
    MCP --> PG
    BFF --> INF
```

- **Ảnh chụp thực tế cần đưa vào slide:** Ảnh chụp cửa sổ Terminal chạy lệnh `./run --status` hiển thị bảng xanh `200 OK` cho hạ tầng (`DOCKER_COMPOSE` hoặc `LOCAL_DEV_HARNESS`), `Ollama qwen3.5:4b` và đủ `14` cổng ứng dụng từ `:3000` đến `:4019` (kèm hỗ trợ chia sẻ qua `./run --tunnel` với VS Code Dev Tunnels).

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Slide số 3 thể hiện bức tranh kiến trúc kỹ thuật của TryVibe v9.0. Toàn bộ lưu lượng từ 2 cổng giao diện là Storefront `3000` và Admin Portal `3001` đều đi qua cổng trung tâm **BFF Gateway ở cổng `4000`**. BFF tuân thủ nghiêm ngặt nguyên tắc **Zero-Direct-DB** — tức là không mở bất kỳ kết nối trực tiếp nào xuống cơ sở dữ liệu, mà điều phối qua 8 microservices miền nghiệp vụ từ cổng `4001` đến `4008` cùng 3 dịch vụ và worker Local AI ở cổng `4009`, `4010` và `4019`, tạo thành 12 tiến trình backend phục vụ 2 cổng web.
>
> Ở tầng lưu trữ, chúng em triển khai đúng chuẩn **Database-per-Service trên PostgreSQL 16**: tách thành 10 cơ sở dữ liệu độc lập với 10 tài khoản dịch vụ `svc_*` riêng biệt, thu hồi hoàn toàn quyền truy cập chéo và đồng bộ sự kiện liên miền bằng mẫu **Transactional Outbox**. Đặc biệt về khả năng triển khai thực tế, trình khởi chạy thống nhất `./run` viết thuần bằng Node.js cho phép hệ thống chạy mượt trên cả Windows, macOS và Linux; tự động chuyển sang chế độ **Local Dev Harness** dùng PGlite nếu máy chưa bật Docker, và gom toàn bộ bộ nhớ đệm vào thư mục `.project-data/`. Tiếp theo, xin mời Hội đồng xem cơ chế bảo mật Zero-Trust bảo vệ kiến trúc này ở slide số 4."

---

## Slide 4: Phân Quyền 5 Vai Trò (RBAC) & 6 Chốt Chặn Bảo Mật Zero-Trust

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **MA TRẬN PHÂN QUYỀN 5 VAI TRÒ (RBAC) & 6 LỚP PHÒNG THỦ ZERO-TRUST**
- **Thông điệp trọng tâm:** *Kiểm soát đặc quyền tới từng trường JSON và từng công cụ AI — nhân viên vận hành xử lý đơn mượt mà nhưng tuyệt đối không thể nhìn thấy giá vốn WAC hay làm rò rỉ dữ liệu khách hàng.*
- **Bảng 5 Vai trò RBAC Hoạt động (Kiến trúc 2 Cổng `:3000` & `:3001`):**

| Mã Vai trò (`Role`) | Phạm vi Cổng & Nghiệp vụ chính | Yêu cầu 2FA | Quyền xem Giá vốn (`WAC/COGS/Margin`) |
| :--- | :--- | :--- | :--- |
| **`SUPER_ADMIN`** | Toàn quyền hệ thống `:3001` & `:3000`, P&L 4 tầng, duyệt HITL, RBAC & Audit | **Bắt buộc (`TOTP` / OTP)** | **Được phép** (`FINANCE_COST_PRICE_READ`) |
| **`WAREHOUSE_MANAGER`** | Quản lý tồn kho đa điểm, đặt hàng xưởng PO, nhập kho GRN, trả hàng RTV | **Bắt buộc (`TOTP` / OTP)** | **Được phép** (`PROCUREMENT_COST_PRICE_READ`) |
| **`ORDER_STAFF`** | Xử lý đơn đa kênh, bán tại quầy POS, giữ mẫu O2O, đổi trả RMA & CSKH | Tùy chọn | **Bị cắt đệ quy 100%** (Layer-5 Redaction) |
| **`CATALOG_AI_OPERATOR`** | Quản trị SPU/SKU, bảng size, Trang chủ & Lookbook, Flash Sale, tri thức FAQ AI | Tùy chọn | **Bị cắt đệ quy 100%** (Layer-5 Redaction) |
| **`CUSTOMER`** | Mua sắm `:3000`, tích hạng VIP Loyalty, thử đồ ảo AI & giữ mẫu Showroom | Tùy chọn | **Bị chặn cứng** khỏi `/api/v1/admin/*` |

- **6 Chốt Chặn Bảo Mật Zero-Trust Cốt Lõi:**
  1. **JWT `RS256` + Thu hồi phiên Redis + Cưỡng bức `2FA`:** Xác thực chữ ký bất đối xứng, kiểm tra `permissionVersion` tức thì và bắt buộc `mfaVerified === true` với vai trò trọng yếu.
  2. **OAuth2 Google/GitHub `PKCE (S256)` Cùng-Origin Đa HĐH:** Tách biệt cứng tài khoản `LOCAL` (Mật khẩu) và `GOOGLE`/`GITHUB` (chống chiếm quyền qua email trùng), hỗ trợ danh sách ngoại lệ Admin vẫn giữ nguyên chốt `2FA` trên Production.
  3. **`CsrfOriginGuard` & Chống Lạm Dụng Đa Tầng:** Kiểm tra kép `Origin` allowlist + Double-Submit Cookie (`atelier_csrf_token`) so khớp hằng thời gian cùng bộ giới hạn tốc độ (Rate-Limit) theo từng nhóm endpoint.
  4. **Lọc Giá Vốn Đệ Quy Layer-5 (`redactRestrictedFields`):** Tự động bóc tách đệ quy toàn bộ trường `WAC`, `Landed Cost`, `COGS`, `Gross Margin`, `GMROI`, `True Net ROAS` khỏi cả API JSON lẫn ngữ cảnh AI đối với nhân viên thường.
  5. **Mã Hóa Hội Thoại `AES-256-GCM` & Chuỗi Băm `HMAC-SHA256`:** Lưu trữ Zero-Plaintext (`enc:v1:...`), tìm kiếm qua chỉ mục mù `HMAC-SHA256` (`bi:v1:...`), nối chuỗi băm chống sửa đổi từ `GENESIS` và hỗ trợ hủy khóa `Crypto-Shredding`.
  6. **Bất Biến `transactionalDbConnections === 0` & Tự Xóa Ảnh `900s`:** `MCP Copilot (:4010)` không có kết nối nào tới DB giao dịch; phòng thử đồ cưỡng bức `privacyConsent: true` và xóa vĩnh viễn ảnh khách sau 15 phút.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Trên – Dưới Cân Đối):**
  - **Nửa trên (45%):** Bảng Ma trận 5 Vai trò RBAC với mã màu trực quan (Xanh lá `#15803D` cho quyền được cấp, Đỏ `#E60000` cho cột Bắt buộc 2FA và Bị cắt đệ quy giá vốn Layer-5).
  - **Nửa dưới (55%):** Lưới 6 thẻ Khiên bảo mật (2 hàng × 3 cột) kết hợp sơ đồ luồng kiểm soát truy cập & lọc dữ liệu qua BFF + MCP Copilot.
- **Sơ đồ Luồng Kiểm Soát Zero-Trust & Lọc Giá Vốn Layer-5 (Mermaid):**

```mermaid
flowchart LR
    REQ["Yêu cầu Web / OAuth2 PKCE"] --> G1["Chốt 1-3: CsrfOriginGuard · Rate-Limit · JWT RS256 & 2FA"]
    G1 --> BFF["BFF Gateway (:4000)"]
    BFF --> SVC["Microservices (:4001..:4008) & MCP Copilot (:4010 · 0 Transactional DB)"]
    SVC --> ENC["Chốt 5-6: AES-256-GCM + HMAC-SHA256 · Xóa ảnh Try-On 900s"]
    SVC --> L5["Chốt 4: redactRestrictedFields (Layer-5)"]
    L5 --> OUT1["SUPER_ADMIN / WAREHOUSE_MANAGER: Đầy đủ WAC, COGS, P&L"]
    L5 --> OUT2["ORDER_STAFF / CATALOG_AI / CUSTOMER: Cắt sạch 100% trường giá vốn"]
```

- **Ảnh chụp thực tế cần đưa vào slide:**
  1. Ảnh chụp màn hình Đăng nhập `http://localhost:3000/dang-nhap` hoặc `http://localhost:3001` có nút đăng nhập nhanh Google / GitHub OAuth2 và bước xác thực 2FA TOTP.
  2. Ảnh chụp đối chiếu cùng một màn hình Tồn kho (`http://localhost:3001/admin/inventory`) giữa tài khoản `SUPER_ADMIN` (hiển thị cột Giá vốn bình quân WAC) và `ORDER_STAFF` (đã ẩn sạch giá vốn từ tầng BFF).

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Trong thực tế vận hành cửa hàng thời trang, bài toán phân quyền nhạy cảm nhất là làm sao để nhân viên đơn hàng và nhân viên nội dung tra cứu tồn kho, lên đơn POS hay dùng trợ lý AI thật nhanh, nhưng tuyệt đối không bị lộ giá nhập xưởng và biên lợi nhuận gộp. Trên TryVibe v9.0, nhóm thiết lập ma trận **5 vai trò RBAC tinh gọn** kết hợp **6 chốt chặn bảo mật Zero-Trust**.
>
> Cụ thể, mọi phiên đăng nhập đều dùng chữ ký bất đối xứng **JWT RS256**, kiểm tra chống giả mạo **CSRF Double-Submit Cookie**, hỗ trợ **Google và GitHub OAuth2 chuẩn PKCE cùng-origin** có tách biệt rạch ròi với tài khoản mật khẩu, và cưỡng bức **xác thực 2 lớp 2FA** đối với Quản trị cao nhất cùng Quản lý kho. Đặc biệt ở tầng dữ liệu ra, bộ lọc đệ quy **Layer-5 `redactRestrictedFields`** dùng chung giữa BFF và AI Harness sẽ tự động cắt bỏ 100% trường giá vốn WAC, COGS và lãi gộp đối với nhân viên thường. Song song đó, toàn bộ tin nhắn CSKH được mã hóa **AES-256-GCM** kèm chuỗi băm toàn vẹn **HMAC-SHA256**, còn dịch vụ MCP Copilot luôn giữ bất biến **không có kết nối nào tới cơ sở dữ liệu giao dịch**. Từ nền tảng kiến trúc và bảo mật vững chắc này, xin mời Hội đồng bước sang phần tiếp theo ở slide số 5 để trải nghiệm trực tiếp hành trình mua sắm trên cổng khách hàng Storefront."

---

## Slide 5: Cổng Khách Hàng Storefront (`:3000`) — Trải Nghiệm Bán Lẻ Tối Giản & Cá Nhân Hóa

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **CỔNG KHÁCH HÀNG STOREFRONT (`:3000`): BÁN LẺ TỐI GIẢN & CÁ NHÂN HÓA**
- **Thông điệp trọng tâm:** *Kiến trúc mua sắm D2C tốc độ cao dành riêng cho nam giới Việt — tìm đúng phom chỉ sau 2 cú chạm, tự thích ứng mượt mà trên mọi cấu hình thiết bị.*
- **5 Cụm Tính Năng Cốt Lõi:**
  - **Mega-Menu 3 Cột & Phụ Kiện 3 Trụ Cột:** Điều hướng trực quan 7 nhóm trang phục nam kết hợp Mega-Menu Phụ kiện 3 trụ cột chuyên biệt (*Balo Cordura & Ví da chống quét RFID* · *Giày Loafer/Sneaker & Dép size `39–45`, Combo Boxer/Tất khử mùi* · *Nước hoa EDP `No.01–No.10` `8ml/50ml` & Nón nam*).
  - **7 Dòng Thiết Kế Đặc Trưng & Hệ Phom `F1–F5`:** Quy hoạch rõ cá tính qua `Non Branded` (giảm mặc định `-5%`), `Seventy Seven`, `The CEO`, `The No Style`, `The Weekend`, `The Beginner` và `#Y2010` trên hệ 5 phom chuẩn hình thể Việt (`F1 Athletic` → `F5 Boxy/Baggy`).
  - **Bộ Lọc Ngang Thông Minh & Phân Trang Chuẩn:** Lọc tức thì theo Dòng hàng, Phom `F1–F5`, Nhóm màu, Khoảng giá (có gói ghép đơn `< 50.000₫` mở Freeship) và **tự động đồng bộ Size cá nhân đã lưu** (`S–XXL`, quần `29–36`, giày `39–45`) kèm thanh phân trang `12 / 24 / 48` sản phẩm.
  - **Giỏ Hàng Trượt Tức Thì & Tạp Chí Gu Mặc:** `YaMeCartDrawer` cho phép chọn nhanh màu/size và cập nhật tiến trình Freeship (`50.000₫`) ngay tại chỗ không rời trang; kết hợp Tạp chí **"Mặc Sao Cho Đúng Gu"** (`/cam-hung`), Đặc quyền VIP (`/vip`) và Flash Sale thời gian thực (`/khuyen-mai`).
  - **Tự Thích Ứng Thiết Bị (`AdaptivePerformance`) & PWA:** Kịch bản Pre-Paint đo RAM, số nhân CPU và băng thông mạng (`2G/3G/Save-Data`) trước khung hình đầu tiên để tự động điều chỉnh hiệu ứng `HIGH / MEDIUM / LOW`, tích hợp PWA hoạt động ổn định cả khi mạng chập chờn (`/offline`).

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Layout 2 cột tỷ lệ 45% – 55% trên nền sáng `#FFFFFF` / `#FCFCFC`):**
  - **Cột trái (45%):** Đặt tiêu đề chữ đậm màu than `#1C2024`, câu thông điệp trọng tâm nhấn viền đỏ thương hiệu `#E60000`, theo sau là 5 thẻ tính năng gọn gàng (mỗi thẻ 1 icon tối giản + 2 dòng nội dung).
  - **Cột phải (55%):** Ghép khung trình duyệt (Browser Mockup) hiển thị Mega-Menu 3 cột đang mở chồng nhẹ lên lưới Bộ sưu tập có thanh lọc ngang, kèm khung nổi (Callout) của ngăn kéo giỏ hàng trượt `YaMeCartDrawer` ở góc phải; dưới chân cột phải đặt sơ đồ hành trình khám phá.
- **Sơ đồ luồng trải nghiệm trên Storefront (Mermaid):**

```mermaid
flowchart LR
    Device["Thiết bị Khách hàng (Pre-Paint Adaptive & PWA)"] --> Nav["Mega-Menu 7 Dòng Thiết Kế & 3 Trụ Cột Phụ Kiện"]
    Nav --> Filter["Bộ lọc ngang Phom F1-F5 + Tự khớp Size đã lưu"]
    Filter --> Editorial["Tạp chí Mặc Đúng Gu (/cam-hung) & Flash Sale"]
    Filter --> Drawer["Giỏ hàng trượt YaMeCartDrawer (Freeship từ 50.000₫)"]
    Editorial --> Drawer
```

- **URL màn hình thực tế cần chụp trên hệ thống sống (`:3000`):**
  - Trang chủ & Mega-Menu mở rộng (rê chuột vào **ÁO THUN** hoặc **PHỤ KIỆN**): `http://localhost:3000/`
  - Lưới Bộ sưu tập + Bộ lọc ngang + Thanh phân trang chuẩn: `http://localhost:3000/bo-suu-tap?dong=the-ceo`
  - Ngăn kéo Giỏ hàng trượt tức thì (`YaMeCartDrawer` mở trên trang danh mục): `http://localhost:3000/bo-suu-tap`
  - Tạp chí phong cách & Đặc quyền VIP / Khuyến mãi: `http://localhost:3000/cam-hung`, `http://localhost:3000/vip`, `http://localhost:3000/khuyen-mai`

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Từ nền tảng kiến trúc vi dịch vụ và bảo mật vừa trình bày, hãy cùng bước vào điểm chạm đầu tiên của khách hàng: **Cổng mua sắm Storefront tại cổng `:3000`**. Triết lý giao diện của TryVibe là tối giản, sắc nét nhưng cá nhân hóa sâu cho nam giới Việt. Ngay từ thanh Mega-Menu, toàn bộ danh mục được quy hoạch thành 7 dòng thiết kế đặc trưng như *Non Branded, The CEO, Seventy Seven* hay *#Y2010* gắn liền với 5 chuẩn phom từ `F1` ôm gọn đến `F5` rộng phóng khoáng, cùng 3 trụ cột phụ kiện từ Balo – Ví RFID, Giày dép `39–45` đến Nước hoa EDP.
>
> Khi duyệt bộ sưu tập, bộ lọc ngang tự động ghi nhớ số đo của khách để lọc đúng sản phẩm còn sẵn size, hiển thị phân trang chuẩn mực và mở giỏ hàng trượt ngay tại chỗ mà không làm đứt mạch xem đồ. Đặc biệt, cơ chế `AdaptivePerformance` tự nhận diện thiết bị cấu hình thấp hay mạng yếu ngay trước khi vẽ khung hình đầu tiên để tối ưu độ mượt. Và khi khách hàng muốn biết bộ đồ đó lên dáng thật của mình ra sao, TryVibe đưa họ thẳng tới Xưởng Phối Đồ và Phòng Thử Đồ AI ở slide tiếp theo."

---

## Slide 6: Xưởng Phối Đồ & Phòng Thử Đồ Ảo AI Cục Bộ `0₫` (`3D & CatVTON`)

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **XƯỞNG PHỐI ĐỒ & PHÒNG THỬ ĐỒ ẢO AI CỤC BỘ `0₫` (`3D & CatVTON`)**
- **Thông điệp trọng tâm:** *Xóa bỏ rào cản mua quần áo trực tuyến bằng tổ hợp Tư vấn size giải phẫu và AI VTON tự lưu trữ 100% — chi phí Cloud API bằng `0₫`, tự động xóa sạch ảnh riêng tư sau đúng 15 phút.*
- **4 Cụm Công Nghệ & Trải Nghiệm Đột Phá:**
  - **Studio Phối Đồ Đa Món Trực Quan (`/phoi-do` & `/thu-do-ai`):** Ghép trọn bộ theo thứ tự lớp vật lý tự nhiên (*Áo trong / Đồ liền → Quần → Áo khoác ngoài → Phụ kiện*), soi chất liệu cận cảnh `2×`, tính giá ưu đãi Combo thời gian thực và thêm cả set vào giỏ chỉ với 1 chạm.
  - **Tư Vấn Size Giải Phẫu Xử Lý Cả Hình Thể Ngoại Lệ:** Động cơ `LiveSizeAdvisor` nội suy 4 vùng cơ thể (*Vai · Ngực · Eo · Hông*) kết hợp độ co giãn vải, chuẩn phom `F1–F5` và thống kê đánh giá thực tế; xử lý chính xác cả vóc dáng lệch chuẩn BMI (cao gầy, vai rộng, vòng bụng lớn) cho Áo (`S–XXL`), Quần (`29–36`) và Giày (`39–45`).
  - **Pipeline AI Tự Lưu Trữ `0₫` (`SegFormer ONNX` + `CatVTON`):** Dịch vụ điều phối `:4009` kết nối qua RabbitMQ tới Local GPU/MPS Worker `:4019`, chạy phân vùng trang phục `SegFormer B2/B0 ONNX` + `Depth Anything V2` và sinh ảnh thử đồ `CatVTON + LoRA` độ phân giải chuẩn `768×1024` ngay trên phần cứng nội bộ — **không tốn phí Cloud API bên thứ ba**, tự động hoàn `+1` lượt thử nếu ảnh sai khung dáng.
  - **Bộ Nhớ Đệm `SHA-256` Tức Thì & Quyền Riêng Tư `15 Phút` (`900s`):** Khóa băm tổ hợp `tryon:v2:<sha256>` trên Redis trả kết quả tức thì khi khách đổi lại phối cảnh cũ; tiến trình `TryOnAutoPurgeTask` quét định kỳ mỗi 60 giây, **xóa cứng 100% ảnh gốc & ảnh sinh AI sau đúng `900 giây` (15 phút)** trên MinIO (`atelier-private-tryon`), Redis và CSDL `tryon_db`.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Chia 3 Vùng: Trái thông điệp – Phải giao diện đôi – Dưới sơ đồ Pipeline):**
  - **Nửa trên bên trái:** Tiêu đề + 4 hộp chỉ số nổi bật (KPI Pills): `0₫ Chi phí Cloud AI` · `4 Vùng giải phẫu Vai-Ngực-Eo-Hông` · `SHA-256 Cache tức thì` · `900s Tự động xóa ảnh riêng tư`.
  - **Nửa trên bên phải:** Đặt song song 2 ảnh chụp màn hình thực tế: (1) Khung `AnatomicalFitVisualizer` hiển thị độ ôm từng vùng Vai/Ngực/Eo/Hông và (2) Giao diện Phòng thử đồ `/thu-do-ai` so sánh ảnh lên dáng `768×1024`.
  - **Nửa dưới toàn chiều ngang:** Sơ đồ tuần tự luồng xử lý AI VTON & vòng đời xóa ảnh 15 phút.
- **Sơ đồ Pipeline AI VTON Cục bộ & Vòng đời Bảo mật 15 phút (Mermaid):**

```mermaid
sequenceDiagram
    actor KH as Khách hàng (Cổng 3000)
    participant BFF as BFF Gateway (Cổng 4000)
    participant VTON as AI Try-On Service (Cổng 4009)
    participant GPU as Local CatVTON Worker (Cổng 4019)
    participant Store as Redis SHA-256 & MinIO Private

    KH->>BFF: 1. Xác nhận privacyConsent & tải ảnh thử bộ phối
    BFF->>VTON: 2. Kiểm tra hạn mức Lua & khóa băm SHA-256
    alt Trúng bộ nhớ đệm (Cache Hit)
        Store-->>KH: Trả ảnh 768x1024 tức thì (0ms suy luận GPU)
    else Suy luận mới qua hàng đợi RabbitMQ
        VTON->>GPU: 3. Tách mask SegFormer ONNX + Sinh ảnh CatVTON LoRA
        GPU-->>Store: 4. Lưu bucket riêng tư atelier-private-tryon
        Store-->>KH: 5. Hiển thị kết quả & gợi ý thêm trọn set vào giỏ
    end
    Note over VTON,Store: TryOnAutoPurgeTask sau đúng 900s (15 phút) xóa cứng MinIO + Redis + xóa trắng PII DB
```

- **URL màn hình thực tế cần chụp trên hệ thống sống (`:3000`):**
  - Xưởng Thiết kế & Phối đồ đa món trên người mẫu + Cố vấn size: `http://localhost:3000/phoi-do`
  - Phòng Thử Đồ 3D & AI trên vóc dáng thật (kèm nhãn cam kết tự xóa sau 15 phút): `http://localhost:3000/thu-do-ai`
  - Khung Cố vấn kích cỡ giải phẫu & mở nhanh thử đồ trên trang Chi tiết sản phẩm: `http://localhost:3000/san-pham/<slug>?tryon=1`

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Điểm khác biệt công nghệ cốt lõi giúp TryVibe giải quyết bài toán khách ngại mua đồ online vì sợ mặc chật hoặc lệch dáng nằm ở **Xưởng Phối Đồ `/phoi-do` và Phòng Thử Đồ Ảo `/thu-do-ai`**. Đầu tiên, khách hàng được cố vấn kích cỡ theo 4 vùng giải phẫu *Vai, Ngực, Eo, Hông*. Thuật toán không chỉ dựa vào bảng chiều cao – cân nặng trung bình mà tính toán cả độ co giãn vải và hình thể ngoại lệ — ví dụ người cao nhưng gầy, hoặc người tập gym có vai ngực rộng — để đề xuất đúng size áo, quần hay giày kèm lời giải thích rõ ràng.
>
> Tiếp theo, khi khách tải ảnh cá nhân lên thử đồ, toàn bộ quá trình phân vùng trang phục bằng `SegFormer ONNX` và ghép vải bằng `CatVTON` đều chạy 100% trên worker cục bộ cổng `:4019` với **chi phí Cloud API bằng `0 đồng`**, kết hợp bộ nhớ đệm `SHA-256` phản hồi tức thì. Quan trọng nhất là cam kết quyền riêng tư: đúng **15 phút (`900 giây`)** sau phiên thử, tác vụ nền tự động xóa vĩnh viễn ảnh khách hàng khỏi MinIO, Redis và xóa trắng dấu vết định danh trong cơ sở dữ liệu. Còn với những khách hàng vẫn muốn tận tay sờ chất vải trước khi quyết định, TryVibe kết nối họ trực tiếp ra chuỗi Showroom vật lý ở slide số 7."

---

## Slide 7: Thương Mại O2O Đa Kênh — Hệ Thống Showroom Động & Đặt Giữ Hàng Tại Quầy `0 VNĐ`

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **THƯƠNG MẠI O2O ĐA KÊNH: SHOWROOM ĐỘNG & ĐẶT GIỮ MẪU TẠI QUẦY `0 VNĐ`**
- **Thông điệp trọng tâm:** *Kết nối liền mạch tồn kho trực tuyến với mạng lưới cửa hàng vật lý — khách giữ sẵn đúng size `0 VNĐ` gần nhà nhất, doanh nghiệp chặn đứng rủi ro găm hàng ảo.*
- **4 Cụm Nghiệp Vụ O2O Cốt Lõi:**
  - **Danh Bạ Showroom Động & Kiểm Kho Sống Theo Size (`/cua-hang` & PDP):** Đồng bộ trực tiếp danh sách chi nhánh công khai, giờ mở cửa, cờ hỗ trợ *Giao hỏa tốc 2H* và lượng tồn khả dụng theo từng Màu/Size (`S–XXL`, `29–36`, `39–45`) tại từng Quận/Huyện.
  - **Định Vị Haversine & Đề Xuất Chi Nhánh Gần Nhất (`Geo-Fallback`):** Khi khu vực khách tìm tạm hết size, thuật toán khoảng cách mặt cầu **Haversine** tự động quét tọa độ WGS84 để gợi ý ngay các Showroom lân cận gần nhất còn hàng kèm khoảng cách `km` và chỉ đường Google Maps.
  - **Đặt Giữ Hàng Tại Quầy `0 VNĐ` (`RESERVE_IN_STORE` · `24–48h`):** Tạo phiếu giữ mẫu mã `ORD-RSV` với chi phí đặt cọc `0 VNĐ`, khóa tồn kho riêng cho khách đến ướm thử và cấp mã QR Check-in xuất trình tại quầy POS; worker nền tự động thu hồi và nhả tồn kho ngay khi hết hạn giữ.
  - **Chốt Chặn Chống Găm Hàng (`Anti-Hoarding`) & Điều Hướng Đa Sàn:** Ràng buộc cứng tối đa `2` đơn giữ mở/SĐT, tối đa `3` SKU/đơn, miễn áp dụng cho hàng **Flash Sale** hoặc **tồn cuối chi nhánh (`< 2` chiếc)**, và tạm khóa `7 ngày` nếu bỏ hẹn `NO_SHOW` (`≥ 2` lần/30 ngày); đồng thời tự động bật/ẩn link mua đa sàn (*Web / Shopee / TikTok Shop / Zalo*) theo tồn kho sống.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (2 Tầng: Tầng trên Minh họa Giao diện & Quy tắc Chống găm hàng – Tầng dưới Sơ đồ Luồng O2O):**
  - **Góc trên bên trái (55%):** Ảnh chụp trang `/cua-hang` hoặc hộp kiểm kho Showroom trên trang sản phẩm `/san-pham/[slug]`, nổi bật khoảng cách `km` Haversine, nhãn *"Còn hàng"* màu xanh `#15803D` và nút **"Giữ mẫu 0₫ tại cửa hàng"**.
  - **Góc trên bên phải (45%):** Bảng tóm tắt **"5 Chốt chặn Anti-Hoarding bảo vệ tồn kho"** đóng khung sắc nét (`≤ 2 đơn mở/SĐT` · `≤ 3 SKU/đơn` · `Tồn chi nhánh ≥ 2` · `Chặn hàng Flash Sale` · `2 lần NO_SHOW khóa 7 ngày`).
  - **Tầng dưới (100%):** Sơ đồ quyết định `Geo-Fallback` & vòng đời giữ hàng `0 VNĐ`.
- **Sơ đồ Luồng Định vị Haversine & Vòng đời Giữ hàng `0 VNĐ` (Mermaid):**

```mermaid
flowchart LR
    Check["Khách chọn Size & Quận/Huyện (:3000 / Đa kênh)"] --> Stock{"Chi nhánh chọn còn đủ tồn (>= 2)?"}
    Stock -->|"Đủ tồn & Không Flash Sale"| Guard["Kiểm duyệt 5 chốt chặn Anti-Hoarding"]
    Stock -->|"Hết size tại Quận chọn"| Geo["Haversine Geo-Fallback: Đề xuất Showroom gần nhất còn size"]
    Geo --> Guard
    Guard --> Hold["Phát hành đơn giữ 0 VNĐ (ORD-RSV · Giữ 24-48h + QR POS)"]
    Hold --> Outcome{"Khách ghé quầy trong hạn?"}
    Outcome -->|"Check-in tại POS"| PosDone["Chốt đơn SHOWROOM_POS & Cấp biên lai số"]
    Outcome -->|"Quá hạn (NO_SHOW)"| Release["Worker tự nhả tồn kho & Ghi nhận điểm cảnh báo SĐT"]
```

- **URL màn hình thực tế cần chụp trên hệ thống sống (`:3000`):**
  - Trang Hệ thống Cửa hàng O2O động + Kiểm tra tồn kho theo mẫu & định vị gần nhất: `http://localhost:3000/cua-hang`
  - Khung Kiểm kho chi nhánh, Đặt giữ mẫu `0₫` & Điều hướng kênh mua trên Chi tiết sản phẩm: `http://localhost:3000/san-pham/<slug>`

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Không chỉ mạnh về trực tuyến, TryVibe giải quyết trọn vẹn bài toán **Thương mại hợp kênh O2O** giữa Website, mạng xã hội và chuỗi Showroom vật lý. Trên trang Hệ thống cửa hàng `/cua-hang` cũng như ngay tại từng trang sản phẩm, khách hàng xem được tồn kho thực tế của đúng màu, đúng size tại từng quận huyện. Nếu cửa hàng gần nhà vừa hết size, thuật toán địa lý **Haversine `Geo-Fallback`** lập tức tính khoảng cách thực tế để đề xuất chi nhánh lân cận gần nhất đang còn sẵn mẫu.
>
> Khách có thể bấm **Đặt giữ mẫu tại quầy với giá `0 VNĐ`** trong `24 đến 48 giờ` để ghé thử trực tiếp. Để ngăn chặn triệt để tình trạng đối thủ hoặc khách ảo đặt giữ làm tê liệt hàng bán, hệ thống tích hợp 5 lớp `Anti-Hoarding`: giới hạn tối đa 2 đơn mở mỗi số điện thoại, 3 SKU mỗi đơn, không cho giữ chiếc cuối cùng hay hàng Flash Sale, tự động nhả tồn khi hết hạn và tạm khóa 7 ngày nếu bỏ hẹn quá 2 lần. Song song đó, hệ thống liên kết đa sàn Web, Shopee, TikTok, Zalo cũng tự động ẩn link ngay khi SKU hết tồn kho sống. Tiếp theo, hãy xem quá trình thanh toán và chứng từ pháp lý số khép lại đơn hàng ra sao ở slide số 8."

---

## Slide 8: Thanh Toán Tự Động Đa Kênh, Chứng Từ Pháp Lý Số & Bảo Hành 365 Ngày

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **THANH TOÁN TỰ ĐỘNG 24/7, CHỨNG TỪ PHÁP LÝ SỐ & BẢO HÀNH 365 NGÀY**
- **Thông điệp trọng tâm:** *Khép kín hành trình mua sắm bằng thanh toán QR đối soát tự động trong 5–15 giây, bộ đôi Biên lai ký số – Hóa đơn GTGT chuẩn Thông tư 78 và hậu mãi tự phục vụ 365 ngày.*
- **4 Cụm Năng Lực Tài Chính & Hậu Mãi Khép Kín:**
  - **Thanh Toán Lưới 12 Cột D2C Tối Ưu Chuyển Đổi (`/thanh-toan`):** Thiết kế 3 bước mạch lạc (*Giao vận thông minh & Hỏa tốc 2H → Gói quà/Ưu đãi → Thanh toán & VAT*), tự động cộng dồn chiết khấu **Thẻ VIP trọn đời (`5%–15%`)**, Voucher/Combo và **Freeship toàn quốc từ `50.000₫`**.
  - **Đối Soát Tự Động VietQR NAPAS 247 & Đa Cổng:** Sinh mã **VietQR EMVCo (SePay MB Bank / PayOS)** nhúng sẵn số tiền và mã tham chiếu đơn hàng, khớp lệnh tự động `24/7` qua Webhook + Poller đẩy kết quả tức thì qua WebSocket; hỗ trợ trọn vẹn **VNPay**, **Ví MoMo** và **COD** (có kiểm soát điểm tin cậy chống bom hàng).
  - **Biên Lai Ký Số `HMAC-SHA256` & Hóa Đơn GTGT `1C26TTR` (TT78):** Ngay khi thanh toán thành công, hệ thống tự động phát hành **Biên lai điện tử `BL-YYYY-XXXXXX`** (quét QR tại `/bien-lai/[token]` kiểm định chữ ký số chống làm giả) và **Hóa đơn điện tử GTGT ký hiệu `1C26TTR`** chuẩn Thông tư 78 (tính thuế `Zero-Variance VAT`, xuất XML/PDF và tự động điều chỉnh khi hoàn tiền).
  - **Tra Cứu Không Cần Đăng Nhập & Hậu Mãi RMA / Bảo Hành 365 Ngày:** Cổng `/tra-cuu-don-hang` và `/don-hang/[code]` cho phép theo dõi kiện hàng đa kho, tải biên lai/hóa đơn và tự gửi yêu cầu **Đổi size / Đổi trả 14 ngày** (giữ sẵn SKU đổi, giao đổi 2 chiều tại cửa) cùng **Bảo hành đường may – phụ liệu 365 ngày** xuyên suốt từ PDP tới tài khoản cá nhân (`/tai-khoan`).

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Chia Đôi Trên – Dưới Kết Hợp Thẻ Chứng Từ Số):**
  - **Phần trên bên trái (50%):** Ảnh chụp giao diện `/thanh-toan` lưới 12 cột (7 cột bước thanh toán bên trái + 5 cột tóm tắt đơn hàng đã trừ VIP `5–15%` & khung mã VietQR SePay bên phải).
  - **Phần trên bên phải (50%):** Ghép 2 thẻ minh họa trực quan: (1) Trang xác thực Biên lai điện tử `/bien-lai/[token]` với huy hiệu xanh *"Chữ ký số HMAC-SHA256 hợp lệ"* và (2) Khung trạng thái *Bảo hành 365 ngày & Đổi trả 14 ngày* trên trang chi tiết đơn `/don-hang/[code]`.
  - **Phần dưới (100%):** Sơ đồ khép kín từ Thanh toán → Đối soát → Phát hành chứng từ → Hậu mãi RMA 365 ngày.
- **Sơ đồ Chu trình Thanh toán Tự động, Chứng từ Số & Hậu mãi 365 Ngày (Mermaid):**

```mermaid
flowchart LR
    Checkout["Thanh toán 12 cột (/thanh-toan): VIP 5-15% + Voucher + Freeship"] --> Pay["VietQR NAPAS 247 (SePay/PayOS) · VNPay · MoMo · COD"]
    Pay --> Reconcile["Đối soát Webhook/Poller 5-15s & Đồng bộ WebSocket"]
    Reconcile --> Docs["Cấp Biên lai BL-YYYY-XXXXXX (QR HMAC) & Hóa đơn GTGT 1C26TTR (TT78)"]
    Docs --> Aftercare["Tra cứu không cần đăng nhập (/tra-cuu-don-hang) · Đổi trả 14 ngày & Bảo hành 365 ngày"]
```

- **URL màn hình thực tế cần chụp trên hệ thống sống (`:3000`):**
  - Giỏ hàng chi tiết & Giao diện Thanh toán lưới 12 cột: `http://localhost:3000/gio-hang` và `http://localhost:3000/thanh-toan`
  - Cổng Xác thực Biên lai điện tử ký số qua mã QR: `http://localhost:3000/bien-lai/<token>`
  - Cổng Tra cứu đơn hàng & bảo hành không cần đăng nhập: `http://localhost:3000/tra-cuu-don-hang`
  - Chi tiết hành trình đơn hàng, tải PDF chứng từ thuế & tạo yêu cầu Đổi size / Bảo hành RMA: `http://localhost:3000/don-hang/<code>` và `http://localhost:3000/tai-khoan`

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Bước cuối cùng khép lại trải nghiệm khách hàng B2C là **Thanh toán tự động, Chứng từ pháp lý số và Hậu mãi 365 ngày**. Tại trang `/thanh-toan`, bố cục lưới 12 cột giúp khách hoàn tất đơn hàng cực nhanh, tự động áp dụng chiết khấu hạng thẻ VIP trọn đời từ `5% đến 15%`, cộng gộp voucher và miễn phí vận chuyển toàn quốc cho đơn từ `50.000 đồng`. Khi chọn chuyển khoản, mã **VietQR chuẩn NAPAS 247 qua SePay và PayOS** tự điền chính xác số tiền lẫn mã đơn; ngay khi khách bấm chuyển trên ngân hàng, hệ thống tự đối soát trong vài giây mà không cần chụp ảnh màn hình chờ nhân viên duyệt, bên cạnh VNPay, MoMo và COD có chấm điểm tin cậy.
>
> Ngay lập tức, khách nhận được **Biên lai điện tử `BL-YYYY-XXXXXX`** tích hợp mã QR kiểm định chữ ký `HMAC-SHA256` chống giả mạo và **Hóa đơn GTGT ký hiệu `1C26TTR`** chuẩn Thông tư 78. Sau mua hàng, dù không cần đăng nhập, khách vẫn tra cứu được vận đơn đa kho tại `/tra-cuu-don-hang`, tự bấm đổi size nhanh trong `14 ngày` và kích hoạt quyền lợi **bảo hành 365 ngày**. Và để vận hành trơn tru toàn bộ trải nghiệm khách hàng vừa rồi ở quy mô lớn, xin mời Hội đồng bước sang phần tiếp theo: Hệ điều hành Quản trị ERP Admin Portal ở cổng `:3001`."

---

## Slide 9: Trung Tâm CSKH Đa Kênh Bảo Mật, Thị Giác CPU Khử PII & `@TryVibe AI Whisper`

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **TRUNG TÂM CSKH ĐA KÊNH BẢO MẬT, THỊ GIÁC CPU KHỬ PII & `@TryVibe AI Whisper`**
- **Thông điệp trọng tâm:** *Hợp nhất 5 kênh hội thoại khách hàng về một bàn trực duy nhất — tự động bảo vệ dữ liệu nhạy cảm bằng thị giác máy tính `100% CPU` và tham mưu nghiệp vụ ẩn theo thời gian thực.*
- **4 Cụm Nội Dung & Chỉ Số Nghiệp Vụ Cốt Lõi:**
  - **Bàn Trực Đa Kênh Tốc Độ Cao (`ACK-First < 50ms`):** Gom hội thoại từ Website (`:3000`), Zalo OA, Facebook Messenger, Shopee và TikTok Shop; tự động gom tin nhắn rời rạc trong cửa sổ `1,8 giây`, đo gia tốc bức xúc khách hàng (`Frustration Trajectory`) để đẩy ca nóng lên đầu hàng đợi và chia ca tự động `Least-Active` theo giới hạn tải từng nhân viên.
  - **Tư Vấn Hybrid RAG `768d` & Khiên An Toàn AI 8 Lớp:** Kết hợp tìm kiếm từ khóa `BM25` + vector ngữ nghĩa `pgvector` HNSW trên `rag_vector_db`, đi qua `8-Layer AI Safety Harness` (chống Prompt Injection, chặn rò rỉ giá vốn Layer-5, mã hóa lưu trữ hội thoại `AES-256-GCM` + `HMAC-SHA256`).
  - **Thị Giác `100% CPU` (`0 MB VRAM`) Khử PII Tự Động:** Pipeline `jsQR` + `RapidOCR` quét 4 góc xoay (`0° / 90° / 180° / 270°` kèm cơ chế `Early-Exit 0°` siêu tốc) tự động bóc sạch EXIF, phủ mờ toàn khung thẻ CCCD/CMND khách gửi nhầm (`sigma = 36`, không lưu ảnh gốc) và che cục bộ SĐT/STK trên biên lai thanh toán trước khi đối chiếu đơn `Zero-IDOR`.
  - **Cố Vấn Nội Bộ Ẩn `@TryVibe AI Whisper`:** Kênh tham mưu cô lập hiển thị 2 lớp ngay trong khung chat giúp nhân viên gõ `@TryVibe` để tra tức thì trạng thái đơn, tồn kho size đổi và quy chế đổi size `14 ngày` / bảo hành `365 ngày` mà khách hàng tuyệt đối không nhìn thấy.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Chia 2 cột tỷ lệ 55% – 45%):**
  - **Nửa trái (55%):** Đặt ảnh chụp màn hình thực tế phân hệ **Tin nhắn CSKH** (`http://localhost:3001/admin/chatbot-sessions`) đang mở một phiên hội thoại đa kênh có thẻ tham mưu ẩn màu hổ phách **`@TryVibe AI Whisper`** và ảnh biên lai đã được che mờ PII tự động; góc dưới chèn ảnh thu nhỏ **Trạm Kết Nối Đa Kênh MXH & Sàn** tại `http://localhost:3001/admin/agency-settings`.
  - **Nửa phải (45%):** Đặt 4 thẻ chỉ số (`ACK < 50ms`, `0 MB VRAM Vision`, `Hybrid RAG 768d`, `Cô lập Whisper 2 lớp`) phía trên và sơ đồ luồng xử lý bên dưới.
- **Sơ đồ luồng kiến trúc CSKH & Khử PII trên CPU (Mermaid):**

```mermaid
flowchart LR
    Ch["5 Kênh Hội thoại (Web, Zalo, FB, Shopee, TikTok)"] --> Ack["Webhook ACK-First (< 50ms) & Gom tin 1,8s"]
    Ack --> Vis["Thị giác 100% CPU (jsQR + RapidOCR 0/90/180/270 độ)"]
    Vis -->|"Ảnh CCCD gửi nhầm"| BlurAll["Phủ mờ toàn khung & Hủy byte gốc"]
    Vis -->|"Ảnh biên lai / Mã đơn"| MaskPii["Che SĐT, STK & Đối chiếu đơn Zero-IDOR"]
    BlurAll --> Route["Đo bức xúc & Phân ca Least-Active"]
    MaskPii --> Route
    Route --> Desk["Bàn trực CSKH (:3001/admin/chatbot-sessions)"]
    Desk <-->|"Cô lập hiển thị 2 lớp"| Whisper["Cố vấn ẩn @TryVibe AI Whisper (Hybrid RAG 768d)"]
```

- **Ảnh chụp màn hình cần lấy trên Admin Portal (`:3001`):**
  - Màn hình chính: `http://localhost:3001/admin/chatbot-sessions` (hiển thị thanh tải nhân viên trực ca `Least-Active`, danh sách ca nóng ưu tiên SLA ở cột trái, khung hội thoại có thẻ `@TryVibe AI Whisper` ở giữa và hồ sơ đơn hàng đối chiếu ở cột phải).

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Bước sang không gian quản trị nội bộ trên cổng `:3001`, bài toán đầu tiên mà mọi chuỗi thời trang đa kênh đau đầu là tin nhắn khách hàng đổ về phân mảnh từ Website, Zalo OA, Messenger cho tới Shopee và TikTok Shop. Tại phân hệ **Tin nhắn CSKH**, TryVibe hợp nhất toàn bộ 5 kênh về một bàn trực thời gian thực với kiến trúc `ACK-First dưới 50 mili-giây` và gom tin nhắn rời `1,8 giây`, kết hợp đo gia tốc bức xúc của khách để tự động đẩy ca khiếu nại nóng lên đầu hàng đợi cho nhân viên đang rảnh nhất theo thuật toán `Least-Active`.
>
> Điểm khác biệt cốt lõi về an toàn dữ liệu nằm ở pipeline **Thị giác máy tính chạy 100% trên CPU, không tốn một megabyte VRAM nào** để nhường trọn GPU cho thử đồ ảo và LLM. Ngay khi khách gửi ảnh vào khung chat, hệ thống quét QR và `RapidOCR` đủ 4 góc xoay `0, 90, 180, 270 độ` với cơ chế thoát sớm `Early-Exit` ở góc `0 độ`: nếu phát hiện khách gửi nhầm thẻ Căn cước công dân, ảnh bị phủ mờ toàn bộ ngay trên RAM và không lưu bất kỳ byte gốc nào xuống đĩa; nếu là ảnh biên lai chuyển khoản, hệ thống tự che số điện thoại, số tài khoản rồi mới đối chiếu mã đơn chống giả mạo `Zero-IDOR`. Trong lúc chat, nhân viên chỉ cần gõ `@TryVibe` để gọi cố vấn ẩn **AI Whisper** tra tồn kho size đổi và quy chế hậu mãi ngay tại chỗ mà khách hàng hoàn toàn không nhìn thấy. Từ bàn trực CSKH này, mọi yêu cầu đặt hàng và đổi trả đều nối thẳng vào lõi vận hành ERP ở slide tiếp theo."

---

## Slide 10: ERP Nội Bộ (Phần 1) — Đơn Hàng Đa Kênh (OMS/POS), Thu Mua (`PO/GRN/RTV`) & Kho WMS (`Moving WAC`)

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **ERP NỘI BỘ (PHẦN 1): ĐƠN HÀNG (OMS/POS), THU MUA (`PO/GRN/RTV`) & KHO WMS (`Moving WAC`)**
- **Thông điệp trọng tâm:** *Khép kín chuỗi cung ứng thời trang O2O từ quầy thu ngân Showroom đến kho trung tâm với cơ chế chống bán âm kho 2 tầng và hạch toán giá vốn tự động.*
- **4 Cụm Nội Dung & Chỉ Số Nghiệp Vụ Cốt Lõi:**
  - **Bàn Trực Hôm Nay (`/admin/dashboard`):** Trung tâm điều phối ca trực thời gian thực — cảnh báo tức thì đơn chờ đóng gói, giao dịch thanh toán trễ cần hoàn tiền, phiếu đổi trả RMA, SKU chạm đáy tồn kho và phễu chuyển đổi từ Thử đồ AI sang Đơn hàng thực thu.
  - **Đơn Hàng Đa Kênh, POS & O2O (`/admin/orders`):** Hợp nhất đơn Online, tạo đơn **POS bán lẻ tại quầy**, đơn **giữ mẫu thử tại Showroom `0₫`**, tách kiện xuất hàng đa kho `1:N`, in phiếu nhặt hàng & vận đơn AWB (`GHN`, `GHTK`, `AhaMove`, `ViettelPost`), kiểm tra ảnh đóng gói hộp quà và xử lý đổi trả RMA đa dòng kèm đối soát COD.
  - **Chu Trình Thu Mua 5 Bước (`/admin/procurement`):** Quản lý hồ sơ Nhà cung cấp (`SLA / MOQ / OTIF`) → Lập đơn mua hàng **PO** đa SKU (hỗ trợ xuất phiếu đặt hàng gửi Zalo) → Nghiệm thu nhập kho **GRN** → Xuất trả hàng lỗi về xưởng **RTV** → Quyết toán công nợ phải trả bằng mã **VietQR**.
  - **Kho WMS 5 Rổ Tồn & Giá Vốn `Moving WAC` (`/admin/inventory`):** Tách bạch 5 trạng thái tồn (`Khả dụng`, `Giữ chỗ 15p`, `Đã chốt`, `Đang chuyển kho`, `Hàng lỗi`), chuyển kho 2 bước, kiểm kê định kỳ, khóa chống âm kho `Redis Lua + SELECT FOR UPDATE`, sổ cái bất biến `inventory_ledger` và tính giá vốn **`Moving WAC`** kết hợp theo dõi tuổi tồn theo lô **`FIFO`**.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Lưới điều hành 2 tầng + Chu trình cung ứng khép kín):**
  - **Phần trên (55%):** Ghép bộ đôi ảnh chụp màn hình sắc nét của phân hệ **Đơn Hàng, O2O & Đổi Trả** (`http://localhost:3001/admin/orders` — mở modal tạo đơn POS tại quầy hoặc bảng vận đơn AWB) bên cạnh phân hệ **Tồn Kho & Điều Chuyển** (`http://localhost:3001/admin/inventory` — hiển thị 5 cột rổ tồn kho, thẻ tuổi tồn FIFO `0–90+` ngày và sổ cái `inventory_ledger`).
  - **Phần dưới (45%):** Đặt sơ đồ luồng vận hành liên thông `PO → GRN → WMS 5 Rổ Tồn → OMS/POS → RMA/RTV` kèm 3 huy hiệu kỹ thuật: `Chống âm kho Redis Lua + Row Lock` · `Sổ cái bất biến inventory_ledger` · `Tự động tính lại Moving WAC`.
- **Sơ đồ luồng nghiệp vụ Chuỗi cung ứng & OMS/WMS (Mermaid):**

```mermaid
flowchart LR
    Sup["Nhà cung cấp (SLA, MOQ)"] -->|"Đặt mua PO"| Grn["Nghiệm thu GRN (Cập nhật Moving WAC)"]
    Grn -->|"Hàng lỗi xưởng"| Rtv["Xuất trả RTV & Đối trừ công nợ VietQR"]
    Grn -->|"Ghi sổ inventory_ledger"| Wms["Kho WMS 5 Rổ Tồn (Khóa Redis Lua + SELECT FOR UPDATE)"]
    Wms <-->|"Chuyển kho 2 bước"| Show["Kho Trung tâm & Chuỗi Showroom"]
    Wms -->|"Tách kiện 1:N & In AWB"| Oms["OMS Đa kênh, POS Tại quầy & Giữ mẫu O2O 0₫"]
    Oms -->|"Đổi size / Hoàn kho"| Rma["Xử lý RMA Đa dòng & Đối soát COD"]
    Rma -->|"Nhập lại kho / Đánh dấu lỗi"| Wms
```

- **Ảnh chụp màn hình cần lấy trên Admin Portal (`:3001`):**
  - `http://localhost:3001/admin/dashboard` (*Bàn Trực Hôm Nay*), `http://localhost:3001/admin/orders` (*Đơn Hàng, O2O & Đổi Trả*), `http://localhost:3001/admin/procurement` (*Mua Hàng & Nhập Kho*), `http://localhost:3001/admin/inventory` (*Tồn Kho & Điều Chuyển*).

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Không chỉ dừng ở trải nghiệm mặt tiền bắt mắt, TryVibe sở hữu một lõi vận hành ERP bán lẻ thực chiến được thiết kế sát với quy trình của các thương hiệu thời trang đa cửa hàng tại Việt Nam. Đầu mỗi ca làm việc, quản lý mở **Bàn Trực Hôm Nay** để nắm ngay danh sách việc khẩn cần xử lý trong ca mà không phải lật tìm từng bảng.
>
> Tại phân hệ **Đơn Hàng, O2O & Đổi Trả**, nhân viên xử lý trên cùng một màn hình cả đơn đặt Online, đơn **bán lẻ POS trực tiếp tại quầy**, lẫn đơn **giữ mẫu thử tại Showroom `0₫`**; hệ thống hỗ trợ tách kiện xuất hàng từ nhiều kho `1:N`, kết nối in vận đơn AWB với GHN, GHTK, AhaMove, ViettelPost và đối soát dòng tiền COD. Phía hậu cần, phân hệ **Mua Hàng** và **Kho WMS** nối liền mạch từ đơn đặt xưởng **PO**, phiếu nghiệm thu nhập kho **GRN**, phiếu trả hàng lỗi **RTV** đến thanh toán công nợ nhà cung cấp qua **VietQR**. Đặc biệt, kho được chia chặt thành **5 rổ tồn riêng biệt**, bảo vệ bằng khóa chống bán âm kho 2 tầng `Redis Lua` kết hợp `SELECT FOR UPDATE` của PostgreSQL. Mọi biến động nhập – xuất – chuyển kho 2 bước đều ghi vào sổ cái bất biến `inventory_ledger`, tự động tính lại giá vốn bình quân gia quyền di động `Moving WAC` và phân tích tuổi tồn theo lô `FIFO`, tạo nền tảng số liệu chính xác tuyệt đối cho bài toán tăng trưởng và báo cáo tài chính ở slide kế tiếp."

---

## Slide 11: ERP Nội Bộ (Phần 2) — Trưng Bày, Tăng Trưởng Marketing, KOL Affiliate, Khách VIP & Tài Chính P&L

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **ERP NỘI BỘ (PHẦN 2): TRƯNG BÀY, MARKETING, KOL AFFILIATE, KHÁCH VIP & TÀI CHÍNH P&L**
- **Thông điệp trọng tâm:** *Hoàn chỉnh hệ sinh thái **4 nhóm / 12 phân hệ quản trị** — thúc đẩy doanh số đa kênh nhưng luôn khóa chặt biên lợi nhuận gộp và đối khớp sổ cái tài chính sai số `0 VNĐ`.*
- **5 Cụm Nội Dung & Chỉ Số Nghiệp Vụ Cốt Lõi:**
  - **Sản Phẩm SPU/SKU & Sân Khấu Trưng Bày (`/admin/catalog`, `/admin/hero-stage`):** Quản trị ma trận `SPU → Màu → SKU`, chuẩn hóa ảnh trang phục phẳng cho VTON, bảng thông số đo size vật lý; điều phối trực quan Hero Video trang chủ `:3000`, bộ sưu tập Lookbook người mẫu, bài viết Gu Mặc & cấu hình SEO 2.0 / Product Feeds.
  - **Flash Sale & Voucher Bảo Vệ Biên Lãi (`/admin/campaigns-flash-sale`):** Lên lịch chiến dịch theo khung giờ giới hạn định mức từng SKU và phát hành mã Voucher tích hợp chốt chặn **`Margin Guard ≥ 15%`** — tự động cảnh báo và chặn mọi chương trình giảm giá xâm phạm biên lợi nhuận gộp an toàn.
  - **Đại Lý KOL/Affiliate & Chăm Sóc VIP RFM (`/admin/affiliates`, `/admin/customers`):** Trình tạo link UTM, theo dõi đơn Seeding, đối soát hoa hồng `14 ngày` sau khi trừ đơn hoàn RMA (tự tính khấu trừ thuế TNCN PIT & ROAS); phân hạng 6 cấp thẻ VIP Loyalty, phân khúc khách hàng **RFM 6 nhóm**, duyệt đánh giá chấm điểm cảm xúc NLP và quản trị tri thức FAQ cho AI.
  - **Sổ Cái Thanh Toán, HĐĐT TT78 & Thác Lợi Nhuận P&L 4 Tầng (`/admin/payments`):** Đối soát tự động VietQR/SePay, VNPay, MoMo, COD và hoàn tiền; phát hành biên lai & **Hóa đơn điện tử Thông tư 78 (`1C26TTR`)** khóa bất biến cấp PostgreSQL Trigger; báo cáo **Thác P&L 4 tầng** (*GMV → Doanh thu thuần → Lợi nhuận gộp → Lãi đóng góp Contribution Margin*) từ SQL Materialized Views sai số `0 VNĐ` (tự ẩn giá vốn theo phân quyền Layer-5 RBAC).
  - **Quản Trị Hệ Thống Không Chạm Code (`/admin/agency-settings`):** Cấu hình pháp lý cửa hàng, tài khoản ngân hàng NAPAS VietQR, cổng vận chuyển, kết nối MXH/Sàn và phân quyền 5 vai trò nhân sự có bảo vệ xác thực bước cao `Step-up 2FA`.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Trọng tâm Thác P&L + 4 mảnh ghép Tăng trưởng xung quanh):**
  - **Khung chính bên trái (55%):** Đặt ảnh chụp màn hình **Thác Lợi Nhuận P&L 4 Tầng & Sổ Cái Thanh Toán / HĐĐT TT78** tại `http://localhost:3001/admin/payments`, làm nổi bật 4 thanh thác từ GMV xuống Lãi đóng góp ròng và nhãn đối khớp `0 VNĐ`.
  - **Khung bên phải (45%):** Đặt sơ đồ thác tài chính 4 tầng và 2 ảnh chụp thu nhỏ của **Khuyến Mãi & Flash Sale** (`http://localhost:3001/admin/campaigns-flash-sale`) cùng **Cài Đặt Hệ Thống & Nhân Sự** (`http://localhost:3001/admin/agency-settings`).
- **Sơ đồ luồng Thác Lợi Nhuận P&L 4 Tầng (Mermaid):**

```mermaid
flowchart TD
    T1["Tầng 1: Tổng giá trị đơn hợp lệ (GMV)"] -->|"Trừ Voucher, Combo, Điểm VIP & Hoàn tiền RMA"| T2["Tầng 2: Doanh thu thuần (Net Revenue - Khớp sổ cái 0 VNĐ)"]
    T2 -->|"Trừ Giá vốn thực xuất Moving WAC (Bảo vệ bởi Layer-5 RBAC)"| T3["Tầng 3: Lợi nhuận gộp (Gross Profit - Chốt chặn Margin Guard >= 15%)"]
    T3 -->|"Trừ Trợ giá Ship, Phí cổng TT, Bao bì, Hoa hồng KOL & Hao hụt RMA"| T4["Tầng 4: Lãi đóng góp thực (Contribution Margin)"]
```

- **Ảnh chụp màn hình cần lấy trên Admin Portal (`:3001`):**
  - Trọng tâm: `http://localhost:3001/admin/payments` (*Thác P&L 4 tầng + Sổ cái VietQR/SePay & HĐĐT TT78*), kết hợp `http://localhost:3001/admin/campaigns-flash-sale`, `http://localhost:3001/admin/affiliates`, `http://localhost:3001/admin/customers` và `http://localhost:3001/admin/agency-settings`.

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Mảnh ghép thứ hai hoàn thiện trọn vẹn **4 nhóm chức năng với 12 phân hệ quản trị** trên Admin Portal là động cơ tăng trưởng thương mại gắn liền kỷ luật tài chính. Đội ngũ thương mại có thể cập nhật ma trận sản phẩm `SPU/SKU`, làm mới sân khấu Hero Video và Lookbook trang chủ, mở chiến dịch **Flash Sale** giới hạn suất mua, hoặc quản lý mạng lưới **KOL Affiliate** với kỳ đối soát hoa hồng `14 ngày` tự động trừ lùi đơn hoàn trả và tính thuế thu nhập cá nhân. Song song, phân hệ **Khách VIP & FAQ AI** tự động gom nhóm khách hàng theo ma trận `RFM 6 phân khúc` để tái chăm sóc đúng thời điểm.
>
> Điểm đắt giá nhất với chủ doanh nghiệp nằm ở kỷ luật bảo vệ lợi nhuận: mọi mã giảm giá đều phải vượt qua chốt **`Margin Guard tối thiểu 15%`** để không bao giờ khuyến mãi lẹm vào vốn. Cuối ngày, toàn bộ giao dịch VietQR, SePay, COD và **Hóa đơn điện tử chuẩn Thông tư 78** khóa bất biến bằng Database Trigger đều đổ về **Thác lợi nhuận P&L 4 tầng** tính trực tiếp từ SQL Materialized Views với độ lệch `0 đồng` — bóc tách minh bạch từ GMV, Doanh thu thuần, Lợi nhuận gộp cho tới Lãi đóng góp thực tế sau phí vận chuyển và hoa hồng KOL, đồng thời tự động che toàn bộ cột giá vốn đối với nhân viên không có thẩm quyền. Và toàn bộ khối dữ liệu đồ sộ này lại có thể được điều hành chỉ bằng những câu hỏi tiếng Việt tự nhiên qua trợ lý `MCP Copilot` ở slide số 12."

---

## Slide 12: Trợ Lý Điều Hành Quản Trị `MCP Copilot` — Biểu Đồ BI Trực Tiếp & Phê Duyệt `100% HITL + 2FA`

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **TRỢ LÝ ĐIỀU HÀNH `MCP COPILOT`: BIỂU ĐỒ BI TRỰC TIẾP & PHÊ DUYỆT `100% HITL + 2FA`**
- **Thông điệp trọng tâm:** *Biến dữ liệu vận hành thành biểu đồ BI trực quan và thẻ đề xuất định lượng Trước – Sau, nhưng giữ nguyên kỷ luật **`0` kết nối DB giao dịch trực tiếp** và **`100%` con người phê duyệt qua `2FA`**.*
- **4 Cụm Nội Dung & Chỉ Số Nghiệp Vụ Cốt Lõi:**
  - **Kiến Trúc MCP Cô Lập Tuyệt Đối (`transactionalDbConnections === 0`):** Ngăn kéo Trợ lý Điều hành trên `:3001` kết nối dịch vụ `mcp-copilot (:4010)` chạy mô hình nội bộ `Ollama qwen3.5:4b`; tuyệt đối không mở kết nối trực tiếp vào CSDL đơn/kho/tài chính mà ủy quyền hoàn toàn qua BFF `:4000` kèm kiểm soát phân quyền RBAC Layer-5.
  - **Hiểu Tiếng Việt Tự Nhiên & Dựng Biểu Đồ BI SVG Tức Thì:** Tự sửa lỗi chính tả, bóc tách mốc thời gian tương đối (*"7 ngày qua"*, *"tháng này"*) để vẽ trực tiếp **Biểu đồ BI SVG tương tác** ngay trong khung chat (Cột – Đường xu hướng doanh thu, Top SKU bán chạy kèm cảnh báo điểm đặt hàng `ROP`, Thác P&L 4 tầng và xuất tệp **CSV** 1 chạm).
  - **Thẻ Đề Xuất Định Lượng *Trước – Sau* (`NHAP_AI` & Vận Hành):** Tự động tổng hợp tín hiệu nhu cầu thử đồ ảo VTON kết hợp chỉ số `GMROI / MOQ / OTIF` để lập 5 loại thẻ đề xuất (`PROP-PO` nhập bù hàng `NHAP_AI`, `PROP-TRF` điều chuyển cân bằng tồn Showroom, `PROP-PRM` xả tồn lẻ size giữ `Margin Guard ≥ 15%`, `PROP-RMA` xử lý ngoại lệ đổi trả, `PROP-GOV` cập nhật danh mục/RAG) kèm bảng mô phỏng tác động *Trước – Sau* cho phép sửa nhanh số lượng ngay trên thẻ.
  - **Chốt Chặn Quyền Lực `100% HITL + 2FA`:** Mọi đề xuất AI khởi tạo ở trạng thái chờ duyệt (`PENDING_ADMIN_APPROVAL` / `NHAP_AI`); bắt buộc Quản trị viên đúng vai trò nhấn **Phê duyệt** và xác thực **`2FA` (`TOTP` / `Email OTP`)** mới thực thi giao dịch thật và ghi nhận mã kiểm toán `auditLogId` bất biến.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Trình diễn trực quan 2 trạng thái trong Ngăn kéo Copilot):**
  - **Cột trái (52%):** Ghép 2 ảnh chụp cận cảnh ngăn kéo **`McpCopilotDrawer`** mở bên phải màn hình `http://localhost:3001/admin/dashboard`: (1) Thẻ **`InlineCopilotChartCard`** đang hiển thị biểu đồ SVG tương tác + nút `↓ Xuất CSV`; (2) Thẻ **`AdminHitlProposalCard`** hiển thị bảng mô phỏng định lượng *Trước – Sau*, ô tinh chỉnh tham số và khung nhập mã **`2FA` (`TOTP` / `Email OTP`)** trước khi tạo phiếu PO thật.
  - **Cột phải (48%):** Đặt sơ đồ tuần tự `sequenceDiagram` thể hiện rõ ranh giới Zero-Trust giữa Quản trị viên, `MCP Copilot (:4010)` và `BFF (:4000)`.
- **Sơ đồ luồng phê duyệt bảo mật `100% HITL + 2FA` (Mermaid):**

```mermaid
sequenceDiagram
    actor Admin as Quản trị viên (Cổng 3001)
    participant Copilot as MCP Copilot (Cổng 4010 - qwen3.5:4b)
    participant BFF as BFF Gateway (Cổng 4000 - RBAC & 2FA)
    participant ERP as Dịch vụ Kho / Đơn / KM (Cổng 4004..4007)

    Admin->>Copilot: Hỏi tiếng Việt tự nhiên (Top bán chạy & gợi ý nhập bù tuần này)
    Copilot->>BFF: Gọi Tool BI Read-only kèm JWT (0 kết nối DB giao dịch trực tiếp)
    BFF->>ERP: Truy vấn số liệu & Tín hiệu cầu thử đồ VTON
    ERP-->>Copilot: Dữ liệu đã lọc giá vốn theo vai trò RBAC Layer-5
    Copilot-->>Admin: Vẽ Biểu đồ BI SVG + Thẻ đề xuất NHAP_AI (Mô phỏng Trước - Sau)
    Admin->>BFF: Tinh chỉnh số lượng, bấm Phê duyệt + Nhập mã 2FA (TOTP / Email OTP)
    BFF->>ERP: Xác thực 2FA hợp lệ -> Tạo phiếu PO thật & Ghi auditLogId bất biến
```

- **Ảnh chụp màn hình cần lấy trên Admin Portal (`:3001`):**
  - Mở `http://localhost:3001/admin/dashboard`, bấm nút mở ngăn kéo **Trợ lý Điều hành AI (`MCP Copilot`)** ở góc trên bên phải, chụp lượt hỏi BI sinh biểu đồ SVG và lượt đề xuất nhập hàng `NHAP_AI` đang mở cổng xác thực `2FA`.

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Khi hệ thống ERP đã có đầy đủ dữ liệu từ thử đồ ảo, tồn kho đến tài chính, câu hỏi đặt ra là làm sao để nhà quản lý ra quyết định nhanh nhất mà vẫn tuyệt đối an toàn trước rủi ro ảo giác của AI? Câu trả lời của TryVibe là ngăn kéo **Trợ lý Điều hành `MCP Copilot`** chạy mô hình nội bộ `Ollama qwen3.5:4b` ngay trên cổng `:3001`.
>
> Điểm kiến trúc then chốt là dịch vụ `mcp-copilot` có **bằng không kết nối trực tiếp vào cơ sở dữ liệu giao dịch** — mọi truy vấn đều phải đi qua cổng BFF `:4000` và chịu sự kiểm soát phân quyền Layer-5. Quản lý chỉ cần gõ câu hỏi tiếng Việt đời thường, AI tự hiểu mốc thời gian để dựng ngay **biểu đồ SVG tương tác** kèm nút xuất CSV ngay trong khung hội thoại. Xa hơn nữa, bằng cách kết hợp dữ liệu sản phẩm khách đang thử đồ ảo nhiều trên Storefront với tốc độ bán và tồn kho thực tế, AI tự lập thẻ đề xuất nhập bù hàng `NHAP_AI` hoặc xả hàng lẻ size có mô phỏng rõ các chỉ số *Trước và Sau* khi thực hiện. Tuy nhiên, AI không bao giờ được quyền tự ý tiêu tiền hay sửa giá: quản trị viên có thể chỉnh lại từng con số ngay trên thẻ và bắt buộc phải xác thực **2 lớp `2FA`** thì lệnh mới được thực thi và đóng dấu nhật ký kiểm toán. Và để chứng minh toàn bộ kiến trúc 12 slide vừa qua vận hành chuẩn xác trong thực tế, xin mời Hội đồng đến với slide tổng kết cuối cùng."

---

## Slide 13: Kết Quả Kiểm Chứng Thực Nghiệm, Giá Trị Thương Mại & Định Hướng Mở Rộng

### 1. Nội dung đặt lên Slide

- **Tiêu đề trên Slide:** **KẾT QUẢ KIỂM CHỨNG THỰC NGHIỆM, GIÁ TRỊ THƯƠNG MẠI & ĐỊNH HƯỚNG MỞ RỘNG**
- **Thông điệp trọng tâm:** *Nền tảng Thương mại Thử đồ AI & Retail ERP tự chủ hoàn toàn — kiểm định tự động `100% PASS`, vận hành với `0₫` chi phí Cloud AI API và sẵn sàng thương mại hóa cho doanh nghiệp bán lẻ Việt Nam.*
- **4 Cụm Nội Dung & Chỉ Số Tổng Kết:**
  - **Hệ Thống 5 Cổng Kiểm Định Tự Động (`./run --verify` — `100% PASS`):**
    1. `verify:ui`: Chuẩn hóa Design Tokens tối giản, phông `Be Vietnam Pro` tự chủ offline, cô lập vật lý 2 Portal & chống tràn bảng phân trang `100%`.
    2. `verify:db`: Cô lập **10/10 CSDL PostgreSQL 16** độc lập với `10` tài khoản `svc_*` tối thiểu quyền, khóa `REVOKE PUBLIC` & chỉ mục `pgvector` HNSW.
    3. `verify:arch`: Đảm bảo ranh giới BFF `:4000` (`0` DB import trực tiếp, JWT `RS256` + Redis revocation, WebSocket Replay `60s`) & kiến trúc Local AI `0₫`.
    4. `eval:ai`: Kiểm thử độ chính xác MCP Tools, kháng Prompt Injection, khử PII và khóa giá vốn Layer-5 trên `8-Layer AI Safety Harness`.
    5. `git:check-safe` + Bộ kiểm thử tự động **TypeScript & Python**: Chặn tuyệt đối rò rỉ khóa bí mật, dữ liệu sinh trắc học `900s` và bảo vệ toàn vẹn nghiệp vụ.
  - **Hiệu Quả Vận Hành Thực Chứng:** **`0₫` chi phí thuê bao Cloud AI API** (tự chủ trọn gói LLM/RAG, VTON LoRA & CPU OCR); khởi chạy toàn bộ hạ tầng + `12` dịch vụ backend/worker (`:4000..:4010, :4019`) + `2` cổng Web (`:3000`, `:3001`) chỉ với **1 lệnh `./run`** đa nền tảng (`Windows`, `macOS`, `Linux`, hỗ trợ cả Docker lẫn `LOCAL_DEV_HARNESS` không cần Docker).
  - **Hai Mô Hình Thương Mại Hóa Thực Tiễn:** **(1) Nền tảng D2C & O2O Thử Đồ Ảo** cho các chuỗi thời trang Việt Nam giúp tăng chuyển đổi và giảm tỷ lệ hoàn đơn sai kích cỡ; **(2) Giải pháp On-Premise Private AI ERP** triển khai trên hạ tầng riêng của doanh nghiệp, tuân thủ bảo vệ dữ liệu cá nhân và chuẩn HĐĐT Thông tư 78.
  - **3 Hướng Mở Rộng Tương Lai:** **(1) Voice AI Hotline thời gian thực** đồng bộ trực tiếp vào bàn trực CSKH đa kênh; **(2) Tinh chỉnh thích nghi `QLoRA / DPO`** từ lịch sử phê duyệt `HITL` của quản trị viên; **(3) Đồ thị chuỗi cung ứng `Supply-Chain GraphRAG`** dự báo nguyên phụ liệu và điều phối sản xuất đa xưởng.

### 2. Gợi ý Bố cục, Sơ đồ & Ảnh chụp Minh họa

- **Bố cục trình bày (Tổng kết 3 khối & Điểm nhấn Kết bài):**
  - **Dải trên cùng (Banner KPI nổi bật):** 4 con số thương hiệu cỡ lớn: `0₫ Chi phí Cloud AI` · `10 CSDL Cô lập (svc_*)` · `5/5 Cổng Kiểm định Xanh` · `1 Lệnh ./run Đa nền tảng`.
  - **Nửa trái bên dưới (50%):** Ảnh chụp màn hình Terminal chạy lệnh `./run --status` và `./run --verify` hiển thị toàn bộ các cổng kiểm định `PASS` màu xanh lá cạnh khung hình song song của Storefront (`http://localhost:3000`) và Admin Portal (`http://localhost:3001/admin/dashboard`).
  - **Nửa phải bên dưới (50%):** Sơ đồ tổng kết từ Kiểm định chất lượng → Thương mại hóa → Lộ trình mở rộng tương lai.
- **Sơ đồ tổng kết & lộ trình phát triển (Mermaid):**

```mermaid
flowchart LR
    subgraph Gates["5 Cổng Kiểm Định Tự Động (100% PASS)"]
        G1["verify:ui & verify:db (10 DB svc_*)"]
        G2["verify:arch & eval:ai (8-Layer Safety)"]
        G3["git:check-safe + Unit & Integration Tests"]
    end
    subgraph Value["Giá Trị Vận Hành & Thương Mại"]
        V1["0₫ Cloud AI API · Khởi chạy 1 lệnh ./run"]
        V2["Chuỗi Thời trang D2C O2O & Private AI ERP"]
    end
    subgraph Future["Định Hướng Mở Rộng Tiếp Theo"]
        F1["1. Voice AI Hotline Thời gian thực"]
        F2["2. Tinh chỉnh QLoRA / DPO từ lịch sử HITL"]
        F3["3. Đồ thị cung ứng Supply-Chain GraphRAG"]
    end
    Gates --> Value
    Value --> Future
```

- **Ảnh chụp màn hình cần lấy:**
  - Cửa sổ Terminal chạy `./run --verify` và `./run --status` đạt `PASS` toàn bộ, ghép song hành cùng giao diện `http://localhost:3000` và `http://localhost:3001/admin/dashboard`.

### 3. Kịch bản Lời thuyết trình (Speaker Notes)

> "Để khép lại bài thuyết trình, một hệ thống AI và ERP cấp doanh nghiệp chỉ thực sự có giá trị khi mọi cam kết kiến trúc đều được kiểm chứng bằng thước đo tự động. Toàn bộ nền tảng TryVibe được bảo vệ bởi **5 cổng kiểm định tự động** chạy qua một lệnh `./run --verify`: từ kiểm định giao diện không tràn trang, kiểm chứng cô lập `10 cơ sở dữ liệu PostgreSQL 16` với `10 tài khoản tối thiểu quyền`, kiểm toán kiến trúc BFF Zero-Trust, đánh giá khả năng kháng tấn công của khiên an toàn AI 8 lớp, cho tới cổng gác chống rò rỉ bí mật cùng bộ kiểm thử tự động TypeScript và Python đạt `100% PASS`.
>
> Về hiệu quả kinh tế, TryVibe vận hành với **`0 đồng` chi phí thuê bao Cloud AI API**, khởi chạy trọn bộ 12 dịch vụ backend và 2 cổng giao diện chỉ bằng một lệnh `./run` duy nhất trên cả Windows, macOS và Linux. Giải pháp sẵn sàng thương mại hóa ngay cho các chuỗi thời trang O2O Việt Nam hoặc triển khai mô hình **On-Premise Private AI ERP** bảo mật tuyệt đối dữ liệu nội bộ. Trên nền tảng vững chắc này, nhóm định hướng mở rộng 3 mũi nhọn tiếp theo gồm **Voice AI Hotline thời gian thực**, **tinh chỉnh thích nghi `QLoRA/DPO` từ quyết định `HITL`** và **Đồ thị chuỗi cung ứng `Supply-Chain GraphRAG`**. Xin trân trọng cảm ơn Hội đồng đã lắng nghe — nhóm chúng em rất sẵn sàng chuyển sang phần Demo trực tiếp trên hệ thống sống và giải đáp câu hỏi của Hội đồng!"
