# Hồ Sơ Tổng Kết & Nghiệm Thu Liên Thông Mã A → Mã B → Mã C → Mã D (Mốc M3)

**Đồ án:** Website thời trang thông minh **TryVibe · Fashion Atelier (v9.0)**  
**Học phần:** MAN104 — Quản lý dự án CNTT · **Lớp:** 23DTHB2 · **GVHD:** ThS. Nguyễn Mạnh Hùng  
**Nhánh bàn giao:** `origin/Le_Bao` · **Phạm vi nghiệm thu:** Mốc M1 (Ngày 6), Mốc M2 (Ngày 10) & **Mốc M3 (Ngày 16 / 25 ngày)** — Hoàn tất **100% Mã A–D (`38,60 / 72,50 trđ BAC`, phí Cloud AI `0đ`)**

---

## Mục lục

- [1. Thông Tin Nhóm 3 và Tổng Quan EVM đến Mốc M3](#1-thông-tin-nhóm-3-và-tổng-quan-evm-đến-mốc-m3)
- [2. Lộ Trình 4 Đợt Bàn Giao Mã D và Ràng Buộc Kế Thừa](#2-lộ-trình-4-đợt-bàn-giao-mã-d-và-ràng-buộc-kế-thừa)
- [3. Bảng Đối Chiếu Hạng Mục Nghiệm Thu Mã D và Mã Nguồn Thực Tế](#3-bảng-đối-chiếu-hạng-mục-nghiệm-thu-mã-d-và-mã-nguồn-thực-tế)
- [4. Giải Quyết 2 Điểm Nghẽn Tiến Độ BT04 Mục B7.3 và B8.1](#4-giải-quyết-2-điểm-nghẽn-tiến-độ-bt04-mục-b73-và-b81)
- [5. Tổng Kết Kiểm Chứng Tự Động 605 Bài Kiểm Thử và 4 Cổng Offline](#5-tổng-kết-kiểm-chứng-tự-động-605-bài-kiểm-thử-và-4-cổng-offline)
- [6. Sơ Đồ Truy Vết Liên Thông Sang Mã E và F Cùng Xác Nhận Nghiệm Thu](#6-sơ-đồ-truy-vết-liên-thông-sang-mã-e-và-f-cùng-xác-nhận-nghiệm-thu)

---

## 1. Thông Tin Nhóm 3 và Tổng Quan EVM đến Mốc M3

### 1.1. Phân công nhân sự Nhóm 3 (MAN104 · Lớp 23DTHB2)

| Mã TV | Họ và tên | MSSV | Vai trò & Trách nhiệm chính |
| :--- | :--- | :--- | :--- |
| **TV1** | **Quan Ngọc Như** | `2380601592` | Trưởng nhóm (PM), Khảo sát (Mã A), Phân tích yêu cầu (Mã B), Thiết kế phối hợp & Kiểm thử |
| **TV2** | **Lê Bảo** | `2380600137` | **Chủ trì Mã C & Mã D:** Lập trình Website (Storefront `:3000`, Admin Portal `:3001`), BFF & Tích hợp hệ thống |
| **TV3** | **Huỳnh Anh Tuấn** | `2380602439` | Phát triển Gợi ý thông minh & AI thử đồ ảo (CatVTON, Tư vấn size, Mix & Match, Local AI Ollama) |

### 1.2. Tổng hợp EVM liên thông Mã A → Mã B → Mã C → Mã D (Mốc M3 · Ngày 16 / 25 ngày)

Theo hồ sơ quản lý chi phí [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) (`BAC = 72,50 trđ` + `2,50 trđ` dự phòng quản lý = `75,00 trđ`; `NPV = +75,98 trđ`; `ROI = 146,67%`; hoàn vốn `1,46 năm`), tính đến hết **Mốc M3 (Ngày 16 / 25 ngày)**, Nhóm 3 đã hoàn tất **4/8 hạng mục WBS đạt 100%** với tổng giá trị bàn giao liên thông **`38,60 triệu đồng / 72,50 trđ BAC` (`53,24%` BAC)** và giữ vững **phí Cloud AI = `0,00 trđ (0đ)`**:

| Mã WBS | Giai đoạn / Hạng mục bàn giao | Thời gian | Chủ trì (Phối hợp) | Ngân sách (trđ) | Tỷ lệ | Mốc & Bằng chứng bàn giao |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| **Mã A** | Khảo sát & xác định phạm vi website TryVibe | N1–N3 (3 ngày) | **TV1** (PH: TV2, TV3) | `8,10` | **100%** | [ggform](../../ggform) · [BT01](../BT01_KhoiTaoDuAn_TamXuan_v2.docx) · [BT02](../BT/BT_Buoi1/BT02_ScopeBaseline_nhóm_3.doc) · [WBS](../BT/BT_Buoi1/WBS_nhóm_3.csv) |
| **Mã B** | Phân tích yêu cầu & chức năng (SRS, RBAC, xóa ảnh 15 phút) | N4–N6 (3 ngày) | **TV1** (PH: TV2, TV3) | `8,10` | **100%** | **Mốc M1 (Ngày 6)** · [SRS](../../DacTaNghiepVu_WebThoiTrang.docx) · [BT04](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) |
| **Mã C** | Thiết kế UI/UX Quiet Luxury, 10 CSDL PostgreSQL cô lập & BFF/Local AI 0đ | N7–N10 (4 ngày) | **TV2** (PH: TV1, TV3) | `11,20` | **100%** | **Mốc M2 (Ngày 10)** · 4 commits (`67ed86a`, `8144294`, `dcb5d07`, `eaeb4e8`) · [Hồ sơ Mã C](../ma-c/README.md) |
| **Mã D** | Lập trình website bán hàng TryVibe (Storefront, Admin Portal, Sào 3D, tài khoản, giỏ hàng, giữ tồn kho Flash Sale 0% oversell, thanh toán & RMA) | N11–N16 (6 ngày) | **TV2** (PH: TV1, TV3) | `11,20` | **100%** | **Mốc M3 (Ngày 16)** · 4 đợt sạch (D1–D4) · [Phần 1](./01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md) · [Phần 2](./02_FLASH_SALE_0_OVERSELL_THANH_TOAN_RMA.md) |
| **Tổng A–D** | **4/8 hạng mục WBS đã nghiệm thu liên thông** | **N1–N16 (16/25 ngày)** | **Cả Nhóm 3** | **`38,60 / 72,50`** | **100%** | **Mốc M3 Đạt · Phí Cloud AI = `0,00 trđ (0đ)`** |

---

## 2. Lộ Trình 4 Đợt Bàn Giao Mã D và Ràng Buộc Kế Thừa

### 2.1. Tổng hợp 4 đợt commit sạch trên nhánh `origin/Le_Bao`

| Đợt | Commit (`origin/Le_Bao`) | Quy mô | Nội dung bàn giao trọng tâm | Tài liệu & Kiểm thử tương ứng |
| :---: | :--- | :---: | :--- | :--- |
| **D1** | `89db2b8` — `Tài khoản, Danh mục, Media & Sào 3D` | 94 tệp | `auth-customer` (`:4001`), `catalog-lookbook` (`:4002`), `media-pipeline` (`:4003`), Sào đồ 3D WebGL (`rack-3d`) | [01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md](./01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md) · `55` TS tests + `9` OAuth suites |
| **D2** | `79b41ec` — `Giỏ hàng & Giữ tồn kho Flash Sale 0% oversell` | 55 tệp | `cart-outfit` (`:4005` — Combo `-5%/-10%`, Freeship `2.000.000₫`), `inventory` (`:4004` — Redis Lua + PG `FOR UPDATE`), [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs) | `cart-outfit` (`14` tests [pricing.spec.ts](../../services/cart-outfit/src/cart/pricing.spec.ts)) + `inventory` (`29` tests) · `100` req / `15` tồn (`0%` oversell) |
| **D3** | `661fbb2` — `Thanh toán đa cổng, Đơn hàng OMS/POS & Đổi trả RMA` | 129 tệp | `order-rma` (`:4006` — OMS/POS, 4 hãng vận chuyển, AWB PDF/QR, RMA QC 3 tiêu chí), `payment-promo` (`:4007` — VietQR/VNPay/MoMo/PayOS/COD, HĐĐT TT78), `notify-review` (`:4008` — Email/Zalo ZNS DLQ, Review AI 0₫) | [02_FLASH_SALE_0_OVERSELL_THANH_TOAN_RMA.md](./02_FLASH_SALE_0_OVERSELL_THANH_TOAN_RMA.md) · `order-rma` (`32`), `payment-promo` (`45`), `notify-review` (`10`) = `87` tests |
| **D4** | Chốt nghiệm thu — `Tổng kết & Nghiệm thu Mã D — Bộ khởi chạy & Kiểm chứng toàn website` | Bộ khởi chạy + cổng kiểm chứng + hồ sơ | Bộ khởi chạy 1 chạm ([run](../../run), [run.cmd](../../run.cmd), [run.ps1](../../run.ps1), [.dockerignore](../../.dockerignore), [run.mjs](../../scripts/run.mjs), [local-infra-dev.mjs](../../scripts/local-infra-dev.mjs), [start-all.mjs](../../scripts/start-all.mjs), [restore-catalog-demo.mjs](../../scripts/restore-catalog-demo.mjs), [clean-slate.mjs](../../scripts/clean-slate.mjs)), cổng [verify-ecommerce-ma-d.mjs](../../scripts/verify-ecommerce-ma-d.mjs) (`pnpm verify:ma-d`), [docs/ma-d/README.md](./README.md) & [README.md](../../README.md) | **605/605 tests PASS** (`392` TS + `9` OAuth + `204` Python) · **4/4 cổng offline PASS** (`10/10`, `5/5`, `5/5`, `6/6`) · Git Safety `0` lỗi |

### 2.2. Ràng buộc kế thừa bất biến từ Mã C và chuẩn kiến trúc 2 Cổng v9.0

- **Toàn vẹn 10 lược đồ CSDL cô lập Mã C:** Giữ nguyên 100% các tệp `schema.sql` đã khóa chuẩn tại [02_CSDL_POSTGRESQL_CO_LAP_ERD.md](../ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md) (`144` bảng + `alembic_version`, `3` Materialized Views, `5` triggers bất biến, `10` role `svc_*` tách biệt).
- **Kiến trúc 2 Cổng thuần nhất & 0₫ Cloud AI:** Toàn bộ 8 dịch vụ bán hàng và bộ khởi chạy 1 chạm quản lý đồng bộ **13 tiến trình** (`Storefront :3000`, `Admin Portal :3001`, `BFF :4000`, `8` NestJS microservices `:4001..:4008`, `AI Try-On :4009`, `MCP Copilot :4010`); tuyệt đối `0` SDK Cloud AI trả phí và `0` đường dẫn máy cá nhân cứng.
- **Chuẩn phân trang & trải nghiệm bảng dữ liệu:** 100% bảng quản trị Admin Portal (`:3001`) và danh sách/lưới động Storefront (`:3000`) dùng thống nhất `usePagination` + `PaginationBar` bọc trong `overflow-x-auto w-full`.

---

## 3. Bảng Đối Chiếu Hạng Mục Nghiệm Thu Mã D và Mã Nguồn Thực Tế

| STT | Hạng mục trong mô tả Mã D (BT04 / WBS) | Năng lực kỹ thuật đã hoàn thiện | Đường dẫn tệp nguồn thực tế (nhánh `origin/Le_Bao`) |
| :-: | :--- | :--- | :--- |
| 1 | **Storefront Quiet Luxury (22 tuyến `:3000`)** | Đủ 22 tuyến khách hàng (Trang chủ `#rack`, Bộ sưu tập, PDP, Thương hiệu, Tạp chí Lookbook, Phối đồ 7 lớp, Thử đồ AI, Giỏ hàng, Thanh toán, Kết quả, Khuyến mãi, Đơn hàng, Tra cứu ẩn PII, Biên lai QR, Đăng nhập/Đăng ký/Quên mật khẩu/Tài khoản 7 tab); 100% lưới/bảng phân trang chuẩn; 0 trường giá vốn | [page.tsx](../../apps/storefront/src/app/page.tsx) · [bo-suu-tap](../../apps/storefront/src/app/bo-suu-tap/%5B%5B...slug%5D%5D/page.tsx) · [san-pham](../../apps/storefront/src/app/san-pham/%5Bslug%5D/page.tsx) · [gio-hang](../../apps/storefront/src/app/gio-hang/page.tsx) · [thanh-toan](../../apps/storefront/src/app/thanh-toan/page.tsx) · [tai-khoan](../../apps/storefront/src/app/tai-khoan/page.tsx) · [PaginationBar.tsx](../../apps/storefront/src/components/PaginationBar.tsx) |
| 2 | **Admin Portal (5 nhóm / 22 tab RBAC `:3001`)** | 5 nhóm điều hành / 22 tab bảo vệ kép `AdminRoleGuard` + `TwoFactorGate`, hợp nhất Thu mua B2B (PO/GRN/RTV/AP), Tồn kho 2 bước, Đơn hàng OMS/RMA, Thanh toán & HĐĐT, Flash Sale, IAM/Audit, BI; 100% bảng phân trang `overflow-x-auto w-full` | [admin-navigation.ts](../../apps/admin-portal/src/lib/admin-navigation.ts) · [InventoryLedgerTab.tsx](../../apps/admin-portal/src/components/tabs/InventoryLedgerTab.tsx) · [TwoStepTransfersPanel.tsx](../../apps/admin-portal/src/components/tabs/inventory/TwoStepTransfersPanel.tsx) · [ProcurementTab.tsx](../../apps/admin-portal/src/components/tabs/ProcurementTab.tsx) · [OrdersRmaTab.tsx](../../apps/admin-portal/src/components/tabs/OrdersRmaTab.tsx) · [PaymentLedgerTab.tsx](../../apps/admin-portal/src/components/tabs/PaymentLedgerTab.tsx) · [EInvoiceFinancePanel.tsx](../../apps/admin-portal/src/components/tabs/finance/EInvoiceFinancePanel.tsx) · [CampaignsFlashSaleTab.tsx](../../apps/admin-portal/src/components/tabs/CampaignsFlashSaleTab.tsx) · [CatalogMatrixTab.tsx](../../apps/admin-portal/src/components/tabs/CatalogMatrixTab.tsx) · [IamAuditTab.tsx](../../apps/admin-portal/src/components/tabs/IamAuditTab.tsx) · [AnalyticsBiTab.tsx](../../apps/admin-portal/src/components/tabs/AnalyticsBiTab.tsx) |
| 3 | **Sào đồ 3D tương tác & Đường ống Media (`:4003`)** | React Three Fiber + GSAP ScrollTrigger (0 `setState` ở 60Hz), con lắc lò xo 2 trục theo trọng lượng vải, 3 GLSL shaders (12-tap Poisson DOF, 118 hạt bụi vàng, bóng tường), tự hạ cấp 2D cho máy yếu & giải phóng VRAM; kiểm chuẩn Magic Bytes, WebP `2:3` & `3:4`, khóa tài sản Hero `409` | [ClothingRack3D.tsx](../../apps/storefront/src/features/rack-3d/ClothingRack3D.tsx) · [RackCanvasR3F.tsx](../../apps/storefront/src/features/rack-3d/RackCanvasR3F.tsx) · [FlatRackFallback.tsx](../../apps/storefront/src/features/rack-3d/FlatRackFallback.tsx) · [springPendulum.ts](../../apps/storefront/src/features/rack-3d/physics/springPendulum.ts) · [garmentPoisson.glsl.ts](../../apps/storefront/src/features/rack-3d/shaders/garmentPoisson.glsl.ts) · [sparkParticles.glsl.ts](../../apps/storefront/src/features/rack-3d/shaders/sparkParticles.glsl.ts) · [wallShadow.glsl.ts](../../apps/storefront/src/features/rack-3d/shaders/wallShadow.glsl.ts) · [media.service.ts](../../services/media-pipeline/src/media/media.service.ts) |
| 4 | **Tài khoản, OAuth2 2-Cổng, 2FA, IAM & Loyalty (`:4001`)** | JWT RS256 2048-bit JWKS, Argon2id, xoay vòng Refresh Token, TOTP RFC 6238 & Email OTP (khóa 5 lần sai, `FOR UPDATE` mã khôi phục), OAuth2 PKCE `S256` + `oauthTicket` 1 lần (chặn cứng `PARTNER_OAUTH_FORBIDDEN`), ví điểm Loyalty 4 hạng + trigger append-only, RFM 6 nhóm & Wishlist | [jwks.service.ts](../../services/auth-customer/src/crypto/jwks.service.ts) · [oauth.service.ts](../../services/auth-customer/src/services/oauth.service.ts) · [oauth-policy.test.ts](../../services/auth-customer/test/oauth-policy.test.ts) · [iam.controller.ts](../../services/auth-customer/src/controllers/iam.controller.ts) · [loyalty.service.ts](../../services/auth-customer/src/loyalty/loyalty.service.ts) · [auth schema.sql](../../services/auth-customer/src/db/schema.sql) |
| 5 | **Danh mục SPU/SKU, Lookbook Hotspots & Tư vấn Size (`:4002`)** | Quản trị SPU/SKU, Thương hiệu & Bản quyền, Lookbook Hotspots (`[0..100]`), Editorial CMS, 3 Social Feeds sạch Layer-5, tìm kiếm tiếng Việt Meilisearch + Hybrid RAG RRF `k=60`, Cố vấn Size 4 vùng giải phẫu hiệu chỉnh cộng đồng & đồng bộ WAC/Outbox idempotent | [catalog.service.ts](../../services/catalog-lookbook/src/catalog/catalog.service.ts) · [lookbook-hotspots.controller.ts](../../services/catalog-lookbook/src/lookbooks/lookbook-hotspots.controller.ts) · [meilisearch.service.ts](../../services/catalog-lookbook/src/search/meilisearch.service.ts) · [size-recommender.ts](../../services/catalog-lookbook/src/catalog/size-recommender.ts) |
| 6 | **Giỏ hàng Combo, Phối đồ 7 lớp & Freeship (`:4005`)** | Giỏ hàng Redis TTL 30 ngày + PostgreSQL `cart_db`, hợp nhất giỏ khách vãng lai → thành viên idempotent, quy tắc giảm Combo máy chủ (`computeComboDiscountPct`: `2` slot `-5%`, `>= 3` slot `-10%`), thanh tiến độ Freeship `2.000.000₫` và hộp quà | [cart-outfit.service.ts](../../services/cart-outfit/src/cart/cart-outfit.service.ts) · [pricing.ts](../../services/cart-outfit/src/cart/pricing.ts) · [pricing.spec.ts](../../services/cart-outfit/src/cart/pricing.spec.ts) |
| 7 | **Giữ tồn kho Flash Sale 0% oversell & 0% deadlock (`:4004`, `:4007`)** | Sắp xếp `skuId` tăng dần (`compareUuidAsc`) + `ORDER BY warehouse_id ASC FOR UPDATE`, Lớp 1 Redis Lua (`-- ATELIER_LUA_RESERVE`), Lớp 2 PG ACID (`available_qty >= qty`), tự rollback `atomicRelease` + đồng bộ ngược DB, khóa suất `flash_sold <= flash_quota`, Kill-Switch & Margin Guard | [inventory.service.ts](../../services/inventory/src/services/inventory.service.ts) · [redis.service.ts](../../services/inventory/src/infra/redis.service.ts) · [campaigns-flash-sale.service.ts](../../services/payment-promo/src/marketing/campaigns-flash-sale.service.ts) · [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs) |
| 8 | **Thanh toán đa cổng Sandbox, Webhook & HĐĐT bất biến (`:4007`)** | 5 kênh thanh toán `SANDBOX_LOCAL`/`LIVE` (VietQR/SePay, VNPay v2.1.0, MoMo v2, PayOS, COD + POS), xác thực hằng thời gian `timingSafeEqual`, chống trùng `processed_webhooks`, thanh toán trễ `LATE_PAYMENT_NEEDS_REFUND`, biên lai `BL-YYYY-NNNNNN`, HĐĐT TT78 8 số & **4 trigger `TAX_DOCUMENT_IMMUTABLE`** | [payments.service.ts](../../services/payment-promo/src/payments/payments.service.ts) · [sepay.adapter.ts](../../services/payment-promo/src/payments/adapters/sepay.adapter.ts) · [vnpay.adapter.ts](../../services/payment-promo/src/payments/adapters/vnpay.adapter.ts) · [momo.adapter.ts](../../services/payment-promo/src/payments/adapters/momo.adapter.ts) · [payos.adapter.ts](../../services/payment-promo/src/payments/adapters/payos.adapter.ts) · [einvoice.service.ts](../../services/payment-promo/src/einvoice/einvoice.service.ts) · [payment schema.sql](../../services/payment-promo/src/db/schema.sql) |
| 9 | **Đơn hàng OMS/POS, 4 Hãng vận chuyển & Đổi trả RMA (`:4006`)** | 6 kênh đơn hàng, `idempotency_key`, tách kiện đa kho `1:N`, in AWB PDF/QR chuẩn ISO/IEC 18004, đối soát COD hàng loạt, 4 hãng vận chuyển (GHN, GHTK, ViettelPost, AhaMove), RMA đa dòng (`INSTANT_2WAY` / `STANDARD_QC`), QC 3 tiêu chí, hoàn kho/đơn thay thế/hoàn tiền chuẩn `net_refundable_unit_vnd` | [order-rma.service.ts](../../services/order-rma/src/services/order-rma.service.ts) · [rma.controller.ts](../../services/order-rma/src/controllers/rma.controller.ts) · [ghn.adapter.ts](../../services/order-rma/src/shipping/ghn.adapter.ts) · [ghtk.adapter.ts](../../services/order-rma/src/shipping/ghtk.adapter.ts) · [viettelpost.adapter.ts](../../services/order-rma/src/shipping/viettelpost.adapter.ts) · [ahamove.adapter.ts](../../services/order-rma/src/shipping/ahamove.adapter.ts) · [awb-pdf.helper.ts](../../services/order-rma/src/shipping/awb-pdf.helper.ts) |
| 10 | **Thông báo đa kênh Email/ZNS DLQ & Đánh giá AI 0₫ (`:4008`)** | Chống gửi trùng `UNIQUE (event_id, channel)`, Zalo ZNS retry 3 lần đẩy về DLQ `atelier.notify.dlq`, 6 luồng Remarketing tôn trọng giờ yên tĩnh `22:00–08:00`, đánh giá xác thực đã giao kèm phân tích cảm xúc tiếng Việt Local Ollama (`costUsd: 0`) + fallback từ điển | [notification.service.ts](../../services/notify-review/src/notifications/notification.service.ts) · [notify-dlq.service.ts](../../services/notify-review/src/notifications/notify-dlq.service.ts) · [sentiment.service.ts](../../services/notify-review/src/reviews/sentiment.service.ts) · [remarketing-automation.service.ts](../../services/notify-review/src/marketing/remarketing-automation.service.ts) |
| 11 | **Bộ khởi chạy 1 chạm 2 cổng v9.0 & Cổng kiểm chứng Mã D** | Khởi động đồng bộ hạ tầng Docker hoặc Local Dev Harness + 13 tiến trình ứng dụng (`:3000/:3001` + `:4000..:4010`), khôi phục danh mục demo `0đ` dòng tiền, dọn sạch trạng thái và kiểm chứng offline 6/6 cổng Mã D | [run](../../run) · [run.cmd](../../run.cmd) · [run.ps1](../../run.ps1) · [run.mjs](../../scripts/run.mjs) · [local-infra-dev.mjs](../../scripts/local-infra-dev.mjs) · [start-all.mjs](../../scripts/start-all.mjs) · [restore-catalog-demo.mjs](../../scripts/restore-catalog-demo.mjs) · [clean-slate.mjs](../../scripts/clean-slate.mjs) · [verify-ecommerce-ma-d.mjs](../../scripts/verify-ecommerce-ma-d.mjs) |

---

## 4. Giải Quyết 2 Điểm Nghẽn Tiến Độ BT04 Mục B7.3 và B8.1

| Điểm nghẽn BT04 (Mục B7.3) | Biện pháp xử lý triển khai (Mục B8.1) | Kết quả xác minh thực tế |
| :--- | :--- | :--- |
| **Điểm nghẽn 1:** Xung đột giao dịch khóa giữ tồn kho đồng thời trong **Flash Sale** (nguy cơ bán âm kho *oversell* & khóa chết *deadlock* `40P01` khi nhiều đơn đặt chéo SKU). | Khóa phòng thủ 4 bước tại [inventory.service.ts](../../services/inventory/src/services/inventory.service.ts) & [redis.service.ts](../../services/inventory/src/infra/redis.service.ts): (1) Gộp trùng & sắp xếp tăng dần `skuId` + `ORDER BY warehouse_id ASC FOR UPDATE` triệt tiêu 100% chu trình khóa AB/BA; (2) Lớp 1 Redis Lua `-- ATELIER_LUA_RESERVE`; (3) Lớp 2 PostgreSQL `available_qty >= qty`; (4) Tự động `atomicRelease` + đồng bộ ngược từ DB; kết hợp khóa suất `flash_sold <= flash_quota` tại `payment-promo :4007`. | Kịch bản [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs) (`100` req đồng thời / `15` tồn kho): đúng **`15` HTTP `201`**, **`85` HTTP `409`**, **`0%` oversell**, **`0` deadlock**; `29/29` unit tests `inventory` PASS. |
| **Điểm nghẽn 2:** Lỗi **giao chạm (handshake) webhook sandbox VietQR / VNPay** (khác chuẩn chữ ký, gửi lặp gây tính tiền 2 lần, thanh toán trễ sau 15 phút giữ tồn, lệ thuộc sandbox bên ngoài). | Chuẩn hóa 5 adapter `SANDBOX_LOCAL`/`LIVE` tại [payments.service.ts](../../services/payment-promo/src/payments/payments.service.ts): xác thực hằng thời gian `timingSafeEqual` (HMAC-SHA256 / VNPay HMAC-SHA512 / SePay `Apikey`), chống trùng nguyên tử `PK (provider, provider_event_id)` trên `processed_webhooks`, gắn nhãn `LATE_PAYMENT_NEEDS_REFUND` khi đơn quá hạn 15 phút và mở 2 tuyến giả lập cục bộ (`dev-simulate-webhook`, `sepay/simulate`). | **`0` double-charge**, trả cứng **`401 PAYMENT_SIGNATURE_INVALID`** khi sai chữ ký, chạy thông suốt 100% ngoại tuyến; `45/45` unit tests `payment-promo` PASS. |

---

## 5. Tổng Kết Kiểm Chứng Tự Động 605 Bài Kiểm Thử và 4 Cổng Offline

### 5.1. Bảng kết quả nghiệm thu tự động toàn nền tảng (100% PASS)

| Hạng mục kiểm chứng | Lệnh thực thi chuẩn | Phạm vi xác minh | Kết quả đạt được |
| :--- | :--- | :--- | :---: |
| **Unit & Integration TS (14/14 WS)** | `pnpm exec vitest run` | Đủ **14/14 TS workspaces** (`71/71` tệp `*.spec.ts` trên PGlite thật — [vitest.workspace.ts](../../vitest.workspace.ts)) | **392/392 PASS** |
| **Chính sách OAuth2 & 2 Cổng** | `pnpm --filter @atelier/auth-customer test:oauth` | Tách biệt `LOCAL`/`OAUTH`, PKCE `S256`, `oauthTicket` 1 lần, chặn cứng `PARTNER_OAUTH_FORBIDDEN` | **9/9 PASS** |
| **Python AI Try-On Suite** | `Push-Location services/ai-tryon; .\.venv\Scripts\pytest.exe -q; Pop-Location` | FastAPI `:4009`, CatVTON fail-closed (`self_hosted`/`false`), Redis SHA-256 cache, tự xóa ảnh `900s` | **204/204 PASS** |
| **Tổng bộ kiểm thử tự động** | `392 TS + 9 OAuth + 204 Python` | Bao phủ toàn bộ Monorepo TypeScript, OAuth2 & Python AI Try-On | **605/605 PASS** |
| **Cổng 1 — UI/UX Quiet Luxury** | `node scripts/verify-ui-atelier.mjs` | Tokens Quiet Luxury, 2 cổng `:3000/:3001`, phân trang bảng, `0` Cloud AI SDK | **10/10 PASS** |
| **Cổng 2 — 10 CSDL Cô lập** | `pnpm verify:db` | 10 DB cô lập, 144 bảng + `alembic_version`, 3 MVs, 5 triggers, 10 role `svc_*` trên PGlite | **5/5 PASS** |
| **Cổng 3 — BFF & Local AI 0₫** | `pnpm verify:arch` | BFF `:4000` Zero Direct DB, MCP `:4010` read-only, Local AI fail-closed, `900s` auto-purge | **5/5 PASS** |
| **Cổng 4 — Nghiệm thu Mã D** | `pnpm verify:ma-d` | 6 cổng nghiệm thu toàn website bán hàng tại [verify-ecommerce-ma-d.mjs](../../scripts/verify-ecommerce-ma-d.mjs) | **6/6 PASS** |
| **Cổng An toàn Git & Bí mật** | `node scripts/check-git-safety.mjs` | Chặn rò rỉ `.env`, `.secrets/`, khóa RSA/TLS và tệp tạm lên kho mã nguồn | **PASS (0 lỗi)** |

### 5.2. Chi tiết 6 cổng kiểm chứng offline Mã D (`pnpm verify:ma-d`)

| Cổng | Tên cổng trong `scripts/verify-ecommerce-ma-d.mjs` | Hạng mục xác minh tự động (< 5s, 100% offline) |
| :---: | :--- | :--- |
| **GATE 1** | Storefront Sào 3D & tuyến bán hàng (`apps/storefront`) | Đủ `7/7` tệp lõi `rack-3d` (R3F, con lắc, 3 GLSL shaders) & `11/11` cụm tuyến bán hàng trọng yếu |
| **GATE 2** | Admin Portal 22 tab vận hành (`apps/admin-portal`) | Đủ `5` nhóm / `22` tab RBAC tại `admin-navigation.ts` & `10/10` panel/tab vận hành lõi Mã D |
| **GATE 3** | Tài khoản, OAuth 2-Portal, Danh mục & Media | Đủ `8/8` mô-đun lõi, `JwksService` RS256 và chặn cứng `PARTNER_OAUTH_FORBIDDEN` |
| **GATE 4** | Giỏ hàng Combo & Giữ tồn kho Flash Sale 0% oversell | `computeComboDiscountPct` + `computeCartTotals`, Redis Lua `RESERVE`/`RELEASE`, khóa `skuId` tăng dần + `FOR UPDATE` + `atomicRelease` + `stress-flash-sale.mjs` |
| **GATE 5** | Thanh toán sandbox, Flash Sale Quota, OMS/POS, RMA & Thông báo | `4/4` payment adapters + HMAC-SHA256 + `processed_webhooks` + `flash_sold <= flash_quota` + `TAX_DOCUMENT_IMMUTABLE` + RMA + `4/4` hãng vận chuyển + DLQ & `costUsd: 0` |
| **GATE 6** | Bộ khởi chạy 1 chạm 2 cổng v9.0 & 14 TS Test Workspaces | Đủ `9/9` tệp khởi chạy, `13/13` tiến trình trong `start-all.mjs`, `0` chuỗi di sản/SDK trả phí và đủ `14/14` workspace trong `vitest.workspace.ts` |

### 5.3. Chuỗi lệnh kiểm chứng chuẩn (Windows PowerShell 5.1)

```powershell
# 1. Quét an toàn Git & chạy đủ 4 cổng kiểm chứng offline (Mã C + Mã D)
node scripts/check-git-safety.mjs; node scripts/verify-ui-atelier.mjs; pnpm verify:db; pnpm verify:arch; pnpm verify:ma-d

# 2. Chạy toàn bộ 605 bài kiểm thử tự động (392 TS + 9 OAuth + 204 Python)
pnpm exec vitest run; pnpm --filter @atelier/auth-customer test:oauth
Push-Location services/ai-tryon; .\.venv\Scripts\pytest.exe -q; Pop-Location
```

---

## 6. Sơ Đồ Truy Vết Liên Thông Sang Mã E và F Cùng Xác Nhận Nghiệm Thu

### 6.1. Sơ đồ truy vết liên thông WBS dự án TryVibe v9.0

```mermaid
flowchart LR
    A["Mã A: Khảo sát & Phạm vi (N1-N3 · 8,10 trđ · TV1 · 100%)"]
    B["Mã B: Phân tích SRS & BT04 (N4-N6 · 8,10 trđ · TV1 · 100%)"]
    M1["Mốc M1 (Ngày 6): Chốt Phạm vi & SRS"]
    C["Mã C: UI/UX, 10 DB Cô lập & BFF/AI 0đ (N7-N10 · 11,20 trđ · TV2 · 100%)"]
    M2["Mốc M2 (Ngày 10): Nghiệm thu A-C (27,40 trđ)"]
    D1["Đợt D1 (89db2b8): Auth, Catalog, Media & Sào 3D (94 tệp)"]
    D2["Đợt D2 (79b41ec): Cart Combo & Flash Sale 0% Oversell (55 tệp)"]
    D3["Đợt D3 (661fbb2): Thanh toán Sandbox, OMS/POS & RMA (129 tệp)"]
    D4["Đợt D4: Bộ khởi chạy 1 chạm & Kiểm chứng Mã D (6/6 PASS)"]
    M3["Mốc M3 (Ngày 16): Nghiệm thu A-D (38,60 / 72,50 trđ · 605 tests · 0đ AI)"]
    E["Mã E: Gợi ý Thông minh & AI Thử đồ ảo CatVTON/Ollama (TV3 · 7,20 trđ)"]
    F["Mã F: Tích hợp Toàn diện Website + AI Realtime (N17-N20 · TV2 · 11,40 trđ)"]
    GH["Mã G & H: Kiểm thử UAT, Tài liệu & Bàn giao (N21-N25 · TV1 · 15,30 trđ)"]

    A --> B
    B --> M1
    M1 --> C
    C --> M2
    M2 --> D1
    D1 --> D2
    D2 --> D3
    D3 --> D4
    D4 --> M3
    M3 --> E
    M3 --> F
    E --> F
    F --> GH
```

### 6.2. Checklist nghiệm thu cuối cùng (Mốc M3 — Ngày 16 / 25 ngày)

- [x] **Hoàn tất liên thông Mã A → B → C → D (`38,60 / 72,50 trđ BAC`):** Đạt 100% trên 4/8 hạng mục WBS đầu tiên, duy trì cam kết **phí Cloud AI = `0,00 trđ (0đ)`** và kiến trúc **2 Cổng thuần nhất v9.0**.
- [x] **Hoàn tất trọn vẹn 4 đợt Mã D (`D1` `89db2b8` → `D2` `79b41ec` → `D3` `661fbb2` → `D4`):** Đủ 8 NestJS microservices (`:4001..:4008`), Sào 3D, Storefront 22 tuyến, Admin Portal 22 tab RBAC, bộ khởi chạy 1 chạm (`13` tiến trình) và cổng kiểm chứng [verify-ecommerce-ma-d.mjs](../../scripts/verify-ecommerce-ma-d.mjs).
- [x] **Xử lý dứt điểm 2 điểm nghẽn BT04 (`B7.3` & `B8.1`):** Giữ tồn kho Flash Sale 2 lớp `0% oversell` / `0 deadlock` và Thanh toán đa cổng Webhook Sandbox `0 double-charge`.
- [x] **Vượt qua 100% kiểm chứng tự động:** **605/605 tests PASS** (`392` TS trên `14/14` workspaces + `9` OAuth2 + `204` Python), **4/4 cổng kiểm chứng offline PASS** (`10/10`, `5/5`, `5/5`, `6/6`) và **Git Safety PASS (`0` lỗi)**.
- [x] **Sẵn sàng bàn giao chuyển pha:** Toàn bộ nền tảng website bán hàng, hợp đồng API và bộ khởi chạy 1 chạm sẵn sàng bàn giao sang **Mã E** (TV3 — Gợi ý thông minh & AI Thử đồ ảo) và **Mã F** (TV2 — Tích hợp toàn diện Website + AI).

| Mốc nghiệm thu | Thời điểm | Phạm vi chốt bàn giao | Người chủ trì bàn giao | Trạng thái |
| :--- | :--- | :--- | :--- | :---: |
| **Mốc M1** | Cuối Ngày 6 | Hoàn tất **Mã A + Mã B** (`16,20 trđ`): Khảo sát, Phạm vi, WBS, SRS 2 cổng & BT04 | TV1 — Quan Ngọc Như (`2380601592`) | Đã nghiệm thu |
| **Mốc M2** | Cuối Ngày 10 | Hoàn tất **Mã C** (`11,20 trđ`): UI/UX Quiet Luxury, 10 CSDL cô lập, BFF `:4000` & Local AI 0đ | TV2 — Lê Bảo (`2380600137`) | Đã nghiệm thu |
| **Mốc M3** | Cuối Ngày 16 | Hoàn tất **Mã D** (`11,20 trđ`, lũy kế **`38,60 trđ`**): Toàn bộ website bán hàng (D1–D4), 605 tests & 4 cổng offline | TV2 — Lê Bảo (`2380600137`) · PH: TV1, TV3 | **Đã nghiệm thu** |

---

Quay lại trang chủ kho mã nguồn: [README.md](../../README.md) · Hồ sơ liên thông Mã A–C: [docs/ma-c/README.md](../ma-c/README.md) · Mẫu môi trường an toàn: [.env.example](../../.env.example)
