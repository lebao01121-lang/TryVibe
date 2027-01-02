# ĐẶC TẢ TOÀN DIỆN NGHIỆP VỤ & KIẾN TRÚC CHỨC NĂNG DỰ ÁN TRYVIBE FASHION STORE (v9.0 → v10.0)

> **Định danh hệ thống:** TryVibe Fashion Store — Nền tảng Thương mại Thời trang Đa phương thức, ERP Nội bộ Thực chiến & Trợ lý Đa tác tử O2O Đa kênh Bảo mật Dữ liệu  
> **Kho mã nguồn:** `TryVibe` (Monorepo TypeScript / NestJS / Next.js / Python FastAPI / PostgreSQL 16 thuần)  
> **Mô hình vận hành:** Kiến trúc 2 Cổng Web Cô lập (`:3000` Storefront B2C & `:3001` Admin Portal ERP 23+ Tabs) + Đa nền tảng Web / PWA / Android `.aab`  
> **Hạ tầng mục tiêu:** **Đa nền tảng** — macOS Apple Silicon (**16 GB Unified RAM**, Metal GPU) / Windows (16–24 GB RAM, NVIDIA CUDA tùy chọn) / Linux · Khởi chạy thống nhất qua `./run` (`./run --setup` tự cài môi trường thiếu) · Cô lập hoàn toàn tệp tạm/cache tại thư mục tương đối `.project-data/`

---

## MỤC LỤC
1. [Tổng Quan Kiến Trúc, Phân Quyền & 6 Chốt Chặn Bất Biến](#1-tổng-quan-kiến-trúc-phân-quyền--6-chốt-chặn-bất-biến)
2. [Phân Hệ 1: Thương Mại Hội Thoại O2O Đa Kênh, Điều Hướng Link Đa Sàn & Đặt Giữ Hàng 0 VNĐ](#2-phân-hệ-1-thương-mại-hội-thoại-o2o-đa-kênh-điều-hướng-link-đa-sàn--đặt-giữ-hàng-0-vnđ)
3. [Phân Hệ 2: Chu Trình Tự Học Từ Vựng NLP Xuyên Kênh & Bù Tri Thức RAG An Toàn](#3-phân-hệ-2-chu-trình-tự-học-từ-vựng-nlp-xuyên-kênh--bù-tri-thức-rag-an-toàn)
4. [Phân Hệ 3: SafeCSKH v2 — Kiểm Định Chứng Từ Đa Góc, Đổi Size Tự Phục Vụ & Bàn Trực Cộng Tác](#4-phân-hệ-3-safecskh-v2--kiểm-định-chứng-từ-đa-góc-đổi-size-tự-phục-vụ--bàn-trực-cộng-tác)
5. [Phân Hệ 4: Bảo Mật Mật Mã Hội Thoại 4 Lớp, 8-Layer AI Harness & Nhận Diện Thương Hiệu](#5-phân-hệ-4-bảo-mật-mật-mã-hội-thoại-4-lớp-8-layer-ai-harness--nhận-diện-thương-hiệu)
6. [Phân Hệ 5: Sân Khấu Phối Đồ Người Mẫu Lai 3 Tầng & Phòng Thử Đồ AI Tự Chủ (2 Chế Độ Phần Cứng)](#6-phân-hệ-5-sân-khấu-phối-đồ-người-mẫu-lai-3-tầng--phòng-thử-đồ-ai-tự-chủ-2-chế-độ-phần-cứng)
7. [Phân Hệ 6: ERP Nội Bộ Thực Chiến — Kế Toán Kho Moving WAC, Thu Mua, OMS Đa Kho & Pháp Lý Thuế](#7-phân-hệ-6-erp-nội-bộ-thực-chiến--kế-toán-kho-moving-wac-thu-mua-oms-đa-kho--pháp-lý-thuế)
8. [Phân Hệ 7: Động Cơ Tăng Trưởng Marketing, KOL 4 Tầng, Loyalty CRM & BI Điều Hành HITL + 2FA](#8-phân-hệ-7-động-cơ-tăng-trưởng-marketing-kol-4-tầng-loyalty-crm--bi-điều-hành-hitl--2fa)
9. [Phân Hệ 8: Mở Rộng Chống Gian Lận & Giám Sát Trải Nghiệm (v9.1 → v10.0)](#9-phân-hệ-8-mở-rộng-chống-gian-lận--giám-sát-trải-nghiệm-v91--v100)
10. [Lộ Trình Triển Khai Tổng Thể & Quy Chuẩn Nghiệm Thu 6 Lớp](#10-lộ-trình-triển-khai-tổng-thể--quy-chuẩn-nghiệm-thu-6-lớp)

---

## 1. Tổng Quan Kiến Trúc, Phân Quyền & 6 Chốt Chặn Bất Biến

### 1.1. Sơ Đồ Dịch Vụ & Kiến Trúc 2 Cổng (Bãi bỏ Cổng Đối tác `:3002`)
Hệ thống tinh gọn từ mô hình 3 cổng cũ về **2 cổng giao diện chính** để bám sát thực tế vận hành ngành may mặc Việt Nam (chủ xưởng gia công giao dịch qua phiếu Zalo thay vì đăng nhập web portal riêng), giúp giải phóng 400–800 MB RAM hệ thống:

* **Cổng Giao diện & Điều phối:**
  * `apps/storefront (:3000)`: Cổng mua sắm B2C, Sân khấu Phối đồ, Phòng Thử Đồ AI, Tra cứu đơn & Biên lai, Khung tư vấn `TryVibe AI`.
  * `apps/admin-portal (:3001)`: Cổng quản trị ERP 23+ phân mục, Bàn trực CSKH Đa kênh Hợp nhất, Trạm Pre-bake Lookbook, Trợ lý Điều hành BI & Trạm Giả lập Đa kênh (`Omnichannel Sandbox Simulator`).
  * `apps/bff (:4000)`: Cổng Backend-for-Frontend xác thực RS256 JWT, RBAC, 2FA, Socket.io Realtime Gateway, Hexagonal Channel Adapters (Zalo, Meta, TikTok) và bộ lọc giá vốn Layer-5.
* **Cụm 8 Dịch vụ Miền (`Database-per-Service` trên PostgreSQL 16 thuần):**
  * `identity-access (:4001 · auth_db)` — Định danh, JWT, 2FA, Ví điểm Loyalty & Phân khúc RFM.
  * `catalog-lookbook (:4002 · catalog_db)` — Sản phẩm, biến thể Màu × Size, Hồ sơ Người mẫu, Lookbook, Ánh xạ Link Đa sàn (`catalog_channel_listings`).
  * `media-pipeline (:4003 · media_db)` — Xử lý ảnh/video `sharp`, xóa EXIF, quét QR/RapidOCR đa góc trên CPU, che mờ PII, vẽ thẻ xác nhận đơn PNG & phiếu nhập hàng Zalo.
  * `inventory (:4004 · inventory_db)` — Quản lý đa kho & Showroom địa lý, 5 rổ tồn kho, Thẻ kho bất biến, Giá vốn `Moving WAC`, lô `FIFO`.
  * `cart-outfit (:4005 · cart_db)` — Giỏ hàng thông minh, Lưu bộ phối đồ 5 khe (`customer_saved_outfits`).
  * `order-rma (:4006 · order_db)` — Đơn hàng B2C/POS/Telesale, Đặt giữ hàng tại quầy `0 VNĐ` (`RESERVE_IN_STORE`), Tách kiện đa kho `1:N`, Đổi trả `RMA`.
  * `payment-promo (:4007 · payment_db)` — Thanh toán, Đối soát, Biên lai điện tử `BL-YYYY-XXXXXX`, HĐĐT GTGT `1C26TTR`, Flash Sale, Voucher `Margin Guard`, Sổ cái KOL.
  * `notify-review (:4008 · notify_db)` — Đánh giá sản phẩm, 6 luồng Remarketing, Bộ điều phối Thẻ xác nhận đơn đa nền tảng (`OmnichannelOrderCardDispatcher` qua ZBS / Meta Utility / TikTok).
* **Cụm Trí tuệ Nhân tạo Tự chủ:**
  * `services/ai-tryon (:4009)` & `ai-tryon-worker (:4019)` / `video-worker (:4029)` — Điều phối Thử đồ AI `SegFormer ONNX` (chạy đa nền tảng trên CPU) và kết xuất `CatVTON` theo **2 chế độ phần cứng**:
    1. **Chế độ GPU Cục bộ (Windows/Linux có NVIDIA CUDA ≥ 4 GB VRAM):** Chạy trực tiếp `ai-tryon-worker (:4019)` (`float16`, CPU offload, tự xả VRAM sau 60–90 giây nhàn rỗi).
    2. **Chế độ macOS Apple Silicon (16 GB Unified RAM) / Máy không có CUDA:** `./run` tự động **bỏ qua mượt `:4019`** (không crash, giữ nguyên `:4009` + SegFormer ONNX CPU + Ollama Vision Inspect hoạt động đầy đủ) hoặc đấu nối GPU ngoài qua `REMOTE_STREAM_VTON_URL` (sẵn sàng mở rộng backend Apple Metal `mps` khi cần).
  * `apps/mcp-copilot (:4010 · rag_vector_db)` — Bộ não hội thoại `TryVibe AI` chạy trên **1 bản Native Host Ollama hợp nhất** (`qwen3.5:4b` dùng chung cho `MAIN` / `FAST` / `VISION` + `nomic-embed-text` 768d), Hybrid RAG HNSW 768d, Chu trình tự học từ đồng nghĩa NLP và Trợ lý Điều hành ERP.

### 1.2. Ma Trận 5 Vai Trò Phân Quyền (RBAC)

| Vai trò | Cổng truy cập | Phạm vi quyền hạn & Ràng buộc bảo mật dữ liệu |
| :--- | :--- | :--- |
| **`SUPER_ADMIN`** | `:3001` | Toàn quyền điều hành; xem giá vốn `WAC/COGS`, thác lợi nhuận P&L, kiểm định chuỗi băm `HMAC-SHA256`, duyệt đề xuất AI (`HITL + 2FA`) và tra soát chứng từ gốc có ghi `audit_logs`. |
| **`WAREHOUSE_MANAGER`** | `:3001` | Quản lý nhập hàng (`Planned PO`, `Quick Direct GRN`), kiểm kho, chuyển kho 2 bước, xuất trả xưởng (`RTV`), xem tồn kho đa chi nhánh. |
| **`ORDER_STAFF`** | `:3001` | Trực bàn CSKH đa kênh, dùng lệnh tham mưu ẩn `@TryVibe AI`, xử lý đơn POS/Online/Giữ hàng `0₫` và phiếu `RMA`. **Bị che một phần PII khách hàng và bị cắt 100% giá vốn/biên lãi qua Layer-5 Redaction.** |
| **`CATALOG_AI_OPERATOR`** | `:3001` | Quản trị danh mục, ánh xạ link đa sàn, gắn bản quyền hình ảnh, vận hành Trạm Pre-bake Người mẫu, ghim Hotspot Lookbook, quản lý Video Hero. **Bị cắt 100% giá vốn `WAC/COGS`.** |
| **`CUSTOMER`** | `:3000` & Đa kênh | Mua sắm, phối đồ 5 khe, thử đồ AI cá nhân, chat tư vấn & kiểm tra tồn kho Showroom trên Web/Zalo/FB/Messenger/TikTok, đặt giữ hàng `0₫`, tự tạo phiếu đổi size và tải biên lai điện tử. |

### 1.3. Sáu Chốt Chặn Hạ Tầng & Bảo Mật Bất Biến
1. **Cách ly tuyệt đối trong thư mục cục bộ `.project-data/` (Đa nền tảng):** Toàn bộ dữ liệu `.local-pgdata`, `.local-minio`, trọng số AI và biến tạm (`TEMP`/`TMP`/`TMPDIR`, `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `HF_HOME`, `TURBO_CACHE_DIR`) được neo bằng đường dẫn tương đối tại `.project-data/` (hoạt động đồng nhất trên macOS, Linux và Windows); tiến trình kiểm thử Vitest bắt buộc dùng DB tạm cô lập, không chạm CSDL sống. Môi trường dev nhanh chạy qua `LOCAL_DEV_HARNESS` (không cần Docker), còn staging/production và test tải đồng thời cao chạy trên cụm **PostgreSQL 16 + Redis 7 + RabbitMQ `:5672` thật** (Docker / OrbStack).
2. **Cô lập CSDL Copilot (`transactionalDbConnections === 0`):** Dịch vụ `:4010` chỉ kết nối `rag_vector_db` (`svc_rag`), tuyệt đối không mở kết nối SQL trực tiếp sang `order_db`, `payment_db` hay `inventory_db`; mọi truy xuất nghiệp vụ phải đi qua BFF `:4000` kèm `Caller JWT Pass-Through`.
3. **Bảo vệ bộ nhớ & GPU đa nền tảng (16 GB Unified RAM Apple Silicon / 4 GB VRAM NVIDIA CUDA):** Toàn bộ tác vụ Embedding 768d (`nomic-embed-text`, `num_gpu = 0`), quét QR, RapidOCR đa góc (có **Early-Exit góc `0°`**), che mờ PII `sharp`, ghép phụ kiện Tầng 3, mã hóa `AES-256-GCM` và gom từ đồng nghĩa NLP đều chạy thuần trên **CPU (`0 MB VRAM`)**. Hệ thống vận hành **1 bản Native Host Ollama hợp nhất** (`qwen3.5:4b` dùng chung cho `MAIN` / `FAST` / `VISION`, tránh nạp trùng 2 model chat gây tràn swap 16 GB) được điều phối qua **Hàng đợi ưu tiên 4 tầng (`P0 Realtime Chat > P1 Agent Whisper > P2 Vision/BI > P3 Shadow Learning nền`)** kết hợp `Cooperative GPU Pacing Gate` khi có tác vụ Thử đồ AI.
4. **Chống âm tồn kho hai tầng & Sổ cái chỉ-thêm:** Khóa nguyên tử bằng Redis Lua kết hợp `SELECT ... FOR UPDATE` theo thứ tự `sku_id`; mọi biến động kho đều ghi bản ghi bất biến vào `inventory_ledger`.
5. **Tính bất biến của chứng từ pháp lý:** Biên lai `BL-YYYY-XXXXXX` và HĐĐT `1C26TTR` cấp số tuần tự và khóa chống sửa/xóa sau khi ký bằng cả API Guard lẫn PostgreSQL Trigger.
6. **Cô lập giá vốn Layer-5 (`redactRestrictedFields`):** Tự động lọc bỏ đệ quy mọi trường giá vốn, chi phí nhập hàng và biên lợi nhuận (`weighted_avg_cost_vnd`, `landed_cost`, `cogs`, `gross_margin`, `gmroi`) trước khi trả dữ liệu cho vai trò không đủ thẩm quyền.

---

## 2. Phân Hệ 1: Thương Mại Hội Thoại O2O Đa Kênh, Điều Hướng Link Đa Sàn & Đặt Giữ Hàng `0 VNĐ`

Phân hệ này kết hợp khả năng **tư vấn gửi link mua hàng đa sàn TMĐT** với công nghệ **Bán lẻ Hội thoại O2O (Online-to-Offline)** tương đương chuẩn chuỗi bán lẻ lớn (nhớ ngữ cảnh đa lượt, kiểm tra tồn kho thực tế theo từng chi nhánh, gợi ý điểm bán lân cận còn hàng và bắn thẻ xác nhận đặt/giữ hàng có nút tra cứu đơn) trên toàn bộ **6 mặt trận tương tác**.

### 2.1. Quản Lý Link Đa Sàn Theo SKU & Shortlink Deep-Link Chống Đứt Đơn
* **Tách Link Sàn khỏi Văn bản RAG:** Không dán URL cứng vào tài liệu RAG để tránh gửi link chết hoặc link sàn đang hết size. Bảng `catalog_channel_listings` tại `catalog_db` ánh xạ từng sản phẩm/biến thể với `storefront_url`, `shopee_url`, `lazada_url` và `tiktok_shop_product_id`.
* **Đối chiếu tồn kho sống trước khi gửi link:** Trước khi trả sản phẩm, hệ thống kiểm tra `available_qty > 0` tại `inventory (:4004)`. Sàn hoặc kho nào đang hết size khách hỏi sẽ tự động được ẩn link và điều hướng sang kênh còn hàng.
* **Cổng `ExplicitProductQueryGate` & Gạn lọc tinh gọn:**
  * Khi khách chỉ chào hỏi xã giao hoặc hỏi chính sách chung: giữ `productCards = []` để khung chat thoáng sạch.
  * Khi khách hỏi rộng (ví dụ: *"Tôi muốn mua áo sơ mi"*): AI hỏi định hướng nhẹ 1 nhịp (phom nam/nữ, dịp mặc công sở hay đi chơi) kèm tối đa **1–3 mẫu sát nhu cầu đang sẵn hàng**, bọc qua **Shortlink Deep-link riêng** (mở thẳng ứng dụng sàn trên điện thoại khách thay vì kẹt ở trình duyệt nhúng và đo lường chính xác tỷ lệ click chốt đơn từ từng kênh chat).

### 2.2. Tra Cứu Tồn Kho Chi Nhánh (Showroom) Đa Lượt & Đề Xuất Cửa Hàng Lân Cận (`Geo-Fallback`)
1. **Giữ ngữ cảnh SKU & Bắt địa danh hành chính rút gọn:** Bộ tiền xử lý `contextual-nlu-rewriter.ts` nối ngữ cảnh 6 lượt hội thoại liên tiếp và tích hợp từ điển địa danh Việt Nam (*"Thủ đức"*, *"Q9"*, *"Tân Bình"*, *"Quận 1"*, *"Gò Vấp"*, *"HN"*, *"HCM"*). Khi khách hỏi tên sản phẩm ở lượt 1, hỏi *"Mai ghé qua xem có hàng không ạ?"* ở lượt 2 và chỉ gõ cụt *"Thủ đức ạ"* ở lượt 3, hệ thống tự động ghép đúng biến thể sản phẩm với khu vực Thủ Đức mà không bắt khách lặp lại tên đồ.
2. **Truy vấn tọa độ tất định & Chống ảo giác tồn kho:**
   * Bảng `warehouses` mở rộng thông tin Showroom công khai (`is_public_showroom`, `province_city`, `district_name`, `street_address`, `google_maps_url`, `latitude`, `longitude`).
   * Tầng TypeScript/SQL tại BFF tính toán sẵn tất định: nếu Showroom tại khu vực khách hỏi đang còn hàng thì báo địa chỉ + bản đồ + nhắc nhở trung thực rằng tồn kho ngày mai có thể thay đổi so với hiện tại.
   * Nếu khu vực khách hỏi tạm hết biến thể đó (`available_qty === 0`), AI **tuyệt đối không đoán mò**, báo rõ chưa có sẵn tại khu vực đó và tự động tính khoảng cách Haversine để đề xuất **2–3 Showroom lân cận gần nhất trong cùng tỉnh/thành đang còn hàng thực tế** (nêu rõ màu/size đang còn kèm chỉ dẫn đường đi).

### 2.3. Nghiệp Vụ Đặt Giữ Hàng Tại Cửa Hàng `0 VNĐ` (`RESERVE_IN_STORE`)
* Khách hàng trên bất kỳ kênh chat nào có thể chốt giữ mẫu đồ tại Showroom lân cận để ghé mặc thử với **Số tiền đặt trước: `0 VNĐ`**.
* Dịch vụ `order-rma (:4006)` sinh mã đơn gắn chi nhánh tiếp nhận (`pickup_warehouse_id`), khóa tạm số lượng vào rổ `reserved_qty` kèm thời hạn giữ hàng (`reservation_expires_at`, mặc định **24 giờ**, tối đa **48 giờ** do Admin cấu hình).
* Tiến trình điều độ nội bộ tự động giải phóng `reserved_qty` trả về `available_qty` nếu quá giờ hẹn khách không ghé nhận, chống kẹt tồn kho ảo.
* **Chốt chặn chống găm tồn kho ảo (`Anti-Hoarding Policy`):**
  * Giới hạn tối đa **2 đơn giữ hàng đang mở** trên mỗi SĐT / tài khoản và tối đa **3 SKU / đơn giữ hàng** (thời hạn giữ mặc định **24 giờ**, tối đa **48 giờ**).
  * **Không áp dụng giữ `0 VNĐ`** cho SKU đang chạy Flash Sale hoặc chi nhánh có tồn kho khả dụng `available_qty <= 1`.
  * Tài khoản / SĐT bỏ hẹn (`NO_SHOW`) từ **2 lần trong 30 ngày** sẽ tự động bị tạm khóa quyền giữ hàng `0 VNĐ` trong **7 ngày** (vẫn mua hàng trả trước bình thường).

### 2.4. Ma Trận Chuyển Hóa Giao Diện & Tuân Thủ Luật Nền Tảng Trên Cả 6 Kênh (Chuẩn API 2026)
Cùng một lõi dữ liệu O2O ở trên, bộ `ChannelResponseFormatter` tại `:4000` và `OmnichannelOrderCardDispatcher` tại `:4008` tự động biến đổi định dạng hiển thị theo đúng chính sách kiểm duyệt của từng hãng:

| Kênh tương tác | Cách hiển thị Tư vấn Sản phẩm / Tồn kho Chi nhánh & Bản đồ | Cách bắn Thẻ "THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG" + Nút `TRA CỨU ĐƠN HÀNG` |
| :--- | :--- | :--- |
| **1. Zalo OA & ZBS** | Trong khung tư vấn 48h: trả danh sách chi nhánh còn hàng kèm link Google Maps hoặc Shortlink Deep-link sàn còn size. | Bắn thẻ **`ZBS Template Message`** (gồm Logo thương hiệu, Chi nhánh tiếp nhận, Mã đơn, Tên sản phẩm, Tổng tiền, Số tiền đặt trước `0 VNĐ` và nút xanh **`TRA CỨU ĐƠN HÀNG`**) qua UID hoặc SĐT. |
| **2. Facebook Messenger** | Trong cửa sổ 24h: kết xuất **Thẻ trượt ngang (`Generic Template Carousel`)** hiển thị ảnh mẫu kèm nút `[📍 Xem bản đồ]` và `[🛍️ Giữ hàng 0₫ / Mua trên sàn]`. | Bắn thẻ **`Meta Utility Message Template`** (`ORDER_MANAGEMENT`) hiển thị đầy đủ bảng thông số đơn + cọc `0 VNĐ` + nút mở thẳng `/tra-cuu-don-hang` (hoạt động hợp lệ cả ngoài khung 24h, thay thế 3 Message Tags cũ đã ngừng từ cuối tháng 4/2026). |
| **3. Facebook Page Comment** *(Bài viết / Reels / Live)* | Trả lời công khai ngắn gọn, tự nhiên dưới bình luận (không rải link lặp gây giảm tương tác/spam) và gọi `Private Reply` kéo khách vào Messenger trong khung 7 ngày. | Khi khách phản hồi trong Messenger, hệ thống nối sẵn ngữ cảnh sản phẩm từ bình luận để chốt giữ hàng và bắn thẻ **`Utility Message`** xác nhận đơn. |
| **4. TikTok Shop Chat** *(Customer Service API)* | Vẫn kiểm tra tồn kho chi nhánh trung thực nhưng **tự động gỡ sạch mọi link Google Maps và URL ngoại sàn**; chỉ ghi địa chỉ dạng chữ kèm **`TikTok Shop Product Card`** nội sàn (phiên tự đóng sau 6h ngừng tương tác). | Không gửi nút dẫn ra web ngoài để bảo vệ gian hàng khỏi lỗi điều hướng ngoại sàn; thay bằng **`TikTok Shop Order Card` / `Logistic Card`** chính thức ngay trong hộp thư TikTok. |
| **5. TikTok Business DM & Comment Video** | Hỗ trợ phản hồi bình luận giãn nhịp dẫn về Giỏ hàng kênh/DM và luồng `Comment-to-Message` cho bình luận có ý định mua cao; tư vấn tồn kho kèm thẻ nút `QA_BUTTON_CARD` trong khung 48h. | Trong khung DM 48h: `media-pipeline (:4003)` tự động kết xuất **Ảnh Thẻ Xác Nhận Đơn PNG sắc nét** gửi trực tiếp vào DM, đồng thời gửi song song thẻ **`ZBS Template` về SĐT Zalo** khách đăng ký giữ hàng để lưu nút bấm tra cứu lâu dài. |
| **6. Web Storefront / PWA / App Android (`:3000`)** | Hiển thị trực tiếp thẻ tồn kho Showroom kèm bản đồ thu nhỏ và nút 1 chạm `[Giữ mẫu này 0₫ tại Showroom]` ngay trong `StorefrontChatDrawer.tsx`. | Kết xuất component **`OrderConfirmationRichCard`** đồng bộ bố cục thẻ xác nhận đơn ngay trong luồng chat, liên thông trang `/tra-cuu-don-hang` và Biên lai `BL-YYYY-XXXXXX`. |

> **Minh bạch chi phí bên thứ 3 & độ bền kết nối 6 mặt trận:**
> * **Chi phí vận hành:** Toàn bộ cụm AI cục bộ (`Ollama`, `SegFormer ONNX`, `RapidOCR`, `OpenCV`, `sharp`) đạt chi phí **`0 VNĐ`**. Các dịch vụ viễn thông/pháp lý của bên thứ 3 (**Zalo ZBS**, **Meta Utility Message Template**, **T-VAN HĐĐT MISA/Viettel/VNPT**, **4 hãng vận chuyển**) chạy **miễn phí 100%** ở chế độ mô phỏng `LOCAL_SANDBOX_DRYRUN` và chỉ phát sinh cước theo biểu phí nhà cung cấp khi kích hoạt kết nối doanh nghiệp go-live.
> * **Độ bền Webhook & Outbound:** Toàn bộ cổng Webhook trả `HTTP 200 OK` tức thì (`< 500ms`) sau khi xác thực HMAC và đẩy vào hàng đợi bất đồng bộ; hàng đợi gửi tin/thẻ đơn được bền hóa trên Redis/Outbox DB (không rơi job khi restart) kèm bộ giới hạn tốc độ theo từng kênh và chống lặp `(user_id, post_id)` cho Livestream.

---

## 3. Phân Hệ 2: Chu Trình Tự Học Từ Vựng NLP Xuyên Kênh & Bù Tri Thức RAG An Toàn

Để giải quyết bài toán khách hàng trên TikTok, Facebook, Messenger và Zalo liên tục dùng từ lóng, tiếng viết tắt hoặc hỏi các tình huống mới mà **không rơi vào bẫy AI tự suy diễn câu trả lời sai rồi nạp vào RAG (`Self-Hallucination Loop`)** hay bị đối thủ gài dữ liệu bẩn (`Data Poisoning`), hệ thống vận hành cơ chế **Học ngầm từ ca nhân viên giải quyết thành công (`Shadow Learning`)**:

1. **Bước 1 — Bắt điểm mù ngôn ngữ & Bàn giao êm (`Blind-Spot Capture`):**
   * Khi khách ở bất kỳ kênh nào dùng cụm từ lạ khiến độ tin cậy NLU thấp hoặc điểm tìm kiếm Hybrid RAG HNSW 768d rơi xuống dưới ngưỡng thực chứng (`RRF < 0.025` $\rightarrow$ gắn cờ `NO_GROUNDED_EVIDENCE`), `8-Layer AI Harness` khóa không cho AI bịa câu trả lời.
   * Cụm từ chưa hiểu kèm nhãn kênh gốc (`channel_source`) được ghi vào hàng đợi điểm mù; AI phản hồi giữ nhịp lịch sự và chuyển phiên thẳng về bàn trực CSKH trên `:3001`.
2. **Bước 2 — Thu hoạch cặp dữ liệu thực chứng sau khi Nhân viên CSKH đóng phiên (`RESOLVED`):**
   * Khi nhân viên CSKH gửi đúng sản phẩm hoặc giải đáp chuẩn chính sách cho khách và hoàn tất phiên, tiến trình chạy nền trên hàng đợi ưu tiên thấp **`P3_SHADOW_LEARNING`** (chỉ chạy khi Ollama nhàn rỗi; embedding chạy thuần CPU `num_gpu = 0`) tự động đối chiếu **[Câu hỏi ngôn ngữ tự nhiên của khách]** với **[SKU / Câu trả lời chuẩn của nhân viên]**.
3. **Bước 3 — Tách bạch 2 luồng cập nhật tri thức có chốt chặn bảo vệ:**
   * **Luồng A — Tự động cập nhật Từ đồng nghĩa NLP đa kênh (`nlu_synonym_mappings`) với chốt `Multi-source Quorum`:**
     * Chỉ tự động kích hoạt (`ACTIVE`) một cách gọi đời thường/từ lóng (ví dụ *"sm cổ cuban"*, *"form boxy"*, *"áo đũi đi biển"*) vào `contextual-nlu-rewriter.ts` khi đạt đủ ngưỡng đa nguồn: **≥ 3 khách hàng độc lập** và **≥ 2 nhân viên CSKH độc lập** cùng trỏ về cùng nhóm SKU.
     * Bắt buộc vượt qua bộ lọc an toàn của Harness (không chứa số tiền, tỷ lệ `%` giảm giá, số tài khoản, PII, mẫu câu Prompt Injection) và không nằm trong danh sách stopword thời trang quá chung chung (*"mẫu mới"*, *"áo đẹp"*, *"đồ trắng"*...).
     * Từ đồng nghĩa tự học có **TTL / độ tin cậy suy giảm theo thời gian (decay)**, chỉ dùng theo cơ chế **mở rộng truy vấn / cộng điểm ưu tiên nhẹ** (không ép cứng 1-1 sang 1 SKU duy nhất), và luôn lưu nhật ký kèm nút **Hoàn tác 1 chạm** cho Admin. Nhờ đó, từ lóng học được từ bình luận TikTok giúp AI trên Zalo, Messenger và Web hiểu ngay ở lần gặp sau mà không gây trôi ngữ nghĩa hay ngộ độc từ điển.
   * **Luồng B — Bán tự động "Duyệt 1 chạm" cho Tri thức RAG mới có gắn Phạm vi kênh (`channel_scope`):** Nếu điểm mù là một câu hỏi nghiệp vụ/chính sách mới, AI tóm tắt lời giải đáp của nhân viên (đã che sạch PII qua `maskPii()` và kiểm tra chống trùng lặp vector) thành **Thẻ Quy Tắc RAG Nháp** trên `RagKnowledgeBaseTab.tsx (:3001)` kèm gợi ý phạm vi áp dụng:
     * `ALL_CHANNELS`: Kiến thức chung về chất liệu, bảng size, cách bảo quản, danh sách Showroom — Admin bấm duyệt 1 chạm là cả 6 kênh cùng trả lời được ngay.
     * Phân vùng kênh riêng (`TIKTOK_SHOP`, `ZALO_OA`, `MESSENGER_WEB`...): Quy định hủy đơn, vận chuyển hoặc thao tác đổi trả đặc thù của từng sàn để AI không lấy quy trình sàn này hướng dẫn nhầm cho khách sàn khác.

---

## 4. Phân Hệ 3: SafeCSKH v2 — Kiểm Định Chứng Từ Đa Góc, Đổi Size Tự Phục Vụ & Bàn Trực Cộng Tác

### 4.1. Kiểm Tra Đơn `DB-First` & Làm Mờ PII Hình Ảnh Đa Góc Xoay Trên CPU
* **Chặn spam trước bước OCR (`DB-First Order Check`):** Khi khách gửi yêu cầu khiếu nại/đổi trả kèm ảnh, BFF kiểm tra lịch sử mua hàng thật của tài khoản trước khi gọi OCR để chặn sớm tài khoản `0` đơn spam tài nguyên CPU.
* **Quét QR & RapidOCR 4 góc xoay (`0° / 90° / 180° / 270°`) có `Early-Exit góc 0°`:** Chạy hoàn toàn trên CPU/RAM dưới giới hạn đồng thời `FORENSICS_CPU_MAX_CONCURRENCY` (`sharp` xóa EXIF + giải mã QR + RapidOCR + YuNet nhận diện khuôn mặt). Hệ thống ưu tiên quét góc `0°` trước và **thoát sớm ngay (Early-Exit)** khi đã đọc rõ mã QR hoặc mã đơn + số tiền đạt ngưỡng tin cậy; chỉ xoay tiếp `90° / 180° / 270°` khi góc `0°` chưa đạt ngưỡng, giúp giảm mạnh tải CPU mà vẫn bắt chính xác ảnh chụp lật ngược $180^\circ$. Phân loại chính xác 4 nhóm hình ảnh thay vì gắn nhãn cứng:
  1. `SENSITIVE_ID_CARD` (CCCD/CMND/Hộ chiếu/Bằng lái/Thẻ ngân hàng vật lý — bắt trúng kể cả khi ảnh chụp lật ngược $180^\circ$): Phủ mờ Gaussian cường độ cao (`sigma >= 28`) toàn bộ mặt thẻ, mã QR, số định danh và ảnh chân dung ngay trên RAM, hủy bản gốc và nhắc khách gửi lại đúng chứng từ mua hàng theo thẻ `RULE_PROOF_VALIDATION`.
  2. `PAYMENT_OR_RECEIPT_PROOF` (Biên lai `BL-...`, Hóa đơn `1C26TTR`, Lịch sử chuyển khoản): Giữ rõ nét mã đơn, số biên lai, nội dung chuyển khoản (kể cả viết liền không dấu gạch ngang như `ORD2026...`) và số tiền; tự động làm mờ SĐT, địa chỉ riêng và phần đầu số tài khoản cho kênh khách hàng & `ORDER_STAFF` (hỗ trợ phân quyền tra soát chứng từ gốc có ghi `audit_logs` riêng cho `SUPER_ADMIN` khi cần đối chiếu kế toán).
  3. `GARMENT_PHOTO`: Ảnh chụp thực tế trang phục / chi tiết đường may phục vụ tư vấn hoặc giám định lỗi.
  4. `INVALID_OR_UNREADABLE`: Ảnh bị cắt mất cả mã giao dịch lẫn số tiền hoặc không liên quan.
* **Đối soát định lượng tất định tại BFF:** Tầng BFF tính sẵn `remainingReturnDays` (số ngày đổi trả còn lại tính từ `delivered_at`) và `amountDiffVnd` (độ lệch tiền chuyển khoản) để LLM trả lời chuẩn xác theo `RULE_RETURN_EXCHANGE_POLICY`, không tự tính nhẩm sai.

### 4.2. Tự Phục Vụ Đổi Size Thông Minh (`SizeLadderResolver`)
* Khi khách nhắn trang phục nhận về mặc hơi chật hoặc hơi rộng, `TryVibe AI` tự nhận diện đơn vừa giao, suy luận bậc kích cỡ liền kề (`S ↔ M ↔ L ↔ XL`), kiểm tra hạn đổi trả cùng tồn kho khả dụng của size mới và mở thẻ khởi tạo phiếu đổi size `RMA-...` ngay trong khung chat.

### 4.3. Điều Phối Phân Tầng `AI Triage` $\rightarrow$ Phân Ca Thẳng Không Chạm (`Zero-Click Auto-Assign`)
* **Tầng 1 (Hỗ trợ nhỏ):** Hỏi chất liệu, bảng size, giờ mở cửa, tồn kho, vận đơn bình thường $\rightarrow$ AI tự phục vụ trọn vẹn (`status = 'ACTIVE'`, `ai_muted = false`).
* **Tầng 2 (`AI Triage`):** Yêu cầu mơ hồ (*"Shop hỗ trợ mình với"*, *"Muốn đổi đồ"*) hoặc gửi nhầm ảnh CCCD $\rightarrow$ AI giữ phiên để hỏi làm rõ mã đơn và vấn đề trước, không đẩy ca trắng sang nhân viên (khách vẫn có nút quay lại hỏi AI nếu đổi ý khi đang chờ hàng đợi).
* **Tầng 3 (`Zero-Click Direct Push`):** Kích hoạt tự động ngay khi vừa sinh phiếu `RMA-...`, khi AI đã làm rõ xong hồ sơ cần con người phê duyệt, khi chạm điểm mù `NO_GROUNDED_EVIDENCE`, hoặc khi khách yêu cầu gặp nhân viên:
  * Thuật toán **Least-Active + Round-Robin** tìm nhân viên `ORDER_STAFF` đang bật `Trực tuyến` trên `:3001` (dưới trần mặc định 5 phiên đồng thời), chuyển thẳng phiên sang `AGENT_HANDLING` (`ai_muted = true`), bật huy hiệu đếm tin nhắn mới `1..99+` ở đầu tab **`Của tôi`**, kèm cơ chế **SLA xoay vòng 180 giây** nếu nhân viên chưa mở đọc.
  * Khi nhân viên bấm `Hoàn tất phiên` (`RESOLVED`), phiên rút ngay sang tab **`Đã hoàn thành`** tách biệt và gỡ sạch mọi cờ nhắc việc treo.

### 4.4. Chế Độ Tham Mưu Ẩn Nội Bộ `@TryVibe AI` (`INTERNAL_WHISPER`)
* Trong phiên đang do nhân viên tiếp quản (`ai_muted = true`), nhân viên chỉ cần gõ ký tự **`@`** tại ô nhập tin nhắn trên `ChatbotSessionsTab.tsx (:3001)` để mở ngay menu xổ **5 đơn hàng gần nhất của vị khách đang chat** cùng các mẫu câu kiểm tra nhanh.
* Lệnh `@TryVibe AI` truy vấn đơn hàng, biên lai, tồn kho size đổi và quy định RAG bằng chính JWT của nhân viên đó (tuân thủ RBAC & Layer-5 Redaction), trả về thẻ tham mưu nền hổ phách kèm nút **`[↳ Đưa vào ô trả lời khách]`** 1 chạm.
* **Khóa cô lập 2 lớp:** Tin nhắn `INTERNAL_WHISPER` bị chặn ở cả tầng REST API Storefront `:3000`, Socket.io phòng khách hàng lẫn toàn bộ cổng Webhook gửi ra Zalo, Facebook, Messenger và TikTok.

---

## 5. Phân Hệ 4: Bảo Mật Mật Mã Hội Thoại 4 Lớp, 8-Layer AI Harness & Nhận Diện Thương Hiệu

1. **Sổ Cái Hội Thoại Mật Mã 4 Lớp (`node:crypto` thuần CPU — Tuân thủ Luật BVDLCN số 91/2025/QH15):**
   * **Mã hóa lưu trữ `AES-256-GCM` + `HKDF-SHA256`:** Mỗi phiên chat có `session_key_salt` ngẫu nhiên riêng và `IV` 12 bytes không lặp lại kèm ràng buộc ngữ cảnh `AAD` (khóa chặt `sessionId | recordId | senderRole | visibility` chống tráo dòng hoặc hạ cấp `INTERNAL_WHISPER` thành `PUBLIC`). Dữ liệu trên đĩa ở `encryption_version >= 1` hoàn toàn không còn chữ rõ.
   * **Chuỗi băm toàn vẹn `HMAC-SHA256 Hash Chain`:** Mỗi tin nhắn nối mã băm `prev_integrity_hash -> integrity_hash`. Nếu có can thiệp sửa nội dung hoặc xóa dòng trực tiếp trong SQL, trình kiểm toán trên tab `Kỹ thuật AI & QA` (`SUPER_ADMIN`) sẽ báo động chính xác lượt tin nhắn bị sai lệch.
   * **Chỉ mục tìm kiếm mù `HMAC-SHA256 Blind Index` (GIN Index):** Cho phép nhân viên tìm nhanh mã phiên, mã đơn `ORD-...`, biên lai `BL-...`, SĐT và từ khóa tiếng Việt có dấu/không dấu trên `:3001` mà không cần giải mã toàn bảng.
   * **Hủy khóa `Crypto-Shredding` (Chu kỳ lưu trữ 90 ngày):** Xóa `session_key_salt` và mảng chỉ mục mù khiến bản mã cũ vĩnh viễn không thể giải mã ngược nhưng vẫn bảo toàn số liệu thống kê KPI ẩn danh.
2. **Khung Kiểm Soát `8-Layer AI Harness` & Lá Chắn `SECURITY_FOLLOWUP_BANTER`:**
   * Gồm các chốt `Grounding Guard`, `Fact-Consistency Guard`, `Smart Handover Gate`, lọc PII đầu vào/đầu ra và chặn Prompt Injection.
   * Máy trạng thái `SECURITY_FOLLOWUP_BANTER` tự động ứng đối lịch sự ở độ trễ `0 ms LLM` với các tin nhắn trêu đùa dò mật khẩu quản trị hoặc hỏi dò cấu trúc hệ thống mà không làm nghẽn hàng đợi CSKH.
3. **Chuẩn Hóa Nhận Diện Thương Hiệu `TryVibe AI`:**
   * Đồng nhất tên gọi **TryVibe AI** (phụ đề *Trợ lý Tư vấn Thời trang* trên `:3000` và *Trợ lý Điều hành* trên `:3001`), Việt hóa toàn bộ nhãn trạng thái nghiệp vụ và khóa kép System Prompt + Output Filter để không bao giờ tiết lộ tên model nền (Qwen, Ollama...) hay stack kỹ thuật nội bộ ra giao diện người dùng.

---

## 6. Phân Hệ 5: Sân Khấu Phối Đồ Người Mẫu Lai 3 Tầng & Phòng Thử Đồ AI Tự Chủ (2 Chế Độ Phần Cứng)

### 6.1. Sân Khấu Phối Đồ Trên Người Mẫu Hợp Nhất (`/phoi-do` trên `:3000` & Trạm Pre-bake `:3001`)
* **Xóa bỏ cơ chế xếp chồng PNG 2D cũ:** Hợp nhất chế độ xem Lookbook mẫu sẵn và Tự phối đồ 5 khe (`TOP`, `BOTTOM`, `ONE_PIECE`, `OUTERWEAR`, `ACCESSORY`) trên cùng một sân khấu tương tác sắc nét (giữ thông số chiều cao/cân nặng mẫu, chạm Hotspot để đổi món, xem mặt trước/sau, kính lúp **Soi vải 2×**).
* **Quy tắc tương thích 5 khe & Tự động chuyển đổi giới tính người mẫu (`resolveAutoModelSwitch`):**
  * Tự động gỡ Đầm liền (`ONE_PIECE`) khi khách chọn Áo rời hoặc Quần rời và ngược lại.
  * Dựa trên thuộc tính `gender_affinity` (`FEMALE | MALE | UNISEX`) của trang phục, sân khấu tự động chuyển đổi mượt giữa **Mẫu Nữ** và **Mẫu Nam**, dọn món trái giới tính cũ, tự mặc bù món đồ nền mặc định cùng giới tính (`default_companion_top_id / bottom_id`), đi kèm công tắc ghim `[✦ Tự động | Mẫu Nữ | Mẫu Nam]` và thanh `[Hoàn tác]` trong 4,5 giây.
  * Khóa an toàn trước GPU Worker: chặn tuyệt đối việc gửi nhầm tổ hợp đầm/váy nữ lên khung Mẫu Nam để bảo vệ chất lượng kho ảnh chung và tiết kiệm lượt chạy GPU.
* **Động cơ Kết xuất Lai 3 Tầng tối ưu bộ nhớ đa nền tảng:**
  * **Tầng 1 (Kho tổ hợp kết xuất sẵn `model_outfit_combos`):** Phản hồi tức thì (~50–200ms) cho các bộ Lookbook gốc và biến thể đã được `CATALOG_AI_OPERATOR` tạo sẵn trên Trạm Pre-bake `:3001` (hoạt động mượt trên mọi máy kể cả macOS 16 GB).
  * **Tầng 2 (Kết xuất AI `CatVTON` + Lưu ngược Write-Through Cache):** Khi khách phối một cặp Áo + Quần mới chưa có trong cache, hệ thống điều phối qua hàng đợi ưu tiên 3 mức `P1 (Thử đồ cá nhân) > P2 (Phối mới của khách) > P3 (Pre-bake nền Admin)` với `concurrency = 1` (trên máy có NVIDIA CUDA GPU cục bộ hoặc remote GPU qua `REMOTE_STREAM_VTON_URL`) và tự động lưu kết quả vào `atelier-assets` để những vị khách tiếp theo được hưởng tốc độ Tầng 1.
  * **Tầng 3 (Ghép Phụ kiện theo Điểm neo & Mặt nạ bàn tay trên CPU):** Xử lý túi xách, mũ, kính, phụ kiện bằng `sharp` thuần CPU (`0 MB VRAM`) không cần gọi lại mô hình khuếch tán.
* **Mua Combo Linh hoạt & Cổng `PendingIntent` 90 giây:** Cho phép khách vãng lai trải nghiệm đổi mẫu tĩnh trong 90 giây đầu và lưu trọn trạng thái 5 khe + giới tính mẫu vào `tv_pending_intent_v1` để tự khôi phục ngay sau khi đăng nhập; khi thêm cả bộ phối vào giỏ, tự động tách riêng món vừa hết hàng để không làm đứt gãy đơn Combo các món còn lại.

### 6.2. Phòng Thử Đồ AI Cá Nhân Tự Lưu Trữ (2 Chế Độ Phần Cứng) & Quy Tắc Zero-PII
* Vận hành theo cơ chế tự chủ fail-closed (`TRYON_ENGINE_STRATEGY=self_hosted`, `TRYON_ALLOW_ZEROGPU_FALLBACK=false`), hỗ trợ **2 chế độ triển khai cho `ai-tryon-worker (:4019)`**:
  1. **Cục bộ trên máy có NVIDIA CUDA (≥ 4 GB VRAM):** Chạy trực tiếp CatVTON `float16`, CPU Offload, tự xả VRAM sau 60–90 giây nhàn rỗi.
  2. **Trên macOS Apple Silicon (16 GB Unified RAM) hoặc máy không có CUDA:** `./run` tự động **bỏ qua mượt `:4019`** (giữ `ai-tryon :4009` + SegFormer ONNX CPU + Ollama Vision Inspect hoạt động ổn định, không crash) hoặc kết nối sang GPU rời qua `REMOTE_STREAM_VTON_URL` (sẵn sàng mở rộng backend Apple Metal `mps` khi cần).
* Chốt chặn `zero_pii_guard.py` nghiêm cấm mọi luồng huấn luyện/cache chung chạm vào bucket ảnh riêng tư `atelier-private-tryon` và tự động xóa vĩnh viễn ảnh khách hàng tải lên sau **15 phút**.
* Chốt chặn `Publish Gate` tại `:4002` chỉ cho phép xuất bản sản phẩm (`PUBLISHED`) khi ảnh đạt chuẩn phẳng 3:4 và hạn bản quyền hình ảnh (`BanQuyen`) còn hiệu lực.

---

## 7. Phân Hệ 6: ERP Nội Bộ Thực Chiến — Kế Toán Kho `Moving WAC`, Thu Mua, OMS Đa Kho & Pháp Lý Thuế

1. **Thu Mua Nội Bộ Chủ Động 4 Phân Mục (`ProcurementTab.tsx` trên `:3001`):**
   * Hỗ trợ song song 2 luồng nhập hàng thực tế: **`Planned PO`** (đặt xưởng may sản xuất theo kế hoạch) và **`Quick Direct GRN`** (mua hàng chợ sỉ/phụ kiện lấy ngay nhập kho 1 bước).
   * Tách 2 chế độ pháp lý nhà cung cấp: **`VAT_ENTERPRISE`** (đối chiếu 3 chiều PO – GRN – XML Hóa đơn GTGT đầu vào) và **`HOUSEHOLD_WORKSHOP`** (tự sinh Bảng kê thu mua đối soát cho xưởng may hộ cá thể).
   * Xuất phiếu đặt hàng ma trận `Màu × Size` thành ảnh PNG `960×1280` hoặc PDF thả thẳng vào nhóm Zalo xưởng, hỗ trợ phiếu xuất trả hàng lỗi cấn trừ công nợ (`RTV` + `Debit Note`) và quét mã **`VietQR` động** lưu ảnh Ủy nhiệm chi.
2. **Kế Toán Giá Vốn Bình Quân Gia Quyền Động (`Moving WAC`), `Landed Cost` & Lô `FIFO`:**
   * Mỗi khi duyệt phiếu nhập kho `GRN`, hệ thống tự động phân bổ chi phí vận chuyển/bốc xếp nhập hàng (`Landed Cost`) vào giá vốn bình quân gia quyền động trên `sku_valuations` và ghi nhận lô `inventory_cost_lots` theo `FIFO`.
   * Khi xuất kho giao khách (`OUTBOUND_SHIP`), hệ thống trừ đúng `committed_qty`, đóng băng `unit_cost_snapshot_vnd` + `supplier_batch_code` tại thời điểm xuất để báo cáo lãi gộp lịch sử không bao giờ bị trôi số liệu.
3. **OMS Bán Lẻ Đa Kênh, POS/Telesale & Vận Chuyển Đa Kho `1:N`:**
   * Hỗ trợ tạo đơn tại quầy POS, Telesale, đơn Web, đơn giữ hàng Showroom `0₫` (`RESERVE_IN_STORE`) và đồng bộ đơn đa kênh.
   * Tự động tách kiện giao hàng từ nhiều kho (`1:N` trên `shipment_items`), kết nối 4 hãng vận chuyển (gồm cả `ViettelPost`) kết xuất nhãn vận đơn gắn mã QR chuẩn ISO/IEC 18004 thật, nhập tệp đối soát tiền thu hộ `COD`, chặn tạo phiếu `RMA` trùng (`409 Conflict`), sinh đơn giao bù đổi size `ORD-EX-...` và hoàn tiền tự động khi hủy đơn đã thanh toán.
4. **Biên Lai Điện Tử Bản Mềm & Hóa Đơn Điện Tử GTGT (Nghị định 123 / Thông tư 78 & Nghị định 254/2026/NĐ-CP):**
   * Ngay khi đơn hàng Online hoặc POS thanh toán thành công, hệ thống phát hành **Biên lai bản mềm `BL-YYYY-XXXXXX`** lưu trực tiếp trong mục *Chi tiết đơn hàng* của khách kèm PDF tiếng Việt và mã QR ký `HMAC-SHA256` tra cứu công khai tại `/bien-lai/[token]`.
   * Tầng `EInvoiceProviderAdapter` (chạy miễn phí 100% ở chế độ `LOCAL_SANDBOX_DRYRUN` / `SANDBOX_LOCAL` sinh XML/PDF chuẩn cấu trúc khớp `0₫` sai số làm tròn chiết khấu, và tính cước gói T-VAN MISA / Viettel / VNPT khi kết nối go-live) phát hành HĐĐT `1C26TTR` và tự động sinh **Hóa đơn điều chỉnh giảm** khi phát sinh hoàn tiền đổi trả `RMA`.

---

## 8. Phân Hệ 7: Động Cơ Tăng Trưởng Marketing, KOL 4 Tầng, Loyalty CRM & BI Điều Hành `HITL + 2FA`

* **Sân Khấu Video Hero Hẹn Giờ & Flash Sale Chống Bán Vố:** `DynamicHeroStage.tsx` tự động lên sóng và tự gỡ về `DEFAULT_FALLBACK` đúng giây hết hạn chiến dịch (khóa `409 Conflict` không cho xóa nhầm video đang phát); Flash Sale khóa hạn mức `flash_quota` nguyên tử bằng Redis Lua.
* **Động Cơ Voucher Có Chốt Chặn Biên Lãi (`Margin Guard HITL`):** Hỗ trợ Mua X Tặng Y (`BXGY`), bậc thang chi tiêu, gộp mã có kiểm soát (1 mã sản phẩm + 1 mã Freeship) và đối chiếu trực tiếp với giá vốn `Moving WAC`; bất kỳ chương trình giảm giá nào chạm ngưỡng biên lợi nhuận tối thiểu đều tự động chuyển sang trạng thái chờ `SUPER_ADMIN` phê duyệt `HITL`.
* **Quản Trị Affiliate / KOL 4 Tầng, SEO 2.0 & 6 Luồng Remarketing Tự Động:**
  * Ghi nhận phân bổ (attribution) UTM + Cookie 30 ngày + Mã Voucher KOL riêng, quản lý đơn `Seeding 0₫`, tạm giữ hoa hồng 14 ngày sau `DELIVERED`, tự động thu hồi hoa hồng (`CLAWBACK_RMA`) khi khách trả hàng, khấu trừ thuế TNCN 10% và xuất mã `VietQR` thanh toán hoa hồng.
  * Xuất nguồn cấp dữ liệu sản phẩm chuẩn Google Shopping XML / Meta CSV / TikTok JSON, bài viết Lookbook `/cam-hung` ghim Hotspot mua hàng.
  * Vận hành 6 luồng Remarketing tự động (tuân thủ opt-in, tối đa $\le 2$ tin MKT/tuần, giờ yên tĩnh 22h–08h), nổi bật là kịch bản **nhắc khách sau khi Thử đồ AI 2 giờ chưa mua khi tồn kho chỉ còn $\le 3$ chiếc** và báo có hàng lại ngay khi kho duyệt phiếu nhập `GRN`.
* **Ví Điểm Loyalty & Phân Khúc RFM:** Tích/đổi điểm bất biến ($1\text{ điểm} = 1.000\text{₫}$, đổi tối đa 20% giá trị đơn, tự thu hồi điểm khi hoàn hàng), tự nâng/hạ hạng VIP và phân nhóm khách hàng theo ma trận RFM.
* **Trợ Lý Điều Hành BI Vẽ Biểu Đồ SVG & Dự Báo Nhập Hàng `NHAP_AI v2` (`Propose-Only + HITL + 2FA`):**
  * Ban điều hành gõ tiếng Việt tự nhiên (chịu được lỗi gõ phím và mốc thời gian tương đối như *"3 ngày gần đây"*, *"tháng vừa rồi"*) để vẽ trực tiếp biểu đồ cột, đường và **Thác Lợi nhuận P&L 4 Tầng** từ SQL Materialized Views kèm nút tải CSV.
  * Tác tử `NHAP_AI v2` tính toán lượng hàng cần đặt may từ `Moving WAC + Điểm đặt hàng lại (ROP) + Tốc độ tiêu thụ (STR) + GMROI + Tuổi kho (Aging) + SLA xưởng + Tín hiệu nhu cầu Thử đồ AI/Chat + Bậc giá MOQ`. Mọi quyết định nhập hàng, đổi giá, chuyển kho hay hoàn tiền đều dừng ở **Thẻ Đề Xuất Chờ Duyệt**, chỉ thực thi và xuất phiếu đặt hàng Zalo sau khi `SUPER_ADMIN` xác thực **2FA**.

---

## 9. Phân Hệ 8: Mở Rộng Chống Gian Lận & Giám Sát Trải Nghiệm (v9.1 → v10.0)

Bốn mô-đun nâng cao chạy hoàn toàn trên CPU/SQL (`0 MB VRAM` tăng thêm) giúp bảo vệ biên lợi nhuận khi mở rộng quy mô đa sàn:
1. **`Omnichannel Sandbox Simulator` trên `:3001`:** Trạm mô phỏng sống cho phép bắn tin nhắn/bình luận có chữ ký HMAC thật của Zalo, Facebook Comment, Messenger, TikTok Shop và TikTok DM để kiểm thử trọn luồng hội thoại tồn kho chi nhánh, tự học NLP/RAG và xem trước giao diện Thẻ Xác Nhận Đơn Hàng của từng nền tảng ngay trên máy cục bộ trước khi đấu nối Token doanh nghiệp thật.
2. **Giám Định Ảnh Hàng Lỗi (`DAMAGE_PROOF` trên OpenCV CPU):** Phân tích mức sai số nén `ELA` phát hiện dấu hiệu cắt ghép vết rách/bẩn nhân tạo, đối chiếu khoảng cách màu `CIELAB Delta-E` (có chuẩn hóa cân bằng trắng) với ảnh SKU gốc trong đơn và so sánh phí ship thu hồi 2 chiều với giá vốn `Moving WAC` để tham mưu tặng Voucher giữ hàng hay thu hồi đổi 1-1.
3. **Radar Cụm Gian Lận Ẩn Danh & Hồ Sơ Pháp Chứng `SHA-256`:** Dựng đồ thị phát hiện nhiều tài khoản khác nhau dùng chung số tài khoản nhận tiền hoàn (qua `Blind Index`) hoặc nộp lại biến thể của cùng một biên lai (qua mã băm thị giác `pHash Hamming <= 6`), xuất hồ sơ pháp chứng PDF/QR niêm phong chuỗi băm phục vụ giải trình tranh chấp trên sàn.
4. **Nhiệt Kế Cảm Xúc Tiếng Việt (`Sentiment Trajectory` < 10 ms CPU):** Đo vận tốc bức xúc qua từng lượt chat để tự gắn nhãn `🔥 Nguy cơ leo thang` đẩy lên đầu hàng đợi trực ca và chuyển `@TryVibe AI` sang kịch bản hạ nhiệt kèm đề xuất Voucher xin lỗi vẫn bảo toàn ngưỡng `Margin Guard >= 15%`.

---

## 10. Lộ Trình Triển Khai Tổng Thể & Quy Chuẩn Nghiệm Thu 6 Lớp

### 10.1. Thứ Tự Các Giai Đoạn Triển Khai Khép Kín
* **Nền tảng Giai đoạn 0 → 4 (Bảo toàn):** Self-Hosted AI Try-On (2 chế độ CUDA cục bộ / `REMOTE_STREAM_VTON_URL` hoặc bỏ qua mượt trên macOS 16 GB), 5 khiên Zero-Trust, tự hủy ảnh 15 phút và khung `8-Layer AI Harness`.
* **Giai đoạn 5 (P0):** Dọn sạch cổng `:3002`, dựng Transactional Outbox Relay + RabbitMQ Consumers, Thẻ kho bất biến, kế toán giá vốn `Moving WAC + Landed Cost + FIFO`.
* **Giai đoạn 6 (P0):** OMS bán lẻ đa kho `1:N`, 4 hãng vận chuyển + QR thật, đặt giữ hàng Showroom `0₫` (`RESERVE_IN_STORE` kèm chốt chống găm hàng `Anti-Hoarding`), `RMA` đổi size và 4 phân mục Nhập hàng nội bộ + Phiếu Zalo/VietQR.
* **Giai đoạn 7 (P0):** Biên lai bản mềm `BL-YYYY-XXXXXX` ký `HMAC-SHA256` trong lịch sử đơn và HĐĐT GTGT `1C26TTR` tự điều chỉnh giảm khi hoàn hàng.
* **Giai đoạn 8 (P1):** Sân khấu Phối đồ Người mẫu Lai 3 Tầng tự đổi giới tính, Video Hero hẹn giờ, Flash Sale, Voucher `Margin Guard`, KOL 4 tầng, 6 luồng Remarketing và Loyalty RFM.
* **Giai đoạn 9A & 9B (P1/P2):** SafeCSKH v2 đa góc (có `Early-Exit OCR 0°`), Mật mã hội thoại 4 lớp, `@TryVibe AI` ẩn kênh, `Zero-Click Auto-Assign`, BI Thác P&L vẽ biểu đồ SVG và dự báo `NHAP_AI v2` khóa duyệt `HITL + 2FA`.
* **Giai đoạn 10 (`UPG-01..04` — Kỷ luật tách module độc lập):** Cổng Webhook 6 mặt trận (`Zalo OA/ZBS`, `FB Comment`, `Messenger Utility`, `TikTok Shop`, `TikTok DM`, `Web`), Bảng ánh xạ Link Đa Sàn (`channel-listings`), Showroom Geo-Fallback (`showroom-geo`), Đặt giữ hàng `0₫` (`in-store-reservation`), Chu trình tự học từ vựng NLP (`shadow-learning` với `Multi-source Quorum`) & bù RAG gắn `channel_scope`, Bộ phát Thẻ xác nhận đơn đa nền tảng (`omnichannel-order-card.dispatcher`) và Trạm giả lập `Omnichannel Sandbox Simulator` — **tất cả tách thành module/service riêng**, không phình thêm các tệp dịch vụ lớn sẵn có.

### 10.2. Tiêu Chuẩn Nghiệm Thu Thực Chứng 6 Lớp & 6 Cổng Lệnh Kiểm Định
Mọi tính năng trong đặc tả này chỉ được xác nhận hoàn thành (`PASS`) khi có đủ bằng chứng mã nguồn thực tế qua **6 lớp** (`PostgreSQL 16 Idempotent Schema` $\rightarrow$ `@atelier/contracts Zod & RBAC` $\rightarrow$ `Service Logic không gán cứng` $\rightarrow$ `BFF Security Guard + Layer-5 Redaction + Audit Log` $\rightarrow$ `UI :3000/:3001 nối API & Socket thật` $\rightarrow$ `Automated Tests`) và vượt qua tuần tự **6 cổng kiểm định tự động** (đa nền tảng qua `./run --verify` & `./run --smoke-test`):
1. `pnpm typecheck`
2. `pnpm lint`
3. `pnpm test`
4. `pnpm eval:ai`
5. `pnpm verify:vton-selfhosted` *(kiểm định toàn phần GPU worker trên máy có NVIDIA CUDA; trên macOS không CUDA xác minh hợp đồng fail-closed & luồng `ai-tryon :4009`)*
6. `pnpm verify:all`
