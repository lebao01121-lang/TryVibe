# TÀI LIỆU TỔNG THỂ KIẾN TRÚC, PHÂN TÍCH NGHIỆP VỤ, SÀNG LỌC NHÁNH PHỤ & LỘ TRÌNH TINH GỌN — TRYVIBE FASHION STORE v9.0

> [!NOTE]
> **Đồng bộ mốc cập nhật `2026-12-24` (v9.0 → v10.0 · Đa nền tảng macOS Apple Silicon 16 GB RAM / Windows / Linux):** Tài liệu đặc tả toàn diện mới nhất — đã cập nhật chuẩn hạ tầng đa nền tảng (`.project-data/` tương đối, 1 bản Native Host Ollama hợp nhất `qwen3.5:4b` + `nomic-embed-text`, 2 chế độ AI Try-On `:4019`, minh bạch chi phí bên thứ 3 và 2 chốt chặn Anti-Hoarding + Multi-source Quorum) — được lưu chính thức tại [docs/DAC_TA_TOAN_DIEN_TRYVIBE_v10.md](docs/DAC_TA_TOAN_DIEN_TRYVIBE_v10.md). Tài liệu `lotrinh.md` bên dưới được giữ nguyên làm hồ sơ đối chiếu lịch sử mốc `2026-12-22`.

> **Tên dự án**: **TryVibe Fashion Store v9.0** — Nền tảng Thương mại Điện tử Thời trang Thông minh tích hợp Sảnh Studio Phối Đồ Trên Người Mẫu 3 Cột, Giá Treo 3D WebGL, Thử Đồ Ảo Local AI 0₫ & Trợ Lý **TryVibe Fashion Store AI** (SafeCSKH Zero-Trust)
> **Học phần / Nhóm thực hiện**: MAN104 · Lớp `23DTHB2` · GVHD: ThS. Nguyễn Mạnh Hùng · **Nhóm 3** (TV1 Quan Ngọc Như `2380601592` — PM, Mã A/B, QA; TV2 Lê Bảo `2380600137` — Chủ trì Mã C/D, Storefront/Admin/BFF/Microservices; TV3 Huỳnh Anh Tuấn `2380602439` — Studio Phối Đồ, Size Recommender, Local AI CatVTON/Ollama)
> **Nhánh mã nguồn kiểm định**: `Le_Bao` (`d:\github\TryVibe`) · **Mốc cập nhật (Snapshot)**: `2026-12-22`
> **Ghi chú định danh kỹ thuật**: Tên thương hiệu hiển thị trên toàn hệ thống được chuẩn hóa thống nhất là **`TryVibe Fashion Store`** và trợ lý hội thoại là **`TryVibe Fashion Store AI`** / **`TryVibe AI`**; các định danh phạm vi gói mã nguồn nội bộ (`@atelier/*`), tên bucket S3 (`atelier-*`) và tiền tố cookie/biến kỹ thuật (`atelier_*`) được giữ nguyên theo hợp đồng mã nguồn monorepo.
> **Nguyên tắc biên soạn**: **100% trung thực, đối chiếu trực tiếp mã nguồn & kết quả kiểm định tự động trên nhánh `Le_Bao`** — ghi nhận đầy đủ các phân hệ phần mềm đã hoàn thiện, giải trình minh bạch ma trận sàng lọc nhánh phụ (`KEEP K1–K5` vs. `DROP D1–D9`) cùng **bản sàng lọc hợp nhất nhánh `/btw` cho cấu hình `24 GB System RAM / 4 GB VRAM` (`KEEP K1–K6` vs. `DROP BỎ-01..BỎ-06`)**, và tách bạch rõ ràng phần mềm trong phạm vi đồ án với danh mục vận hành hạ tầng triển khai thực tế (Deployment Ops).

---

## TÓM TẮT ĐIỀU HÀNH (EXECUTIVE SUMMARY)

### 1. Bối Cảnh Kinh Doanh, Chỉ Tiêu Tài Chính & Tiến Độ Học Phần (BT04)

- **Mô hình kinh doanh**: **TryVibe Fashion Store** là nền tảng bán lẻ thời trang cao cấp theo phong cách **Quiet Luxury**, vận hành trên kiến trúc **2 Cổng thuần nhất** (`Storefront :3000` dành cho khách hàng & `Admin Portal :3001` dành cho vận hành nội bộ; **đã loại bỏ hoàn toàn Partner Portal `:3002`** và hợp nhất Thu mua B2B về `ProcurementTab` cùng khóa cứng đăng nhập `Role.SUPPLIER`), đi kèm hệ sinh thái **Đa nền tảng Lộ trình A** (`@atelier/api-sdk`, Storefront/Admin PWA Zero-Trust, `@atelier/mobile-capacitor` Android R8 `.aab`/`.apk`).
- **Hiệu quả kinh tế & EVM (BT04)**:
  - Tổng ngân sách cơ sở **`BAC = 72,50 trđ`** (+ `2,50 trđ` dự phòng rủi ro = **`75,00 trđ`**).
  - Chi phí API Cloud AI = **`0,00 trđ (0₫)`** — toàn bộ trợ lý **TryVibe Fashion Store AI** (Ollama `qwen3:4b-instruct-2507-q4_K_M` với `keep_alive = '30m'`, `num_ctx = 4096` + CPU Embedding `nomic-embed-text` `num_gpu = 0` + RAM LRU Cache trên **24 GB System RAM** + **Cooperative GPU Pacing Gate**), CatVTON GPU cục bộ bảo vệ **RTX 3050 Ti 4 GB VRAM**, kiểm định ảnh & che PII đa góc trên CPU (`RapidOCR` + `OpenCV` + `YuNet` + `sharp`, chỉ lưu duy nhất 1 bản ảnh đã che PII trên `atelier-private-tryon`), và SegFormer chạy **100% self-hosted fail-closed**, đã xóa sạch `100%` nhánh dead-code gọi Cloud (`callGeminiChat`).
  - Chỉ tiêu tài chính dự kiến: **`NPV = +75,98 trđ`** · **`ROI = 146,67%`** · Thời gian hoàn vốn **`1,46 năm`**.
  - Tiến độ bàn giao Mã A (`8,10 trđ`, N1–N3) + Mã B (`8,10 trđ`, N4–N6, Mốc M1) + Mã C (`11,20 trđ`, N7–N10, Mốc M2) + **Mã D (`11,20 trđ`, N11–N16, đủ 4 đợt D1–D4)**: đã hoàn tất đồng bộ **8/8 DDD Microservices (`:4001..:4008`)** có đầy đủ mã nguồn TypeScript, Unit Tests & multi-stage `Dockerfile` (`SPI = 1,00 · CPI = 1,00`).

### 2. Bảng Điểm Sẵn Sàng Trọng Tâm v9.0 (`Focused In-Scope Scorecard` — Sau Sàng Lọc `KEEP K1–K5` / `DROP D1–D9`)

Sau khi rà soát chéo toàn bộ 4 nguồn nhánh (`Le_Bao` local, `origin/Le_Bao`, `origin/Ngoc_Nhu`, `backup-full-code` & tài liệu `SafeDesk Ops`) và **cắt bỏ dứt khoát 9 nhóm hạng mục viễn vông / lệch miền / xung đột phần cứng 4 GB VRAM (`D1–D9`)**, toàn bộ **28 phân hệ phần mềm trong phạm vi TryVibe Fashion Store v9.0** đều đạt chuẩn mã nguồn & kiểm định tự động:

| Miền Kiến Trúc Trong Phạm Vi v9.0 | Số Phân Hệ | ✅ ĐẠT YÊU CẦU (Mã Nguồn & Cổng Kiểm Định) | Ghi Chú Tách Bạch Hạ Tầng Ngoài (Deployment Ops) |
| :--- | :---: | :---: | :--- |
| **Miền 1 — Storefront (`:3000`), Studio Phối Đồ 3 Cột & Đa Nền Tảng PWA / Android** | **10** | **`10 / 10` (100,0%)** | Keystore Google Play, SPKI Pin tên miền thật & đo Lighthouse trên host Production được tách sang Checklist Ops (Phần VI). |
| **Miền 2 — Admin Portal (`:3001`, 23 Tab) & 8/8 Full-TS Microservices Thương Mại / Kho / Thuế** | **10** | **`10 / 10` (100,0%)** | Đã nâng `#24 (P0.1)` lên **`✅ ĐẠT YÊU CẦU`** (đủ 8/8 dịch vụ TS + test + `Dockerfile` + khóa đối xứng `P0.5`). |
| **Miền 3 — Cụm `TryVibe Fashion Store AI` 0₫ · Cô Lập PGlite · Bảo Mật Zero-Trust · 10 CSDL · DevOps** | **8** | **`8 / 8` (100,0%)** | Host Linux có Docker Engine & Vault/Docker Secrets Production được tách sang Checklist Ops (Phần VI). |
| **TỔNG PHẦN MỀM TRONG PHẠM VI v9.0** | **28** | **`28 / 28` (100,0%)** | **9 nhóm ngoài phạm vi (`D1–D9`) đã gỡ khỏi backlog phần mềm và giải trình rõ tại Phần IV.** |

### 3. Bảng Tóm Tắt Các Đợt Hoàn Thiện Trọng Yếu Đến Snapshot `2026-12-20`

| Đợt Nâng Cấp Trọng Tâm | Trạng Thái | Kết Quả Bàn Giao Đã Kiểm Chứng Trên Nhánh `Le_Bao` |
| :--- | :---: | :--- |
| **Đồng bộ 8/8 Full-TS Microservices (`K3` / `#24` `P0.1`) & Khóa Đối Xứng `P0.5`** | **✅ Hoàn tất 100%** | Đồng bộ chọn lọc toàn bộ mã nguồn TypeScript, Unit Tests & `Dockerfile` của 5 dịch vụ thương mại (`inventory :4004`, `cart-outfit :4005`, `order-rma :4006`, `payment-promo :4007`, `notify-review :4008`) từ `origin/Le_Bao` (`79b41ec`, `661fbb2`); hợp nhất nguyên vẹn `model-styling-cart` trong `cart-outfit`, khóa cứng đối xứng `403 PAYMENT_SIMULATION_DISABLED` trong `payment-promo`, bảo toàn `src/db/schema.sql` và đăng ký đủ trong `vitest.workspace.ts`. |
| **Sảnh Studio Phối Đồ Trên Người Mẫu 3 Cột & Quét Thay Đồ 3 Pha (`#2`)** | **✅ Hoàn tất 100%** | Không gian Full-Bleed 3 cột (`LeftWardrobeExplorer` + `CenterModelPodiumStage` + `RightYourLookPanel`), 5 khe trang phục (`TOP`/`BOTTOM`/`ONE_PIECE`/`OUTERWEAR`/`ACCESSORY`), tự động chuyển đổi mẫu Nữ ↔ Nam (`ATELIER_FEMALE_01` / `ATELIER_MALE_01`), Động cơ Kết xuất Lai 3 Tầng (`P1 > P2 > P3` bảo vệ RTX 3050 Ti 4 GB VRAM), hiệu ứng **Quét Laser 3 Pha & 60fps CSS Mask Wipe** (`ModelScanStageCanvas`), Trạm quản trị `ModelStylingStudioTab` (Pre-bake Matrix), `PendingIntent` xuyên Auth/OAuth và cầu nối VTON đa món (`verify:model-styling` `5/5` PASS). |
| **`TryVibe Fashion Store AI`: Contextual NLP → 4 Thẻ Quy Tắc RAG `RULE_*` → 3 Chốt Hậu Kiểm AI Harness (`K1` & `/btw K5`)** | **✅ Hoàn tất 100%** | `contextual-nlu-rewriter.ts` chuẩn hóa từ viết tắt/khẩu ngữ tiếng Việt & giải tham chiếu ngữ cảnh 6 lượt → tự động nạp (`auto-seed`) kho `rag_documents` chuẩn `768d` + **4 Thẻ Quy Tắc Nguyên Tử `RULE_*` (`domain: 'policy'`)** + RAM LRU Cache 24 GB RAM → stream tiếng Việt tự nhiên từ `<VERIFIED_RAG_AND_STORE_EVIDENCE>` trên Ollama (`keep_alive = '30m'`, `num_ctx = 4096` + Cooperative GPU Pacing Gate) → hậu kiểm bằng **3 chốt chặn TypeScript tất định** (`Grounding Guard`, `Fact-Consistency Guard`, `enforceHandoverHarnessPolicy`), `0` bịa số đo `162cm/52kg`, `0` đòi mã `ORD-...` vô cớ, `0` `callGeminiChat`. |
| **Cô Lập PGlite + Tự Chữa Lành Snapshot `rag-documents-snapshot.json` & Tối Ưu Polling 2 Màn Hình (`K2` & `/btw K1–K2`)** | **✅ Hoàn tất 100%** | Cô lập 100% PGlite của Vitest sang `.project-data/tmp/vitest-pgdata/pid-<pid>` + khóa Single-Owner trên `.local-pgdata/rag_vector_db_copilot`; tự chữa lành 2 bước `verifyAndHealChatbotTables()` kèm backup/restore `.project-data/backups/rag-documents-snapshot.json` (retry `200/600/1500ms` chống `EBUSY` + đóng `db.close()` êm trước `taskkill /F`) & chặn rò rỉ chuỗi lỗi SQL thô ra UI; `CatalogRagService` (`:4002`) chuyển sang Lazy On-Demand (~490 MB RAM); Admin `:3001` dừng 100% polling khi `visibilityState === 'hidden'` và nâng chu kỳ nền lên `60s` + `AbortController` để hỗ trợ trực ca 2 màn hình; `StorefrontChatDrawer.tsx` tắt HTTP poll định kỳ khi Socket.io `LIVE` (chỉ giữ watchdog `25s`). |
| **SafeCSKH v2: Zero-PII Single Image, 4 Chỉ Số Đối Soát BFF Tất Định & Hồ Sơ ERP Cột Phải Admin (`#4`, `#18`, `/btw K4, K6`)** | **✅ Hoàn tất 100%** | Che PII thị giác đa góc (`0°/90°/180°/270°`) 100% CPU (`media-pipeline` QR/EXIF `~170ms` + `ai-tryon` RapidOCR `~2.59s` + `GaussianBlur sigma >= 28` cho CCCD, **100% Zero-PII Storage** chỉ lưu 1 bản ảnh đã che PII trên `atelier-private-tryon`, loại bỏ lưu ảnh gốc lộ PII `BỎ-01`); BFF tính sẵn tất định `remainingReturnDays`, `amountMatched`, `amountDiffVnd`, `hasFlashSaleOrRestrictedItem` + Layer-5 `redactRestrictedFields()`; `CustomerOrderLegitimacyService` DB-First; Cột phải Admin `:3001` hiển thị Thẻ Quy Tắc RAG đã áp dụng (`RULE_*`), số ngày đổi trả còn lại và biên bản đối soát ERP số hóa. |
| **Tối Ưu Hiệu Năng Chuyển Trang, Payload `-93,7%` & 4 Chốt QA Giao Diện (`K4`)** | **✅ Hoàn tất 100%** | `bootstrap?compact=1` giảm payload từ `1.053,6 KB → 66,0 KB` (`2ms HIT`), 4 vòng rAF Idle-Sleep, `next/dynamic` cho toàn bộ 23 tab Admin (`278 kB` First Load JS, Turbopack dev), cùng 4 chốt QA thực chiến chắt lọc từ `origin/Ngoc_Nhu` (`F5` giữ nguyên RBAC/Sidebar, không đè `PaginationBar` ở zoom `150%` & mobile `375px`, tách rõ `"Đang tải..."` vs `"0 sản phẩm"`, cảnh báo rõ thao tác rỗng). |

---

## PHẦN I — KIẾN TRÚC TỔNG THỂ HỆ THỐNG TRYVIBE FASHION STORE v9.0

### 1.1. Nguyên Tắc Kiến Trúc Cốt Lõi (2 Cổng · 8/8 Full-TS Microservices · Zero Direct DB · Local AI 0₫)

1. **2 Cổng Giao Diện Tách Biệt Vật Lý (Next.js 15 + React 19)**:
   - **Storefront (`apps/storefront`, `:3000`)**: Cửa hàng trực tuyến **TryVibe Fashion Store** theo bảng màu Quiet Luxury (`#FBF7EF`, `#F4EBDA`, `#EBD9B4`, `#B08A4A`, `#EBCF8F`, `#1C1410`, `#2B2019`), 3 font thương hiệu (`Cormorant Garamond`, `Be Vietnam Pro`, `Dancing Script`), ISR công khai, thanh chuyển trang tức thì `< 16ms` (`NavigationProgressBar.tsx`), và PWA Zero-Trust (`public/sw.js`).
   - **Admin Portal (`apps/admin-portal`, `:3001`)**: Trung tâm điều hành nội bộ 5 nhóm RBAC / **23 tab chuyên biệt** (đã bổ sung `ModelStylingStudioTab` + `ReportsReconciliationTab` nhúng trong `AnalyticsBiTab`), tải động `next/dynamic` (`278 kB` First Load JS), 100% bảng/danh sách tuân thủ `usePagination` + `PaginationBar`, tối ưu polling hỗ trợ trực ca 2 màn hình (dừng `100%` khi `visibilityState === 'hidden'`, chu kỳ nền `60s` + `AbortController` khi mở trên màn hình phụ), và PWA Strict Static-Only.
   - **Loại bỏ vĩnh viễn Partner Portal (`:3002`)**: Toàn bộ nghiệp vụ Thu mua B2B 2 chế độ pháp lý Việt Nam (`VAT_ENTERPRISE` & `HOUSEHOLD_WORKSHOP`) và xuất phiếu PDF đặt hàng gửi Zalo được gộp gọn vào `ProcurementTab` trên `:3001`; `Role.SUPPLIER` bị khóa cứng đăng nhập/refresh qua `isLoginAllowedForRoles()` tại `packages/contracts/src/rbac.ts`.
2. **Đa Nền Tảng Lộ Trình A (Web + PWA + Android Native Wrapper)**:
   - **`@atelier/api-sdk` (`packages/api-sdk`)**: SDK dùng chung hỗ trợ Dual-Mode Auth (`web` Cookie+CSRF vs `mobile-capacitor` Bearer Refresh Rotation), single-flight 401 refresh, tự gắn `X-Correlation-ID`, W3C `traceparent`, `X-Client-Platform`, `Idempotency-Key`.
   - **`@atelier/mobile-capacitor` (`apps/mobile-capacitor`)**: Wrapper Capacitor 7 (`vn.tryvibe.atelier`) khóa chặt HTTPS ở production, `network_security_config.xml` (2 SPKI SHA-256 pins), App Links `autoVerify="true"` (`assetlinks.json`), R8 `minifyEnabled true` + `shrinkResources true` xuất gói `tryvibe-atelier-release.aab` (`3,03 MB`). Thiết bị iOS sử dụng trực tiếp **Storefront PWA Zero-Trust** mà không cần duy trì nhánh Xcode/macOS riêng.
3. **Zero-Trust Edge BFF (`apps/bff`, `:4000`)**:
   - **0 kết nối PostgreSQL trực tiếp** (được kiểm chứng tự động qua `pnpm verify:arch`).
   - Tập trung RS256 Dual-`kid` JWKS Verification, Redis Instant Revocation (fail-closed `503` trên Admin & tuyến Customer nhạy cảm), RBAC 42 quyền, 2FA/Step-Up Auth, Layer-5 Cost Redaction (`0` rò rỉ giá vốn/WAC/COGS), 13-Tier Rate Limiting, `CustomerOrderLegitimacyService` (kiểm định hồ sơ đơn DB-First trước OCR), và Socket.io `/realtime` (hỗ trợ `chat:stream`, `chat:typing`, `model-styling:combo-updated`).
4. **8/8 Full-TypeScript DDD Microservices (`:4001..:4008`) & Cụm Local AI 0₫ Bảo Vệ 4 GB VRAM (`:4009`, `:4019`, `:4010`, `:11434`)**:
   - **Đủ 8/8 dịch vụ NestJS** (`auth-customer`, `catalog-lookbook`, `media-pipeline`, `inventory`, `cart-outfit`, `order-rma`, `payment-promo`, `notify-review`) có đầy đủ mã nguồn TypeScript `src/**/*.ts`, bộ kiểm thử Vitest (`vitest.workspace.ts`) và multi-stage `Dockerfile` chuẩn Production.
   - **Cụm Local AI 0₫ tối ưu cho cấu hình `24 GB System RAM` & `RTX 3050 Ti 4 GB VRAM`**:
     * `services/ai-tryon` (`:4009`): Điều phối VTON + hàng đợi ưu tiên 3 mức `VtonPriorityScheduler` (`P1 > P2 > P3`, `concurrency = 1`), Auto-Purge 15 phút, Seasonal AI Restyle 6 mùa, và kiểm định ảnh/che PII đa góc `0°/90°/180°/270°` chạy **100% CPU + 24 GB RAM (`0 MB VRAM`, `~2.59s`)**.
     * `services/ai-tryon-worker` (`:4019`): CatVTON GPU cục bộ (`fast` 12 bước / `hd` 20 bước), tự xả VRAM sau `90s` nhàn rỗi và tự động **GPU VRAM Handoff** giải phóng Ollama khi `vramFreeMb < 2600`.
     * `apps/mcp-copilot` (`:4010`): Trợ lý **TryVibe Fashion Store AI** 8 lớp bảo vệ, Pipeline 4 Pha (Contextual NLP → Auto-Seeded Hybrid RAG `768d` + **4 Thẻ Quy Tắc `RULE_*`** + RAM LRU Cache → 3 Chốt Hậu Kiểm TypeScript trong `packages/ai-harness`), SafeCSKH v2 & NHAP_AI v2 với `transactionalDbConnections === 0`, kèm **Cooperative GPU Pacing Gate** (`1.5s -> 3s` backoff khi CatVTON đang chạy mà không xả trọng số Ollama).
     * Host **Ollama (`:11434`)**: `qwen3:4b-instruct-2507-q4_K_M` (`keep_alive = '30m'`, `num_ctx = 4096`, `think: false`, streaming ~34 tok/s) + `nomic-embed-text` ép chạy **100% CPU (`num_gpu = 0`)** kèm RAM LRU cache (0 tranh chấp VRAM).

### 1.2. Sơ Đồ Kiến Trúc Tổng Thể Hệ Thống (Sơ Đồ Mermaid #1)

```mermaid
flowchart TB
    subgraph Clients["Khách Hàng & Vận Hành (2 Cổng Chuẩn v9.0 + Đa Nền Tảng)"]
        SF["TryVibe Fashion Store (:3000 · Next.js 15 · Studio 3 Cột · PWA Zero-Trust)"]
        AD["Admin Portal (:3001 · 5 Nhóm / 23 Tab Dynamic · 0 Idle Polling)"]
        MOB["Mobile App (Capacitor 7 Android R8 .aab · iOS qua Storefront PWA)"]
    end

    subgraph Edge["Biên Bảo Mật & Định Tuyến Thời Gian Thực"]
        NGX["Nginx TLS Gateway (:443 · 2-Portal SAN localhost + admin.localhost)"]
        BFF["BFF Gateway (:4000 · 0 PG · RS256 Dual-kid · DB-First Legitimacy · Layer-5 · Socket.io)"]
    end

    subgraph Commerce["8/8 Full-TypeScript DDD Microservices (:4001..:4008 + Dockerfiles)"]
        AUTH["auth-customer (:4001 · auth_db · IAM & SHA-256 Audit Chain)"]
        CAT["catalog-lookbook (:4002 · catalog_db · Lazy RAG · Model Styling)"]
        MED["media-pipeline (:4003 · media_db · 170ms QR/EXIF CPU Sanitize · Accessory Composite)"]
        INV["inventory (:4004 · inventory_db · Full TS · Multi-Warehouse & B2B Inbound)"]
        CART["cart-outfit (:4005 · cart_db · Full TS · Model Styling Saved Outfits & Bundle)"]
        ORD["order-rma (:4006 · order_db · Full TS · OMS & Multi-Line RMA)"]
        PAY["payment-promo (:4007 · payment_db · Full TS · Symmetric P0.5 Lock & TT78)"]
        NOT["notify-review (:4008 · notify_db · Full TS · Email/ZNS & 6-Flow Remarketing)"]
    end

    subgraph LocalAI["Cụm TryVibe Fashion Store AI 0đ (Bảo Vệ RTX 3050 Ti 4 GB VRAM)"]
        TRY["ai-tryon (:4009 · tryon_db · P1/P2/P3 Queue · 4-Angle CPU PII Redaction 2.59s)"]
        GPU["ai-tryon-worker (:4019 · CatVTON 12/20-Step · 90s Idle Unload & VRAM Handoff)"]
        MCP["mcp-copilot (:4010 · rag_vector_db · NLP Rewriter -> Auto-Seed RAG -> Fact-Check Guard)"]
        OLL["Ollama Host (:11434 · qwen3:4b-instruct keep_alive 30m + CPU nomic-embed-text)"]
    end

    subgraph Infra["Hạ Tầng Dữ Liệu Cô Lập & Observability Stack"]
        DB["10 Isolated PostgreSQL 16 DBs (153 SQL Tables · Single-Owner PGlite Guard)"]
        BUS["Redis :6379 · Meilisearch :7700 · MinIO 5 Buckets :9000 · RabbitMQ :5672 · Mailpit :1025/:8025"]
        OBS["OTel Collector :4317 · Prometheus :9090 · Tempo :3200 · Loki :3100 · Grafana :3005"]
    end

    SF --> NGX
    AD --> NGX
    MOB --> NGX
    NGX --> BFF
    BFF --> AUTH & CAT & MED & INV & CART & ORD & PAY & NOT & TRY & MCP
    MCP -. "JWT Pass-Through Only (0 Transactional DB)" .-> BFF
    MCP --> OLL
    TRY --> GPU
    Commerce --> DB & BUS
    LocalAI --> DB & BUS
    BFF --> BUS & OBS
    Commerce --> OBS
    LocalAI --> OBS
```

### 1.3. Bản Đồ Cổng Mạng, Hạ Tầng & Dịch Vụ (`3000..15672`)

| Nhóm | Thành Phần / Dịch Vụ | Cổng | Kho Mã Nguồn / Cấu Hình | Ghi Chú Vận Hành Thực Tế (v9.0 Snapshot `2026-12-20`) |
| :--- | :--- | :---: | :--- | :--- |
| **Frontend** | TryVibe Fashion Store (Storefront) | `:3000` | `apps/storefront` | Studio Phối Đồ 3 Cột, ISR (`○ /`), `bootstrap?compact=1` (`66 KB`), PWA Zero-Trust |
| | TryVibe Admin Portal (Vận hành) | `:3001` | `apps/admin-portal` | 5 nhóm / 23 tab `next/dynamic` (`278 kB` First Load JS), 0 polling nền khi unfocused |
| **Edge** | Nginx TLS 2-Portal | `:443` / `:80` | `infra/nginx/nginx.conf` | SAN sạch (`localhost`, `admin.localhost`), 0 tham chiếu `:3002` |
| | Zero-Trust Edge BFF + Socket.io | `:4000` | `apps/bff` | 0 kết nối DB, RS256 Dual-`kid`, DB-First Legitimacy, Layer-5, `chat:stream` |
| **8/8 DDD** | `auth-customer` | `:4001` | `services/auth-customer` | Full TS + Vitest + `Dockerfile`; Dual-`kid` JWKS, OAuth, SHA-256 Audit Chain |
| *(Full TS)* | `catalog-lookbook` | `:4002` | `services/catalog-lookbook` | Full TS + Vitest + `Dockerfile`; 5 khe phối đồ, `studio_models`, Lazy `CatalogRagService` |
| | `media-pipeline` | `:4003` | `services/media-pipeline` | Full TS + Vitest + `Dockerfile`; Sharp QR/EXIF sanitize `~170ms`, ghép phụ kiện Tầng 3 |
| | `inventory` | `:4004` | `services/inventory` | **Full TS + Vitest + `Dockerfile`** (`K3`); đa kho, WAC/FIFO, PO/GRN/RTV/AP |
| | `cart-outfit` | `:4005` | `services/cart-outfit` | **Full TS + Vitest + `Dockerfile`** (`K3` + `model-styling-cart`); `customer_saved_outfits` |
| | `order-rma` | `:4006` | `services/order-rma` | **Full TS + Vitest + `Dockerfile`** (`K3`); OMS/POS, vận đơn 1:N, RMA đa dòng & QC |
| | `payment-promo` | `:4007` | `services/payment-promo` | **Full TS + Vitest + `Dockerfile`** (`K3`); khóa đối xứng `P0.5` `403`, Flash Sale, HĐĐT TT78 |
| | `notify-review` | `:4008` | `services/notify-review` | **Full TS + Vitest + `Dockerfile`** (`K3`); Email/ZNS, 6 luồng Remarketing, Review NLP |
| **Local AI** | `ai-tryon` (FastAPI) | `:4009` | `services/ai-tryon` | `VtonPriorityScheduler` (`P1 > P2 > P3`), Auto-Purge 15p, CPU PII Redaction 4 góc `~2.59s` |
| *(0₫ Cloud)* | `mcp-copilot` (`TryVibe AI`) | `:4010` | `apps/mcp-copilot` | Contextual NLP → Auto-Seed RAG → Zero-Hallucination Gate, SafeCSKH v2 (`0` DB giao dịch) |
| | `ai-tryon-worker` (CatVTON) | `:4019` | `services/ai-tryon-worker` | CUDA 12.4 `Dockerfile`, `fast` (12 bước) / `hd` (20 bước), xả VRAM `90s` + VRAM Handoff |
| | Ollama Host LLM | `:11434` | Host daemon | `qwen3:4b-instruct-2507-q4_K_M` (`keep_alive: 30m`) + `nomic-embed-text` (`num_gpu: 0` CPU) |
| **Hạ Tầng** | PostgreSQL 16 + pgvector | `:5432` | `infra/sql/init-isolated-dbs.sql` + `.sh` | 10 CSDL cô lập (`153` bảng); Local PGlite có khóa Single-Owner & cô lập Vitest |
| | Redis 7 / Meilisearch / RabbitMQ / Mailpit | `:6379` / `:7700` / `:5672` / `:1025` | `docker-compose*.yml` / `local-infra-dev.mjs` | Cache, Rate Limit, Lua Flash Sale, SafeCSKH Lock/Scheduler, `MAILPIT_SMTP_PORT=1025` |
| | MinIO S3 (5 Buckets) | `:9000` / `:9001` | `docker-compose.prod.yml` / `local-infra-dev.mjs` | Công khai: `atelier-public`, `atelier-assets`; Khóa `none`: `atelier-garments`, `atelier-private-tryon` (ILM 1 ngày), `atelier-documents` |
| **Observability** | Grafana / Prometheus / OTel / Tempo / Loki | `:3005` / `:9090` / `:4317` / `:3200` / `:3100` | `infra/observability/` (11 tệp) | Profile `observability` sẵn sàng với 4 Grafana dashboards & 14 scrape targets |

*(Ghi chú: `services/ai-tryon-video-worker :4029` vẫn giữ nguyên mã nguồn & `23/23` bài test Python cho kịch bản kết nối GPU rời Kaggle T4 / Modal qua `REMOTE_STREAM_VTON_URL`, nhưng **không bật mặc định** trong `/run` theo quyết định sàng lọc `D5` để bảo vệ tuyệt đối 4 GB VRAM cục bộ).*

### 1.4. Kiểm Kê 10 Cơ Sở Dữ Liệu PostgreSQL 16 Cô Lập & Cơ Chế Single-Owner PGlite Guard (`K2`)

Toàn bộ 10 CSDL tuân thủ quyền tối thiểu `svc_*` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`), `REVOKE ALL FROM PUBLIC`, `0` khóa ngoại liên-CSDL, `0` Prisma ORM. Đặc biệt ở chế độ Local Dev (`PGlite`), `packages/db-client/src/pg-client.ts` và `apps/mcp-copilot/src/rag-service.ts` đã trang bị **3 chốt chống hỏng dữ liệu WASM (`base/1/16811`)**:
1. **Cô lập tuyệt đối môi trường Test**: Khi chạy `VITEST` / `NODE_ENV=test`, đường dẫn dữ liệu PGlite tự động chuyển hướng sang `.project-data/tmp/vitest-pgdata/pid-<pid>` — **tuyệt đối không bao giờ chạm vào `.local-pgdata`** của cụm dịch vụ đang chạy sống.
2. **Single-Owner Guard trong tiến trình**: Ngăn mở trùng 2 instance PGlite lên cùng một thư mục dữ liệu.
3. **Tự kiểm tra & Phục hồi 2 bước `verifyAndHealChatbotTables()` kèm Snapshot JSON (`rag-documents-snapshot.json`)**: Hợp nhất 1 `storeInitPromise` duy nhất trong `CopilotRagService` và tự động sao lưu `.project-data/backups/rag-documents-snapshot.json` mỗi khi seed hoặc Admin cập nhật kho RAG. Khi `:4010` khởi động hoặc gặp lỗi thiếu tệp `base/1/...`, hệ thống chạy single-flight `activeHealingPromise` (retry `200/600/1500ms` chống `EBUSY` trên Windows) thử `REINDEX` cứu nguyên vẹn phiên chat trước → nếu mất tệp bảng gốc mới di chuyển thư mục lỗi sang `.project-data/pgdata-auto-recovery/`, dựng lại schema sạch và khôi phục tức thì `rag-documents-snapshot.json` (bảo toàn 100% quy tắc RAG do Admin chỉnh sửa cũng như `order_db`, `catalog_db`, `auth_db`, `.local-minio`), kết hợp đóng `db.close()` êm trước `taskkill /F` trong `scripts/run.mjs`.

| STT | Cơ Sở Dữ Liệu | Role `svc_*` | Dịch Vụ Sở Hữu | Số Bảng SQL Thực Tế | Views / Triggers / Chỉ Mục Đặc Trưng | Ghi Chú Kiểm Chứng (`pnpm verify:db`) |
| :---: | :--- | :--- | :--- | :---: | :--- | :--- |
| 1 | `auth_db` | `svc_auth` | `auth-customer` (`:4001`) | **`17`** | Triggers `trg_loyalty_point_ledger_append_only` + `trg_audit_logs_append_only` | Chuỗi băm SHA-256 `audit_logs` bất biến |
| 2 | `catalog_db` | `svc_catalog` | `catalog-lookbook` (`:4002`) | **`23`** | `pgvector`; gồm cả `studio_models`, `lookbook_presets`, `model_outfit_combos` | SPU/SKU, 5 khe phối đồ, bản quyền, Size 4 vùng |
| 3 | `media_db` | `svc_media` | `media-pipeline` (`:4003`) | **`2`** | Khóa tham chiếu `409 MEDIA_ASSET_IN_USE` cho Hero & Studio Models | 10 loại `asset_type`, điểm neo Sào 3D & Soi vải |
| 4 | `inventory_db` | `svc_inventory` | `inventory` (`:4004`) | **`36`** | **2 Materialized Views**, `CHECK >= 0` | Đa kho, Moving WAC/FIFO, 2-step Transfer, PO/GRN/RTV/AP |
| 5 | `cart_db` | `svc_cart` | `cart-outfit` (`:4005`) | **`4`** | Gồm `customer_saved_outfits` & `uq_cart_items_cart_sku_bundle` | Giỏ hàng thành viên/vãng lai, tủ đồ phối trên mẫu |
| 6 | `order_db` | `svc_order` | `order-rma` (`:4006`) | **`14`** | **1 Materialized View** | Đơn OMS/POS, tách vận đơn 1:N, COD, RMA đa dòng & QC |
| 7 | `payment_db` | `svc_payment` | `payment-promo` (`:4007`) | **`27`** | **4 Triggers bất biến** `TAX_DOCUMENT_IMMUTABLE` | Thanh toán 4 cổng, Flash Sale, Promo, Affiliate, HĐĐT TT78 |
| 8 | `notify_db` | `svc_notify` | `notify-review` (`:4008`) | **`12`** | — | Nhật ký Email/ZNS, 6 luồng Remarketing, RFM, Review NLP |
| 9 | `tryon_db` | `svc_tryon` | `ai-tryon` (`:4009`) | **`8`** *(+ `alembic_version`)* | Alembic `0001 → 0005` (`model_combo_render_jobs`, `admin_prebake_batches`) | Hủy ảnh 15 phút, hàng đợi GPU `P1/P2/P3`, tín hiệu nhu cầu Zero-PII |
| 10 | `rag_vector_db` | `svc_rag` | `mcp-copilot` (`:4010`) | **`10`** | `pgvector` HNSW `768d` + FTS GIN + Auto-Seed & Self-Heal | Kho RAG `TryVibe AI`, DEK `aes256gcm:v2`, Forensics & Legitimacy |
| **Tổng** | **10 CSDL** | **10 Roles** | **10 Dịch Vụ** | **`153` bảng nghiệp vụ** *(`145` bảng 9 schema PGlite x2 + `8` bảng `tryon_db`)* | **3 Materialized Views · 6 Triggers bất biến** | **3-Phase Transactional Outbox** + **`DbPoolCircuitBreaker`** (`5/5` cổng `verify:db` PASS) |

---

## PHẦN II — PHÂN TÍCH NGHIỆP VỤ & MÔ HÌNH PHÂN QUYỀN ZERO-TRUST (RBAC / LAYER-5)

### 2.1. Tám Miền Nghiệp Vụ Cốt Lõi Của TryVibe Fashion Store

1. **Trải nghiệm Mua sắm Biên tập Quiet Luxury & Giá Treo 3D WebGL**: Trang chủ 6 chặng cảm xúc (`IntroCurtain` → `DynamicHeroStage` → `ClothingRack3D` → `OccasionShowcase` → `UnifiedModelStylingWorkspace` → `SeasonLookbookTrack` 6 mùa AI Restyle), trì hoãn nạp WebGL theo khung nhìn (`ViewportDeferredMount`), tự hạ cấp 2D `FlatRackFallback` trên thiết bị yếu và phản hồi chuyển trang `< 16ms`.
2. **Sảnh Studio Phối Đồ Trên Người Mẫu 3 Cột & Quét Thay Đồ 3 Pha**: Phối đồ trực tiếp trên người mẫu thật Nam/Nữ với 5 khe trang phục, tự động nhận diện giới tính trang phục, hiệu ứng quét tia laser định hướng 3 pha & 60fps CSS Mask Wipe, Kết xuất Lai 3 Tầng bảo vệ 4 GB VRAM, tư vấn Size 4 vùng (**Vai · Ngực · Eo · Hông**), và định giá Combo tự động (**2 món = −5%**, **≥ 3 món = −10%**) đồng bộ Flash Sale LIVE.
3. **Thử Đồ Ảo Cá Nhân Local AI 0₫ & Quyền Riêng Tư 15 Phút**: 5 lớp khiên bảo mật, cầu nối thử đa món từ Sảnh Phối Đồ (`outfit-tryon-bridge.ts`, tự động tách phụ kiện khỏi CatVTON), MediaPipe 33 mốc xương cục bộ, chế độ `Nhanh (12 bước)` / `Chuẩn HD (20 bước)`, và tự xóa vĩnh viễn ảnh cá nhân sau `900s` (`15 phút`).
4. **Trợ Lý `TryVibe Fashion Store AI` (NLP → Grounded RAG → Zero-Hallucination) & SafeCSKH v2**: Hiểu văn nói/từ viết tắt tiếng Việt & ngữ cảnh nối tiếp đa lượt, trả lời bám sát kho tài liệu RAG chính thức được tự động nạp sẵn (`0%` tự bịa chính sách/số đo), kiểm tra hồ sơ đơn thật DB-First trước khi chạy OCR, che mờ PII đa góc `0°/90°/180°/270°` trên CPU, phân loại động 4 nhóm bằng chứng, đối chiếu hạn đổi trả 7/14 ngày, và Smart Handover cho phép `[Quay lại hỏi TryVibe AI]`.
5. **OMS / RMA Đa Dòng / Đa Kho & Thu Mua Nội Bộ B2B (`K5`)**: Xử lý đơn đa kênh, tách vận đơn 1:N với 4 hãng giao vận 3PL (`GHN`, `GHTK`, `ViettelPost`, `AhaMove`), đổi trả RMA chọn `targetSkuId` thật kèm kiểm định QC 3 tiêu chí (`RMA_RESTOCK` vs `damaged_qty`), đa kho chuyển 2 bước + Moving WAC/FIFO, và Thu mua B2B nội bộ 2 chế độ pháp lý VN (`VAT_ENTERPRISE` & `HOUSEHOLD_WORKSHOP` xưởng nhỏ dùng Bảng kê + xuất PDF gửi Zalo).
6. **Tài Chính, Thanh Toán Khóa Đối Xứng `P0.5` & Chứng Từ Thuế TT78**: Hỗ trợ COD, SePay/PayOS Auto-VietQR, VNPay (HMAC-SHA512), MoMo (HMAC-SHA256) với khóa cứng `403 PAYMENT_SIMULATION_DISABLED` đối xứng ở **cả BFF lẫn microservice `payment-promo`** trên production; phát hành Biên lai QR HMAC-SHA256 (`/bien-lai/[token]`) và khung HĐĐT NĐ 123/TT 78 bất biến (tự phát hành `ADJUSTMENT_DECREASE` khi hoàn tiền RMA).
7. **Tăng Trưởng Marketing, Flash Sale, Loyalty, KOL Affiliate & Tín Hiệu Nhu Cầu AI**: Flash Sale chống oversell 2 tầng (Redis Lua + PostgreSQL `FOR UPDATE`), ví điểm Loyalty 4 hạng sổ cái append-only, KOL Affiliate giữ hoa hồng 14 ngày tự Clawback khi RMA, 6 luồng Remarketing (`Quiet Hours 22:00–08:00`, trần `2 tin/tuần`), và cộng hưởng tín hiệu phối đồ/thử đồ Zero-PII vào gợi ý nhập hàng `NHAP_AI v2`.
8. **Đa Nền Tảng Lộ Trình A (Web · PWA Zero-Trust · Android `.aab`)**: Dùng chung `@atelier/api-sdk` Dual-Auth, Service Worker cô lập tuyệt đối PII/API, và gói cài đặt Android R8 `.aab` (`3,03 MB`) / `.apk` ký số.

### 2.2. Ma Trận Phân Quyền RBAC (6 Vai Trò / 42 Quyền), 2FA & Layer-5 Redaction

| Vai Trò (`Role`) | Số Quyền | Cổng Truy Cập | Bắt Buộc 2FA (`TwoFactorGate`) | Quyền Xem Giá Vốn / COGS / WAC (Layer-5) | Phạm Vi Nghiệp Vụ Chính |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **`SUPER_ADMIN`** | **37** | Admin `:3001` | **Bắt buộc** + Step-Up 2FA | **Đầy đủ** (`finance.cost_price.read`) | Toàn quyền điều hành, duyệt HITL Margin Guard, đền bù CSKH `> 100k₫` / hoàn tiền `> 2M₫`, Crypto-Shredding PII, Unmask PII, Verify Audit Chain, IAM & Force Delete Media |
| **`WAREHOUSE_MANAGER`** | **16** | Admin `:3001` | **Bắt buộc** | **Đầy đủ kho/nhập** (`procurement.cost_price.read`) | Đa kho, chuyển kho 2 bước, kiểm kê, WAC/FIFO, toàn bộ Thu mua B2B (`PO → GRN → RTV → AP`), AI Ops/DLQ & tín hiệu nhập hàng `NHAP_AI` |
| **`CATALOG_AI_OPERATOR`** | **11** | Admin `:3001` | Khuyến nghị | **Bị che hoàn toàn** *(Layer-5)* | SPU/SKU, Danh mục/Size, Media 3D, Hero, Editorial/Lookbook, **Trạm `ModelStylingStudioTab` & Pre-bake Matrix**, Khuyến mãi/Flash Sale, Remarketing, KOL (che True Net ROAS), Tri thức RAG |
| **`ORDER_STAFF`** | **11** | Admin `:3001` | Khuyến nghị | **Bị che hoàn toàn** *(Layer-5)* | Đơn OMS/POS, vận đơn/AWB, đổi trả RMA, đối soát COD, bàn trực SafeCSKH (khóa chặt kênh `STOREFRONT`, chặn `403` trên `ADMIN_MCP`/`PARTNER` và chặn `bypassWipCap`) |
| **`CUSTOMER`** | **2** | Storefront `:3000` / Mobile | Không (hỗ trợ OTP 6 số) | **Không áp dụng** | Mua sắm, phối đồ 3 cột, lưu tủ đồ, thử đồ AI (cần Privacy Consent 15p), đơn hàng/RMA cá nhân, ví Loyalty, chat với **TryVibe Fashion Store AI** |
| **`SUPPLIER`** *(Di sản)* | **6** | **Bị chặn cứng đăng nhập** | — | — | Chỉ giữ cho lịch sử kiểm toán `audit_logs`; `isLoginAllowedForRoles()` từ chối 100% đăng nhập/refresh |

---

## PHẦN III — QUY TRÌNH VẬN HÀNH CHI TIẾT CÁC PHÂN HỆ TRỌNG TÂM (END-TO-END WORKFLOWS)

### 3.1. Sảnh Studio Phối Đồ Trên Người Mẫu 3 Cột, Động Cơ Lai 3 Tầng & Quét Thay Đồ 3 Pha (`#2`)

Phân hệ phối đồ của **TryVibe Fashion Store** trên Trang chủ `/#build`, trang chuyên biệt `/phoi-do` và PDP `#pdp-model-styling` đã được nâng cấp toàn diện lên kiến trúc **Full-Bleed 3 Cột trên Người Mẫu Thật** (xóa bỏ hoàn toàn khung manocanh dây SVG và 13 tệp ghép lớp PNG 2D cũ):

1. **Bố Cục 3 Cột Chuyên Biệt (`UnifiedModelStylingWorkspace.tsx`)**:
   - **Cột Trái — Khám Phá Tủ Đồ & Thương Hiệu (`LeftWardrobeExplorer.tsx`)**: Bộ lọc Giới tính (`Tất cả | Đồ Nữ | Đồ Nam | Unisex`), Thương hiệu, Dịp mặc & 5 khe trang phục; phân trang chuẩn `usePagination` + `PaginationBar` (`[12, 24, 48]`), nạp trước ảnh thông minh `usePredictiveImagePreloader.ts` và gắn huy hiệu thời gian thực (`⚡ Hiện tức thì` cho Tầng 1 Cache Hit, `✦ AI Phối mới` cho Tầng 2, `♂♀ Tự chuyển mẫu`).
   - **Cột Giữa — Bục Sân Khấu Người Mẫu 360° & Quét Thay Đồ 3 Pha (`CenterModelPodiumStage.tsx`, `ModelScanStageCanvas.tsx`, `StudioCameraAndLightingDock.tsx`)**:
     * Hiển thị người mẫu studio thật mặt trước/sau (`ATELIER_FEMALE_01` `166cm/50kg` & `ATELIER_MALE_01` `178cm/70kg`), tự động chuyển đổi Nữ ↔ Nam theo `genderAffinity` của món đồ (`AUTO` / `PINNED` kèm thông báo `[Hoàn tác]` trong `4,5s` và chốt chặn không lật nhầm trang phục công sở Nữ).
     * **Hiệu ứng Quét Thay Đồ 3 Pha**: Pha 1 khóa khung & quét tia laser vàng champagne định hướng theo vùng trang phục → Pha 2 giải mã sẵn `img.decode()` & lật lớp trang phục mới bằng **60fps CSS Mask Wipe** không chớp khung → Pha 3 đồng bộ bóng đổ, lớp phủ phụ kiện Tầng 3 (`foregroundHandMaskUrl` đè bàn tay thật lên quai túi) & Hotspot tương tác + kính lúp soi thớ vải quang học `2×` (`FabricMacroInspectorModal.tsx`).
   - **Cột Phải — Bộ Phối Của Bạn, Tư Vấn Phom & Thanh Toán (`RightYourLookPanel.tsx`)**: Quản lý 5 khe (`TOP`, `BOTTOM` tự khóa chéo với `ONE_PIECE` và tự bù đồ nền mặc định, cùng `OUTERWEAR` & `ACCESSORY`), tư vấn Size 4 vùng thực tế, tự động tính giá Combo (`−5%` / `−10%`) kết hợp giá **Flash Sale LIVE**, lưu vào `SavedOutfitsDrawer.tsx`, thêm trọn bộ vào giỏ (`POST /bff/v1/customers/me/cart/outfit-bundle` tách rõ món còn hàng vs món hết hàng kèm gợi ý thay thế), hoặc chuyển thẳng cả bộ sang `VirtualTryOnModal` (`outfit-tryon-bridge.ts`).
2. **Động Cơ Kết Xuất Lai 3 Tầng Bảo Vệ RTX 3050 Ti 4 GB VRAM & Trạm Admin `ModelStylingStudioTab`**:
   - **Tầng 1 (`TIER1_PREBAKED_CACHE`, `< 50ms`, `0 MB VRAM`)**: Tra bảng `model_outfit_combos` theo mã băm chuẩn hóa `combo_hash` (loại trừ `ACCESSORY`) trả kết quả tức thì cho mọi khách hàng.
   - **Tầng 2 (`VtonPriorityScheduler`, `concurrency = 1`)**: Điều phối tuần tự 3 mức ưu tiên `P1_PRIVATE_USER_TRYON` (thử đồ ảnh cá nhân) `> P2_MODEL_COMBO_ONDEMAND` (khách tự phối tổ hợp mới) `> P3_ADMIN_PREBAKE_BATCH` (Admin kết xuất lô nền), kết hợp Single-Flight Coalescing, Per-User Supersede và **Write-Through Shared Cache** lưu thẳng vào bucket `atelier-assets` + `catalog_db` để người tiếp theo hưởng tốc độ Tầng 1.
   - **Tầng 3 (100% CPU Accessory Composite)**: Ghép phụ kiện tách nền RGBA theo điểm neo cơ thể (`HAND_GRIP` / `SHOULDER` / `WAIST` / `FEET`), tỷ lệ vật lý `physicalWidthCm * pxPerCm` và mặt nạ bàn tay che phủ tự nhiên bằng `sharp` tại `media-pipeline:4003`.
   - **Khép kín `PendingIntent` (`tv_pending_intent_v1`)**: Khách vãng lai trải nghiệm tự do ở Cổng 90s; khi bấm Kết xuất Tầng 2 / Lưu bộ phối / Thêm combo / Thử đồ cá nhân, trạng thái 5 khe được bảo toàn xuyên suốt đăng nhập, đăng ký hoặc OAuth Google/GitHub và tự thực thi đúng 1 lần ngay sau khi xác thực.

```mermaid
flowchart LR
    W["Cột 1: LeftWardrobeExplorer (Lọc Giới tính/Hãng/5 Khe · PaginationBar · Predictive Preload)"] --> S["resolveOutfitSlotAndGenderSwitch (Tự khóa ONE_PIECE <-> TOP+BOTTOM · Tự đổi Mẫu Nữ/Nam + Undo 4.5s)"]
    S --> R{"Động Cơ Kết Xuất Lai 3 Tầng (:4002 / :4009 / :4003)"}
    R -- "Tầng 1: model_outfit_combos HIT" --> T1["Hiện tức thì < 50ms (0 MB VRAM)"]
    R -- "Tầng 2: Tổ hợp mới (JWT + PendingIntent)" --> T2["VtonPriorityScheduler (P1 > P2 > P3 · concurrency=1 · 90s VRAM Unload) -> Write-Through Cache"]
    R -- "Tầng 3: Đổi ACCESSORY" --> T3["100% CPU Pose-Anchored Overlay + Hand Occlusion (0 GPU)"]
    T1 & T2 & T3 --> C["Cột 2: CenterModelPodiumStage + ModelScanStageCanvas (Quét Laser 3 Pha & 60fps CSS Mask Wipe + Soi Vải 2x)"]
    C --> P["Cột 3: RightYourLookPanel (Size 4 Vùng · Combo -5%/-10% + Flash Sale LIVE · Thêm Giỏ Nguyên Tử / VTON Đa Món)"]
```

---

### 3.2. Luồng Mua Sắm, Thanh Toán Khóa Đối Xứng `P0.5`, Thử Đồ Cá Nhân 15 Phút & OMS/RMA

```mermaid
flowchart LR
    A["Khách hàng TryVibe Fashion Store (:3000 · Catalog / Studio 3 Cột / VTON 15p)"] --> B["Giỏ hàng & Checkout 3 bước (Idempotency-Key · Combo + Voucher · Loyalty)"]
    B --> C{"Cổng Thanh toán & Khóa Đối Xứng P0.5"}
    C -- "Prod: BFF :4000 & payment-promo :4007 chặn simulate 403" --> D["COD / VietQR SePay / VNPay HMAC-512 / MoMo HMAC-256"]
    D --> E["order-rma (:4006 · Full TS) + inventory (:4004 · Full TS · Redis Lua + PG FOR UPDATE)"]
    E -- "Quá hạn giữ chỗ 15p + IPN muộn" --> F["LATE_PAYMENT_NEEDS_REFUND (0 âm kho · Hoàn tiền 1 chạm)"]
    E -- "Thanh toán thành công" --> G["CONFIRMED -> PACKING -> Vận đơn 1:N (GHN/GHTK/VTP/AhaMove) -> DELIVERED"]
    G --> H["HĐĐT TT78 Gốc & Biên lai QR HMAC-SHA256 (/bien-lai/:token)"]
    G -- "Đổi trả 7 ngày (14 ngày VIP Gold/Diamond)" --> I["Phiếu RMA (RETURN_REFUND / SIZE_EXCHANGE / COLOR_EXCHANGE + targetSkuId thật)"]
    I --> J["Admin Duyệt -> QC 3 tiêu chí -> inventory (RMA_RESTOCK vs damaged_qty)"]
    J --> K["Hoàn tiền + HĐĐT ADJUSTMENT_DECREASE hoặc Đơn đổi ORD-EX-..."]
```

---

### 3.3. `TryVibe Fashion Store AI` (4-Phase Contextual NLP → Grounded RAG → Zero-Hallucination) & SafeCSKH v2

Toàn bộ luồng hội thoại và hỗ trợ khách hàng tại `apps/mcp-copilot` (`:4010`), `apps/bff` (`:4000`), `services/media-pipeline` (`:4003`) và `services/ai-tryon` (`:4009`) đã được kiến trúc lại để vừa thông minh tự nhiên trong tư vấn thời trang, vừa chống bịa đặt `100%` và chặn lạm dụng từ gốc:

#### 1. Pipeline Hội Thoại 4 Pha Của `TryVibe Fashion Store AI` (`K1`)
- **Pha 1 — Phân tích NLP Ngữ cảnh & Giải tham chiếu Đa lượt (`apps/mcp-copilot/src/contextual-nlu-rewriter.ts`)**:
  - Chuẩn hóa từ điển viết tắt & khẩu ngữ chat tiếng Việt (`ko/k/kh` → `không`, `đc/dc` → `được`, `sz` → `size`, `sp` → `sản phẩm`, `bn` → `bao nhiêu`, `ship` → `vận chuyển`, `ck` → `chuyển khoản`...).
  - Đọc 6 lượt hội thoại gần nhất để giải đại từ chỉ định (*"mẫu đó giặt máy đc ko shop?"*, *"còn màu be thì sao?"*) → gắn đúng tên sản phẩm, chất liệu (`lụa`, `linen`, `cashmere`, `tweed`...) hoặc chính sách đang bàn ở lượt trước để tạo thành câu truy vấn độc lập chuẩn xác (`rewrittenQuery`), đồng thời phát hiện `missingSlots` (như hỏi tư vấn size nhưng chưa cho chiều cao/cân nặng để hỏi lại lịch sự, **tuyệt đối không tự gán số đo giả `162cm · 52kg`**).
- **Pha 2 — Tự Động Nạp (`Auto-Seed`), 4 Thẻ Quy Tắc RAG Nguyên Tử (`RULE_*`) & RAM LRU Cache (`rag-service.ts`, `pgvector-rag-store.ts`)**:
  - Ngay khi `:4010` khởi động trên DB mới hoặc vừa tự phục hồi (`totalAllRows === 0`), hệ thống tự động nạp trọn bộ kho tài liệu chuẩn của **TryVibe Fashion Store** cùng **4 Thẻ Quy Tắc Nguyên Tử `RULE_*` gắn `domain: 'policy'`** (`RULE_PROOF_VALIDATION`, `RULE_RETURN_EXCHANGE_POLICY`, `RULE_ORDER_MISMATCH_TROUBLESHOOTING`, `RULE_HUMAN_HANDOVER_SOP` — Admin chỉnh sửa trực tiếp được trên `RagKnowledgeBaseTab.tsx`, không bị lọc bởi `INTERNAL_ONLY_RAG_DOC_IDS`).
  - Kết hợp tìm kiếm vector `pgvector` HNSW `768d` (CPU `nomic-embed-text`, `num_gpu = 0`) + PostgreSQL `ts_rank_cd` FTS + **Intent + ImageCategory Guided Retrieval** + **24 GB RAM LRU Cache** + bộ xếp hạng lại theo thực thể ngữ cảnh (`Contextual Reranker`).
- **Pha 3 — Tổng Hợp Streaming Tự Nhiên Bám Sát `<VERIFIED_RAG_AND_STORE_EVIDENCE>`**:
  - Model `qwen3:4b-instruct-2507-q4_K_M` được giữ nóng trên 24 GB RAM (`keep_alive = '30m'`, `num_ctx = 4096`, `think: false`), điều nhịp êm với CatVTON qua **Cooperative GPU Pacing Gate** (`1.5s -> 3s` backoff mà không đổi `num_gpu` gây xả trọng số) và phát từng chữ thời gian thực qua Socket.io (`onDelta` → `chat:stream`, không bọc JSON gây vỡ streaming).
- **Pha 4 — 3 Chốt Chặn Hậu Kiểm Tất Định TypeScript (`packages/ai-harness`) & Chắn Lỗi SQL Thô**:
  - Thực thi 3 chốt chặn hậu kiểm tất định bằng TypeScript sau khi LLM sinh câu trả lời:
    1. **`Grounding Guard` (`enforceGroundingGuard`)**: Khi không có bằng chứng RAG/DB đủ ngưỡng tin cậy, bật chế độ **`ABSTAIN_NO_HALLUCINATION`** trả lời trung thực chưa có quy định trong tài liệu chính thức và chặn 100% giá tiền, `%` khuyến mãi, mã `ORD-...` tự chế.
    2. **`Fact-Consistency Guard` (`enforceFactConsistencyGuard`)**: Chặn báo *"ảnh sản phẩm lỗi đạt chuẩn"* khi ảnh là `SENSITIVE_ID_CARD` / `INVALID_OR_UNREADABLE`, và chặn báo *"đủ điều kiện đổi trả"* khi `remainingReturnDays < 0` hoặc đơn đã hủy.
    3. **`enforceHandoverHarnessPolicy` (`Smart Handover Gate`)**: Chặn tự động đẩy sang CSKH khi khách mới gửi nhầm CCCD/ảnh mờ; chỉ cho phép `ESCALATED_TO_HUMAN` theo đúng 3 điều kiện thực chất và giữ `ai_muted = false` cho tới khi nhân viên bấm Tiếp quản (`AGENT_HANDLING`).
  - Lọc sạch ở cả MCP (`:4010`), BFF (`:4000` trả `503` tiếng Việt sạch) và Storefront (`:3000`) để không bao giờ lộ thông báo lỗi SQL/PGlite thô (`could not open file "base/..."`, `relfilenode`, `pg_catalog`) ra giao diện khách hàng.

#### 2. Năm Lớp Khiên SafeCSKH v2: DB-First Legitimacy, Che PII Ảnh 4 Góc & Smart Handover
- **Kiểm định Hồ sơ Đơn hàng DB-First (`CustomerOrderLegitimacyService` tại BFF `:4000`)**: Truy vấn hồ sơ đơn thật (`Redis cache 30s`, Zero-Direct-DB, Layer-5 Redaction) **TRƯỚC** cả 3 điểm vào (`messages`, `attachments`, `handover`). Tài khoản `0 đơn` hỏi tư vấn sản phẩm/size được phục vụ bình thường (`0 strike`); nhưng nếu cố tình khiếu nại đơn giả / tải ảnh spam sẽ được cảnh báo mềm ở lần 1 (`WARN`) và chặn cứng `429` từ lần 2–3 **trước khi tốn `0ms CPU OCR`**. Khách có đơn thật gặp lúc OCR bận sẽ nhận dải chip chọn nhanh 1–3 đơn gần nhất (`storefront-chat-quick-order-picker`).
- **Che PII Thị giác Đa góc (`0°/90°/180°/270°`) Tốc độ Cao 100% CPU (`0 MB VRAM`)**:
  - Tầng 1 (`media-pipeline :4003`, `~170ms` warm): `sharp` xóa 100% EXIF/GPS + `jsqr` quét mã QR đa góc + làm mờ Gaussian `sigma = 32`.
  - Tầng 2 (`ai-tryon :4009`, `~2.59s` warm trên hóa đơn dày bảng `1600×2100`, nhanh hơn `15,4×`): `RapidOCR` CPU + `cv2.QRCodeDetector` + `YuNet` nhận diện khuôn mặt + `GaussianBlur(sigma >= 28)` bắt và làm mờ kín thẻ CCCD/CMND ở cả 4 góc xoay `0°/90°/180°/270°`; che SĐT, địa chỉ và phần đầu số tài khoản (chỉ giữ `*XXXX` 4 số cuối) nhưng giữ nguyên vẹn mã `ORD-...`, `BL-...`, `1C26TTR...` và số tiền giao dịch.
- **Phân loại Động 4 Nhóm Bằng chứng & 4 Chỉ số Đối soát Định lượng Tất định tại BFF (`POST /bff/v1/storefront/chat/verify-order-proof`)**: Tự động phân loại 100% ảnh vào `SENSITIVE_ID_CARD`, `PAYMENT_OR_RECEIPT_PROOF`, `GARMENT_PHOTO`, hoặc `INVALID_OR_UNREADABLE` (**100% Zero-PII Storage**: chỉ lưu 1 bản ảnh duy nhất đã che PII trên `atelier-private-tryon`, `0%` lưu ảnh gốc vào `atelier-documents`); chuẩn hóa mã mua hàng viết liền/có dấu (`extractPurchaseReferences`) và tính sẵn tất định tại BFF các chỉ số `remainingReturnDays` (`windowDays - daysSinceDelivery`), `hasFlashSaleOrRestrictedItem`, `amountMatched`, `amountDiffVnd` và `appliedRuleIds` (`RULE_*`) kèm Layer-5 `redactRestrictedFields()` (`0%` lộ `WAC/COGS`).
- **Smart Handover Intent Gate (`smart-handover-gate.ts` & `enforceHandoverHarnessPolicy`)**: Chấm dứt việc tự khóa cứng AI ngay khi khách mới tải ảnh; chỉ chuyển `ESCALATED_TO_HUMAN` khi khách chủ động yêu cầu gặp chuyên viên, hồ sơ đổi trả/lệch thanh toán đã xác thực hợp lệ, hoặc tranh chấp nhiều lượt. Trong lúc chờ chuyên viên nhận ca, khách luôn có nút **`[Quay lại hỏi TryVibe AI]`** (`POST /sessions/:id/resume-ai`); hệ thống chỉ khóa `ai_muted = true` khi chuyên viên bấm Tiếp quản (`AGENT_HANDLING`) hoặc ca vi phạm/gian lận cần khóa 1 chiều.
- **Bàn Trực CSKH Admin 3 Cột Tinh Gọn, Hồ Sơ Đối Soát ERP Số Hóa Cột Phải & 1-Chạm Đền Bù / RMA**: Thanh điều phối tải 1 dòng (`WIP Cap = 5`, Least-Loaded Round-Robin, `⚡ Nhận ca ưu tiên` `FOR UPDATE SKIP LOCKED`), cột trái Hộp thư 4 tab (`Cần xử lý`, `Của tôi`, `Chờ ảnh`, `Tất cả`), cột giữa 1 thanh cuộn sạch, cột phải hiển thị rõ **Thẻ Quy Tắc RAG Đã Áp Dụng (`RULE_*`)**, huy hiệu số ngày đổi trả còn lại (`remainingReturnDays`), đối chiếu số tiền `amountMatched` / `amountDiffVnd`, khung biên lai `*XXXX`, nút **`✦ 1-CHẠM: XÁC NHẬN ĐỀN BÙ`**, nút **`↗ Mở đơn & RMA #ORD-...`** và **Crypto-Shredding PII** (`aes256gcm:v2` Audit-First).

```mermaid
flowchart TD
    IN["Khách hàng chat hoặc gửi ảnh trên StorefrontChatDrawer (:3000)"] --> LEG["BFF (:4000) DB-First CustomerOrderLegitimacyService (Kiểm hồ sơ đơn thật TRƯỚC OCR · Zero-IDOR)"]
    LEG -- "0 đơn + cố tình spam khiếu nại/ảnh" --> BLK["Lần 1 WARN nhẹ nhàng · Lần 2-3 chặn sớm 429 (0ms CPU OCR · 0 làm phiền CSKH)"]
    LEG -- "Hỏi tư vấn thời trang / chính sách / sản phẩm" --> NLP["Pha 1-2: contextual-nlu-rewriter.ts (6 lượt ngữ cảnh) -> Auto-Seeded Hybrid RAG 768d + Reranker"]
    NLP --> LLM["Pha 3-4: Ollama qwen3:4b-instruct (keep_alive 30m) bám sát VERIFIED_EVIDENCE + Fact-Check Guard -> chat:stream"]
    LEG -- "Đính kèm ảnh minh chứng" --> PII["CPU Visual PII Redaction 4 góc 0/90/180/270 (media-pipeline 170ms + ai-tryon RapidOCR 2.59s · 0 MB VRAM)"]
    PII --> CAT4["Phân loại động 4 nhóm (SENSITIVE_ID_CARD / PAYMENT_OR_RECEIPT_PROOF / GARMENT_PHOTO / INVALID) + Kiểm hạn đổi trả 7/14 ngày"]
    CAT4 --> GATE{"Smart Handover Intent Gate"}
    GATE -- "Gửi nhầm CCCD / ảnh mờ / đang hỏi tiếp" --> STAY["Giữ ACTIVE (ai_muted = false) + Hướng dẫn gửi lại hoặc chọn chip đơn thật 1 chạm"]
    GATE -- "Yêu cầu gặp NV / Hồ sơ hợp lệ cần xử lý" --> ESC["ESCALATED_TO_HUMAN (Vẫn có nút Quay lại hỏi TryVibe AI trước khi NV nhận ca) -> Round-Robin WIP Cap = 5"]
    ESC --> ADM["Admin SafeCSKH 3 Cột (:3001): Tiếp nhận ca -> 1-Chạm Đền Bù / Mở đơn & RMA #ORD-... / Crypto-Shred PII"]
```

---

### 3.4. Admin Portal (`:3001`) — Đầy Đủ 5 Nhóm RBAC / 23 Tab Điều Hành Nội Bộ

Toàn bộ **23 tab** (tải động qua `next/dynamic`, dừng 100% polling ngầm khi cửa sổ không focus, tuân thủ 100% quy tắc phân trang `usePagination` + `PaginationBar` & 4 chốt QA giao diện `K4`):

| Nhóm Điều Hướng | STT & Tab (`Component`) | Chức Năng Vận Hành Cốt Lõi |
| :--- | :--- | :--- |
| **1. `operations` — Vận Hành Trung Tâm (5 tab)** | **1. Tổng quan** (`DashboardOverviewTab.tsx`) | KPI live (P&L che Layer-5), đơn chờ duyệt, tồn thấp, PO mở, sức khỏe cụm dịch vụ, DLQ, duyệt nhanh RMA. |
| | **2. Đơn hàng & Đổi trả** (`OrdersRmaTab.tsx`) | Đơn OMS/POS, Vận đơn 1:N (`GHN`/`GHTK`/`VTP`/`AhaMove`), Đổi trả RMA đa dòng & QC 3 tiêu chí, Đối soát COD + nhận nhảy 1-chạm `#orderCode` từ CSKH. |
| | **3. Giao dịch & Hoàn tiền** (`PaymentLedgerTab.tsx`) | Sổ cái 4 cổng thanh toán, hoàn tiền 1 phần/toàn phần, Nhật ký Webhook, và bảng HĐĐT TT78 bất biến. |
| | **4. Tồn kho & Giữ chỗ** (`InventoryLedgerTab.tsx`) | Đa kho, ngưỡng an toàn, kiểm kê, giữ chỗ 15p, chuyển kho 2 bước, định giá Moving WAC/FIFO (Layer-5), sổ cái 11 lý do. |
| | **5. Thu mua B2B · PO & GRN** (`ProcurementTab.tsx`) | **Internal-Led Inbound ERP (`K5`)**: PO đa SKU & duyệt `NHAP_AI` + xuất PDF gửi Zalo; GRN/RTV; Công nợ AP 2 chế độ (`VAT_ENTERPRISE` & `HOUSEHOLD_WORKSHOP`) + VietQR; Danh bạ NCC. |
| **2. `catalog_people` — Danh Mục, Phối Đồ & Nhân Sự (8 tab)** | **6. Sản phẩm SPU/SKU** (`CatalogMatrixTab.tsx`) | Ma trận SPU/SKU (tự revalidate ISR `:3000`), cấu hình 5 khe phối đồ/giới tính/ảnh Soi vải `2,2×`/phụ kiện tách nền, quản trị bản quyền thương hiệu. |
| | **7. Danh mục & Bảng Size** (`CategorySizeChartTab.tsx`) | Cây danh mục phân cấp & Bảng thông số rập 4 vùng Vai/Ngực/Eo/Hông. |
| | **8. Thư viện Media & Video** (`MediaStudioTab.tsx`) | Quản lý 10 `asset_type`, căn điểm neo móc treo Sào 3D, khóa xóa `409 MEDIA_ASSET_IN_USE` cho Hero & Studio Models. |
| | **9. Trạm Phối Đồ & Pre-bake** (`ModelStylingStudioTab.tsx`) | **3 sub-views**: Hồ sơ Người mẫu & Điểm neo 3:4 (`StudioModelsAnchorsPanel`), Thiết kế Bộ Lookbook & Kéo-thả Hotspot + Publish Gate bản quyền (`LookbookPresetBuilderPanel`), Ma trận Kết xuất sẵn Lô `P3` (`PrebakeMatrixCombosPanel`). |
| | **10. Video & Hero Trang chủ** (`HomepageCampaignTab.tsx`) | Video/Poster Hero `:3000`, lập lịch phát sóng & Time-Travel Live Preview. |
| | **11. Nội dung & Lookbook** (`EditorialCmsTab.tsx`) | Dịp mặc, 6 Mùa Lookbook, Tạp chí Editorial 5 trạng thái, SEO 2.0 & 3 Social Feeds sạch giá vốn. |
| | **12. Khách hàng & Kiểm duyệt** (`CrmModerationTab.tsx`) | Ma trận 6 phân khúc RFM, hồ sơ Loyalty, cộng/trừ điểm (SA+2FA), kiểm duyệt Review NLP. |
| | **13. Nhân sự & IAM** (`IamAuditTab.tsx`) | Quản trị nhân sự, thu hồi JWT Redis `< 1ms`, Reset 2FA (SA+2FA), 42 quyền & kiểm chứng chuỗi băm SHA-256 `verify-chain`. |
| **3. `marketing_growth` — Marketing & Tăng Trưởng (4 tab)** | **14. Chiến dịch & Flash Sale** (`CampaignsFlashSaleTab.tsx`) | Khung giờ Flash Sale giới hạn suất SKU & `perUserLimit` kèm Margin Guard, đồng bộ trực tiếp sang Studio Phối Đồ 3 Cột. |
| | **15. Khuyến mãi & Voucher** (`PromotionsTab.tsx`) | Rule Builder v2, sinh lô mã CSV, duyệt nháp `NHAP_AI` và mở khóa Margin Guard (SA+2FA). |
| | **16. Remarketing & Broadcast** (`MarketingAutomationTab.tsx`) | 6 luồng tự động (gồm `TRYON_SCARCITY_2H` nối tín hiệu `MODEL_STYLING`) & Broadcast RFM tuân thủ Quiet Hours / 2 tin/tuần. |
| | **17. Affiliate KOL & ROAS** (`AffiliateReferralTab.tsx`) | Danh bạ KOL 4 bậc, link UTM, hoa hồng giữ 14 ngày tự Clawback khi RMA, thuế TNCN PIT (che True Net ROAS theo Layer-5). |
| **4. `ai_hub` — Trí Tuệ Nhân Tạo (5 tab)** | **18. AI Lookbook Studio** (`AiLookbookStudioTab.tsx`) | Upload ảnh phẳng `3:4`, sinh ảnh người mẫu cục bộ CatVTON 0₫, duyệt HITL. |
| | **19. Phòng Thử Đồ & Tín hiệu** (`AiTryOnAnalyticsTab.tsx`) | Phễu chuyển đổi VTON & Studio Phối Đồ, giám sát Auto-Purge 15p, tín hiệu nhu cầu theo size → sinh nháp PO `NHAP_AI v2`. |
| | **20. Tri thức AI (RAG)** (`RagKnowledgeBaseTab.tsx`) | CRUD tài liệu chính sách/size/chất liệu của **TryVibe Fashion Store**, reindex `768d` HNSW + FTS GIN & sandbox truy xuất. |
| | **21. AI Ops, Health & DLQ** (`AiOpsHealthTab.tsx`) | Sức khỏe cụm dịch vụ `/health` & `/ready`, Ollama/CatVTON GPU, `KaggleLiveTunnelCard`, Replay/Purge `*.dlq`. |
| | **22. Phiên Chatbot AI (SafeCSKH)** (`ChatbotSessionsTab.tsx`) | Bàn trực CSKH 3 cột thân thiện người mới: hộp thư 4 tab, `⚡ Nhận ca ưu tiên`, huy hiệu Độ Tin Cậy Hồ Sơ, đối chiếu bill `*XXXX`, `✦ 1-Chạm Đền Bù`, `↗ Mở đơn & RMA`, Crypto-Shred PII. |
| **5. `analytics` — Phân Tích & Đối Soát (1 tab / 2 sub-view)** | **23. Phân tích BI & Đối soát** (`AnalyticsBiTab.tsx` + `ReportsReconciliationTab.tsx`) | Thác lợi nhuận P&L 4 tầng, Heatmap tuổi tồn kho, GMROI & đối soát sổ cái Đơn–Kho–PO–Kế toán xuất CSV UTF-8 BOM. |

---

## PHẦN IV — ĐÁNH GIÁ KẾ HOẠCH TỪ CÁC NHÁNH PHỤ & SÀNG LỌC PHẠM VI CHỨC NĂNG (`KEEP K1–K5` vs. `DROP D1–D9`)

Để đảm bảo nhánh chính `Le_Bao` gọn nhẹ, đúng miền **Thương mại Điện tử Thời trang**, vận hành mượt trên cấu hình thực tế (**16–24 GB RAM · GPU RTX 3050 Ti 4 GB VRAM**) và không bị kéo lùi bởi mã nguồn cũ hoặc tài liệu bài tập khác miền, nhóm đã tiến hành kiểm toán toàn bộ các nhánh và nguồn kế hoạch trong kho mã nguồn.

### 4.1. Tổng Quan Khảo Sát Thực Tế 4 Nguồn Nhánh & Tài Liệu Kế Hoạch

| Nguồn Nhánh / Kế Hoạch | Mốc Commit | Hiện Trạng Phát Hiện Khi Đối Chiếu Mã Nguồn | Quyết Định Xử Lý Kiến Trúc |
| :--- | :---: | :--- | :--- |
| **1. Nhánh làm việc hiện tại `Le_Bao`** *(Local Working Tree)* | `89db2b8` + các đợt nâng cấp v9.0 (`2026-12-20`) | Chứa toàn bộ tinh hoa mới nhất: Rebrand **TryVibe Fashion Store**, Sảnh Studio Phối Đồ 3 Cột & Quét Thay Đồ 3 Pha, SafeCSKH v2 (che PII 4 góc `170ms–2.59s`, 4 nhóm ảnh động, DB-First Legitimacy, Smart Handover), PWA + Android `.aab`, tối ưu payload `-93,7%`. | **Giữ làm nhánh gốc chuẩn duy nhất**; nâng cấp thêm lõi NLP/RAG (`K1`) + Single-Owner PGlite (`K2`) và dọn sạch các mục cũ viễn vông khỏi `lotrinh.md`. |
| **2. Nhánh từ xa `origin/Le_Bao` & `origin/main`** *(PR #7)* | `aa5e2ae` / `0c58601` *(commits `79b41ec`, `661fbb2`)* | Đã chứa đầy đủ **100% mã nguồn TypeScript, Unit Tests & `Dockerfile` của 5 dịch vụ thương mại Đợt D2–D3** (`inventory`, `cart-outfit`, `order-rma`, `payment-promo`, `notify-review`) cùng hồ sơ `docs/ma-d/*`. | **Đồng bộ chọn lọc (`K3`)** toàn bộ `src/`, tests & `Dockerfile` của 5 dịch vụ vào nhánh hiện tại (hợp nhất giữ nguyên `model-styling-cart` & khóa đối xứng `P0.5`), **tuyệt đối không ghi đè** UI hay script `/run` mới. |
| **3. Nhánh phụ thành viên `origin/Ngoc_Nhu`** *(TV1 — Quan Ngọc Như)* | `81341b0` *(tách từ mốc rất cũ `8144294`)* | Mã nguồn web ở mốc cũ (chưa có AI Local 0₫, chưa có SafeCSKH hay Studio 3 cột). Phần thêm mới có `docs/BT/Nhom03.docx` là phiếu thực hành kiểm thử trên hệ thống mẫu **Phân bón Nông Thịnh** & **App Tài xế** `vn.nongthinh.driver`. | **Không merge code** để tránh kéo lùi dự án. Chắt lọc **4 chốt kiểm định QA giao diện Web thực chiến (`K4`)** và **loại bỏ 100%** nghiệp vụ Phân bón / App Tài xế (`D1`). |
| **4. Nhánh lưu trữ `backup-full-code` & Đề xuất `SafeDesk Ops`** | `603d6b8` *(bản cũ `bt buooi4`)* | Chứa kế hoạch cũ khôi phục **Partner Portal (`:3002`) 4 Tab** cho xưởng may (`Role.SUPPLIER`, Magic Link, Chat NCC, Ký gửi Consignment), bật `:4029 >= 20 GB VRAM`, model cũ `qwen2.5:3b`; cùng các đề xuất `SafeDesk Ops` (Tổng đài thoại SIP/`1000Hz`, Tauri/Expo/Widget nhúng/PhoBERT/Cloud LangGraph). | **Loại bỏ hoàn toàn (`D2`, `D3`, `D4`, `D5`, `D9`)**; chỉ giữ lại mô hình Thu mua nội bộ 2 chế độ pháp lý VN + xuất PDF Zalo đã thuần hóa gọn trong `ProcurementTab (:3001)` (`K5`). |

---

### 4.2. Năm Nhóm Chức Năng PHÙ HỢP — Giữ Lại & Đã Triển Khai Hoàn Chỉnh (`KEEP K1–K5`)

| Mã | Nguồn Chắt Lọc | Hạng Mục Giữ Lại & Triển Khai (`KEEP`) | Giá Trị Thực Tế Đối Với TryVibe Fashion Store v9.0 |
| :-: | :--- | :--- | :--- |
| **`K1`** | Kiến trúc `TryVibe Fashion Store AI` | **Pipeline Hội thoại 4 Pha: Phân tích Ngữ cảnh NLP (`contextual-nlu-rewriter.ts`) → Tra cứu RAG Thật (`auto-seed rag_documents`) → Tổng hợp Tự nhiên Chống Bịa Đặt (`<VERIFIED_RAG_AND_STORE_EVIDENCE>` + `Fact-Check Guard`)** | Giải quyết triệt để câu hỏi nối tiếp/từ viết tắt tiếng Việt, xóa bỏ 100% tình trạng bảng `rag_documents` trống hoặc AI tự bịa số đo `162cm · 52kg` / đòi mã `ORD-...` vô lý, chạy nhẹ 0₫ trên `Ollama` (`keep_alive: '30m'`). |
| **`K2`** | Hạ tầng Local Dev & Portals | **Cô lập PGlite Single-Owner (xóa lỗi `base/1/16811` + tự động `REINDEX`/Recovery) & Kỷ luật Tài nguyên On-Demand** | Ngăn `pnpm test` làm hỏng DB của `:4010` đang chạy sống; tiết kiệm ~490 MB RAM nhờ Lazy `CatalogRagService` (`:4002`); cắt 100% (`0 request`) vòng lặp Admin `:3001` bắn 13 API nền mỗi 15s khi không sử dụng. |
| **`K3`** | Nhánh `origin/Le_Bao` (`79b41ec`, `661fbb2`) | **Đồng bộ chọn lọc 100% mã nguồn TypeScript, Unit Tests & `Dockerfile` của 5 dịch vụ thương mại (`inventory`, `cart-outfit`, `order-rma`, `payment-promo`, `notify-review`)** | Xóa sạch hoàn toàn nợ kỹ thuật `#24 (P0.1)`: đủ **8/8 NestJS Microservices** biên dịch, kiểm kiểu, chạy Vitest và đóng gói Docker trực tiếp từ TypeScript sạch (không còn phụ thuộc `dist/` mồ côi), đồng thời hợp nhất mượt với `model-styling-cart` & khóa đối xứng `P0.5`. |
| **`K4`** | Nhánh phụ `origin/Ngoc_Nhu` (`Nhom03.docx` `L01–L06`) | **4 Chốt Kiểm Định QA Giao Diện Web Thực Chiến**: **(1)** Nhấn `F5` trên `:3001` giữ nguyên Sidebar & phân quyền RBAC hợp lệ; **(2)** Không có nút/thanh nổi nào che khuất `PaginationBar` ở thu phóng `150%` (`960×600`) hoặc mobile `375px`; **(3)** Tách bạch rõ trạng thái `"Đang tải..."` khỏi `"0 sản phẩm"`; **(4)** Cảnh báo tiếng Việt rõ ràng khi thao tác/gửi biểu mẫu rỗng | Bộ tiêu chí QA giao diện rất sát thực tế kiểm thử và chấm bảo vệ trên cả `:3000` lẫn `:3001`, giúp trải nghiệm người dùng chắc chắn mà không đưa bất kỳ mã nguồn lệch miền nào vào dự án. |
| **`K5`** | Thuần hóa từ `backup-full-code` vào `:3001` | **Thu mua nội bộ B2B 2 chế độ pháp lý Việt Nam (`VAT_ENTERPRISE` doanh nghiệp xuất VAT & `HOUSEHOLD_WORKSHOP` xưởng may hộ cá thể dùng Bảng kê) + Xuất phiếu PDF đặt hàng gửi Zalo ngay trên `ProcurementTab (:3001)`** | Phản ánh đúng thực tiễn làm việc với xưởng may nội địa Việt Nam nhưng vẫn bảo toàn tuyệt đối kiến trúc **2 Cổng (`:3000` & `:3001`)**, không tốn thêm RAM cho cổng web thứ 3. |

---

### 4.3. Chín Nhóm Chức Năng KHÔNG PHÙ HỢP — Loại Bỏ Dứt Khoát Khỏi Dự Án & Lộ Trình (`DROP D1–D9`)

> [!IMPORTANT]
> Toàn bộ **9 nhóm hạng mục dưới đây (`D1 → D9`)** đã được **LOẠI BỎ CHÍNH THỨC** khỏi backlog phần mềm và khỏi lộ trình nâng cấp của **TryVibe Fashion Store v9.0** nhằm giữ kiến trúc tinh gọn, đúng miền Thời trang, bảo toàn cam kết `0₫ Cloud AI` và tương thích tuyệt đối với phần cứng thực tế (`16–24 GB RAM`, `RTX 3050 Ti 4 GB VRAM`).

| Mã | Nguồn Đề Xuất Cũ | Nhóm Chức Năng Bị Loại Bỏ (`DROP`) | Lý Do Loại Bỏ (Nghiệp Vụ · Kiến Trúc · Phần Cứng) |
| :-: | :--- | :--- | :--- |
| **`D1`** | Nhánh phụ `origin/Ngoc_Nhu` (`Nhom03.docx`) | **Nghiệp vụ Phân bón Nông Thịnh & App Tài xế Giao hàng nội bộ (`vn.nongthinh.driver`: quy cách bao 20kg/35kg, nút "Đếm Bao", Báo giá sỉ `/staff/quotations`, Nhật ký đổ xăng, Phí cầu đường, Km tài xế, Phân công xe tải)** | **Sai lệch hoàn toàn miền nghiệp vụ.** TryVibe Fashion Store là cửa hàng bán lẻ thời trang kết nối 4 hãng giao vận 3PL (`GHN`, `GHTK`, `ViettelPost`, `AhaMove`), không kinh doanh vật tư nông nghiệp và không vận hành đội xe tải riêng. |
| **`D2`** | Nhánh lưu trữ `backup-full-code` (`603d6b8`) | **Khôi phục `Partner Portal (:3002)` 4 Tab, mở lại đăng nhập `Role.SUPPLIER`, Magic Link cho xưởng ngoài, Chat trực tiếp NCC ↔ Thu mua & Chế độ Ký gửi (`CONSIGNMENT`)** | **Vi phạm bất biến kiến trúc 2 Cổng v9.0 (`:3000` & `:3001`)**, làm phình thêm 1 máy chủ Next.js tốn RAM; thực tế chủ xưởng may gia công làm việc qua phiếu PDF đặt hàng Zalo với nhân viên thu mua (`K5`) thay vì đăng nhập ERP nội bộ. |
| **`D3`** | Mục cũ `#37` (`P3.5`) & `SafeDesk Ops` | **Tổng đài CSKH Giọng nói (WebRTC/SIP/LiveKit + Faster-Whisper GPU + Bộ lọc chèn tiếng bíp `1000Hz` che PII âm thanh)** | **Xung đột chí mạng với ngân sách 4 GB VRAM** (nạp thêm ASR GPU sẽ đánh sập cả CatVTON lẫn Ollama), đi ngược chính sách bảo mật `Permissions-Policy: microphone=()` của cổng web và không cần thiết cho bán lẻ thời trang trực tuyến. |
| **`D4`** | Đề xuất `SafeDesk Ops` | **3 Nền tảng Client phụ (`Tauri v2 Rust Desktop`, `Expo React Native App Trưởng ca`, `Widget nhúng Preact Shadow-DOM < 35KB`), `Secure Input Pad`, `2 model PhoBERT ONNX`, `Cloud LangGraph` & `ERP Sandbox rời`** | TryVibe Fashion Store là thương hiệu độc lập (không bán widget CSKH nhúng cho bên thứ 3), đã có Web Admin Console realtime + 10 CSDL ERP thật, và bắt buộc giữ nguyên cam kết **`0₫ Cloud AI`** (không gọi Cloud LangGraph). |
| **`D5`** | Mục cũ `#32/#33` (`P2.1` & `P2.6`) | **Đòi nâng cấp Server GPU chuyên dụng `16–24 GB VRAM` & bật mặc định `ai-tryon-video-worker (:4029 >= 20 GB VRAM)` trong `/run`** | **Vượt quá phần cứng thực tế của máy phát triển (`RTX 3050 Ti 4 GB VRAM`).** Dự án đã giải quyết gọn trên 4 GB VRAM bằng hàng đợi ưu tiên tuần tự `VtonPriorityScheduler` (`P1 > P2 > P3`, `concurrency = 1`), tự xả VRAM sau `90s` và GPU VRAM Handoff. |
| **`D6`** | Mục cũ `#13/#14` (`P1.6` APNs & `P1.7`) | **Phát triển & Đóng gói Ứng dụng iOS Native (`.ipa`, Xcode 16+, Apple Developer Account `$99/năm`, APNs chứng thư trả phí)** | Máy phát triển chạy Windows (không có macOS/Xcode) và đòi phí tài khoản Apple hằng năm ngoài phạm vi học phần. Người dùng iPhone/iPad truy cập trọn vẹn qua **Storefront PWA Zero-Trust**, kết hợp gói Android `.aab` (`3,03 MB`) là hoàn chỉnh đa nền tảng. |
| **`D7`** | Mục cũ `#25` (`P0.4`), `#19–#21` (`P1.3–P1.4`), `#27` (`P2.3`) | **Hợp đồng pháp nhân trả phí bên ngoài: Chữ ký số thuế Cloud HSM/T-VAN thật, SMS Brandname trả phí (eSMS/Viettel), Zalo OA Doanh nghiệp KYC & Live Merchant KYC** | Đòi giấy phép đăng ký kinh doanh và phí thuê bao cổng thương mại ngoài phạm vi mã nguồn. Về mặt kỹ thuật, toàn bộ adapter HMAC, XML `<HDon>` bất biến, Biên lai QR HMAC-SHA256 và khóa `fail-closed` (`403 PAYMENT_SIMULATION_DISABLED`) đã hoàn tất 100%. |
| **`D8`** | Mục cũ `#26` (`P2.2`) & `#12` (`P2.5`) | **Thiết bị ngoại vi POS vật lý tại quầy (Máy quét Barcode USB HID / Máy in hóa đơn nhiệt WebUSB ESC-POS 58/80mm / Chốt ca tiền mặt) & `IndexedDB Offline Mutation Queue`** | Gây phức tạp hóa đồng bộ trạng thái và phụ thuộc phần cứng quầy thu ngân vật lý, lệch khỏi trọng tâm TMĐT Thời trang 3D + Studio Phối Đồ Người Mẫu + Thử Đồ AI + SafeCSKH. |
| **`D9`** | Code cũ `orchestrator.ts` & `backup-full-code` | **Nhánh dead-code `callGeminiChat`, model chính `qwen2.5:3b` / `atelier-copilot:v1` & bộ kịch bản Regex trả lời cứng gán số đo/mã đơn giả** | Vi phạm tuyên ngôn `0₫ Cloud AI` hoặc gây hiện tượng *"khách hỏi một đằng AI trả lời một nẻo theo văn mẫu"*. Đã xóa sạch để thống nhất một luồng duy nhất: Contextual NLP → Grounded RAG + 4 Thẻ `RULE_*` → Local Ollama `qwen3:4b-instruct-2507-q4_K_M` + 3 Post-Guards. |

---

### 4.4. Đánh Giá & Sàng Lọc Hợp Nhất Từ Nhánh Hội Thoại Phụ `/btw` Cho Cấu Hình `24 GB System RAM / 4 GB VRAM` (`KEEP K1–K6` vs. `DROP BỎ-01..BỎ-06`)

Khi đối chiếu trực tiếp kế hoạch gốc của nhánh chính với bản đề xuất 5 chặng từ nhánh hội thoại phụ `/btw` trên cấu hình máy nâng cấp **`24 GB System RAM · GPU RTX 3050 Ti 4 GB VRAM`**, dự án đã giữ lại **6 cơ chế kỹ thuật tinh túy (`KEEP K1–K6`)** và **loại bỏ dứt khoát 6 thiết kế vi phạm bảo mật / gây nghẽn phần cứng (`DROP BỎ-01..BỎ-06`)**:

#### 1. Sáu Chức Năng Từ Nhánh `/btw` Được Hợp Nhất Chính Thức (`KEEP K1 → K6`)

| Mã `/btw` | Cơ Chế Được Giữ Lại & Hợp Nhất | Giá Trị Kỹ Thuật Thực Tế Trên `24 GB RAM / 4 GB VRAM` |
| :-: | :--- | :--- |
| **`K1`** | **Cô lập Vitest PGlite + Tự chữa lành 2 bước `verifyAndHealChatbotTables()` kèm `rag-documents-snapshot.json` + Đóng `db.close()` êm** | Khắc phục tận gốc lỗi `could not open file "base/1/16811"`: thử `REINDEX` cứu phiên chat trước, và kể cả khi phải dựng lại thư mục PGlite vẫn tự động khôi phục 100% quy tắc RAG Admin đã chỉnh sửa từ `.project-data/backups/rag-documents-snapshot.json` (retry `200/600/1500ms` chống `EBUSY`). |
| **`K2`** | **Polling hỗ trợ trực ca 2 màn hình (`visibilityState === 'hidden'` + chu kỳ `60s` + `AbortController`) + Anti-starvation Scheduler + Lazy `:4002` RAG** | Khi ẩn tab Admin dừng `100%` (`0 request`), nhưng khi mở Admin trên màn hình phụ để trực ca vẫn cập nhật êm mỗi `60s` (không bị tắt cứng như `!document.hasFocus()`); `ChatLifecycleScheduler` có `TTL 45s` + `LIMIT 10`; `:3000` tắt poll định kỳ khi Socket.io `LIVE` (chỉ giữ watchdog `25s`). |
| **`K3`** | **Tối ưu `24 GB System RAM` + Bảo vệ trần `4 GB VRAM` (`keep_alive = '30m'`, `num_ctx = 4096`, CPU Embedding `num_gpu = 0` + Cooperative GPU Pacing Gate)** | Toàn bộ Embedding `768d`, `jsqr`, `sharp`, `RapidOCR` và `YuNet` chạy 100% trên CPU + 24 GB RAM (`0 MB VRAM`); giữ RAM LRU Cache cho RAG; điều nhịp bằng Cooperative GPU Pacing Gate (`1.5s -> 3s` backoff) khi `CatVTON` đang chạy. |
| **`K4`** | **Tính sẵn 4 Chỉ số Đối soát Định lượng Tất định tại BFF (`POST /bff/v1/storefront/chat/verify-order-proof`) + Layer-5 Redaction** | BFF tính sẵn tất định `remainingReturnDays`, `amountMatched`, `amountDiffVnd`, `hasFlashSaleOrRestrictedItem` và `appliedRuleIds` kèm `redactRestrictedFields()` (`0%` lộ `WAC/COGS`) để LLM có số liệu chính xác tuyệt đối, không tự tính nhẩm ngày/tiền. |
| **`K5`** | **Contextual NLP (`contextual-nlu-rewriter.ts`) + 4 Thẻ Quy Tắc RAG Nguyên Tử (`RULE_*`, `domain: 'policy'`) + 3 Chốt Hậu Kiểm TypeScript (`packages/ai-harness`)** | Nối ngữ cảnh 6 lượt & giải viết tắt TV → truy xuất kho tri thức + 4 thẻ `RULE_*` (`RULE_PROOF_VALIDATION`, `RULE_RETURN_EXCHANGE_POLICY`, `RULE_ORDER_MISMATCH_TROUBLESHOOTING`, `RULE_HUMAN_HANDOVER_SOP`) → stream tự nhiên → hậu kiểm bằng `Grounding Guard`, `Fact-Consistency Guard` và `enforceHandoverHarnessPolicy`. |
| **`K6`** | **Hồ sơ Đối soát ERP Số hóa Cột phải Admin (`:3001`) + Toàn bộ kiểm thử chạy trên `$env:TEMP` ổ `D:`** | Cột phải `ChatbotTranscriptInspector.tsx` hiển thị trực quan Thẻ Quy Tắc RAG đã áp dụng (`RULE_*`), `remainingReturnDays`, `amountMatched` / `amountDiffVnd` và biên bản đối soát ERP số hóa (0 byte tạm tràn sang ổ `C:`). |

#### 2. Sáu Thiết Kế Từ Nhánh `/btw` Bị Loại Bỏ Dứt Khoát (`DROP BỎ-01 → BỎ-06`)

| Mã Loại Bỏ | Thiết Kế Bị Loại Bỏ Hoàn Toàn | Lý Do Loại Bỏ (Bảo Mật Zero-PII · Hiệu Năng · Kiến Trúc Thực Tế) |
| :-: | :--- | :--- |
| **`BỎ-01`** | **Lưu trữ kép bản ảnh gốc chưa che PII vào bucket `atelier-documents` cho `SUPER_ADMIN` xem** | **Vi phạm trực diện bất biến Zero-PII Storage**: lưu ảnh còn nguyên SĐT, địa chỉ, STK đầy đủ xuống MinIO tạo rủi ro lộ dữ liệu cá nhân và phá vỡ cơ chế Crypto-Shredding trên `atelier-private-tryon`. Chỉ lưu duy nhất 1 bản ảnh đã che PII + Biên bản Đối soát ERP Số hóa. |
| **`BỎ-02`** | **Đưa quét OCR 4 góc lên Node.js (`:4003` / `:4000`) & viết lại từ đầu pipeline Visual PII Đợt A–B** | Chạy OCR 4 góc trên Node.js single-thread làm nghẽn cứng Event Loop API, trong khi dự án đã có sẵn pipeline CPU 2 tầng chạy xanh (`:4003` `sharp + jsqr` `~170ms` → `:4009` Python `RapidOCR + YuNet` `~2.59s`). |
| **`BỎ-03`** | **Đặt `keep_alive = '180s'` (3 phút) cho Ollama** | Lãng phí **24 GB RAM**: khách dừng 3 phút tìm ảnh hóa đơn là model 2.4 GB bị xả khỏi bộ nhớ, gây đơ 10–15s ở lượt chat kế tiếp → giữ chuẩn **`keep_alive = '30m'`**. |
| **`BỎ-04`** | **Đổi động `options.num_gpu` của Ollama theo từng request khi `:4009` đang chạy `CatVTON`** | Đổi `num_gpu` trên cùng một model buộc Ollama **xả và nạp lại toàn bộ 2.4 GB trọng số**, gây treo 8–12s đúng lúc 4 GB VRAM đang tải VTON → ghim cứng Embedding `num_gpu = 0` trên CPU và dùng **Cooperative GPU Pacing Gate**. |
| **`BỎ-05`** | **Ép model 4B xuất chuỗi JSON bọc câu trả lời chat khách hàng & gán `domain: 'operations_sop'` cho thẻ `RULE_*`** | Bắt LLM bọc JSON câu chat sẽ **làm hỏng hoàn toàn hiệu ứng stream từng chữ (`onDelta`)** trên `StorefrontChatDrawer`, còn `operations_sop` bị `INTERNAL_ONLY_RAG_DOC_IDS` chặn 100% trên Storefront → giữ stream tự nhiên, gán `domain: 'policy'` và hậu kiểm bằng TypeScript. |
| **`BỎ-06`** | **Tự động tách lẻ `rag_vector_db` sang PostgreSQL 16 ngoài khi `/run` chưa cấu hình `RAG_DATABASE_URL`, hoặc can thiệp `dist/*.js` của `:4006`/`:4007`** | Gây lệch môi trường dữ liệu giữa `/run` và `verify:db`; toàn bộ 8/8 microservices đều chạy từ mã nguồn TypeScript chuẩn và chỉ số đối soát được tính tất định tại tầng BFF `:4000` (`Zero-Direct-DB`). |

---

## PHẦN V — BẢNG KIỂM ĐỊNH TRỌNG TÂM TRYVIBE FASHION STORE v9.0 (`28 / 28 ✅ ĐẠT YÊU CẦU`)

> **Tổng hợp kết quả kiểm định phần mềm trong phạm vi v9.0**: **Miền 1 (`10/10 ✅`)** · **Miền 2 (`10/10 ✅`)** · **Miền 3 (`8/8 ✅`)** → **`28 / 28 (100,0%) ✅ ĐẠT YÊU CẦU`**. *(Mã tham chiếu `# cũ` được ghi kèm để đối chiếu minh bạch với các đợt kiểm định trước).*

### 5.1. Miền 1 — Storefront (`:3000`), Studio Phối Đồ 3 Cột & Đa Nền Tảng PWA / Android (`10 / 10 ✅`)

| Mã | Phân Hệ / Chức Năng Trong Phạm Vi | Trạng Thái | Bằng Chứng Thực Tế Trên Nhánh `Le_Bao` (Tệp / API / Kiểm Định) |
| :-: | :--- | :---: | :--- |
| **S1** *(`#1`)* | Trang chủ 6 chặng, Catalog, PDP, Giỏ hàng, Checkout 3 bước, Đơn hàng, **RMA Đổi size/màu (`targetSkuId` + `?openRma=1`)** & Biên lai QR HMAC | **✅ ĐẠT YÊU CẦU** | `apps/storefront/src/app/page.tsx`, `NavigationProgressBar.tsx`, 7 tệp `loading.tsx`, `OrderDetailClient.tsx`, `rma-payload.ts` (`rma-payload.spec.ts` `8/8` PASS), `bien-lai/[token]/page.tsx`; tuân thủ 4 chốt QA `K4` & `verify:ui` `10/10` PASS. |
| **S2** *(`#2`)* | **Sảnh Studio Phối Đồ Trên Người Mẫu 3 Cột, Tự Đổi Mẫu Nữ/Nam, Kết Xuất Lai 3 Tầng & Quét Thay Đồ 3 Pha** | **✅ ĐẠT YÊU CẦU** | `UnifiedModelStylingWorkspace.tsx`, `LeftWardrobeExplorer.tsx`, `CenterModelPodiumStage.tsx`, `ModelScanStageCanvas.tsx`, `StudioCameraAndLightingDock.tsx`, `RightYourLookPanel.tsx`, `SavedOutfitsDrawer.tsx`, `PendingIntent` xuyên Auth/OAuth, `outfit-tryon-bridge.ts`; cổng `pnpm verify:model-styling` `5/5` PASS. |
| **S3** *(`#3`)* | Phòng Thử Đồ AI Cá Nhân Zero-Trust (Consent 15p, MediaPipe 33 mốc, Chế độ `12/20 bước`, Thử Đa Món & Auto-Purge 15p) | **✅ ĐẠT YÊU CẦU** | `apps/storefront/src/app/thu-do-ai/page.tsx`, `PrivacyConsentGate`, `VirtualTryOnModal.tsx`, `outfit-tryon-bridge.ts`; presigned `atelier-private-tryon`, SHA-256 cache, `TryOnAutoPurgeTask` `900s`. |
| **S4** *(`#4`)* | Khung Chat **`TryVibe Fashion Store AI`** (Streaming từng chữ, NLP đa lượt + RAG thật, Che PII ảnh 4 góc, 4 nhóm bằng chứng, Chọn đơn 1 chạm & `[Quay lại hỏi TryVibe AI]`) | **✅ ĐẠT YÊU CẦU** | `StorefrontChatDrawer.tsx` (lazy-load `next/dynamic`, tắt HTTP poll khi Socket.io `LIVE`), `storefront-chat-api.ts`, `receipt-verdict-ui.ts`, `PrivateChatAttachmentImage.tsx`; `0` rò rỉ lỗi SQL thô, `0` `Math.random()`. |
| **S5** *(`#5`)* | Giá Treo Thanh Đồng 3D WebGL (`ClothingRack3D`), Deferred Viewport Mount & Hạ Cấp 2D (`FlatRackFallback`) | **✅ ĐẠT YÊU CẦU** | `ClothingRack3D`, `RackCanvasR3F`, `ViewportDeferredMount.tsx`, `DeferredHomeSections.tsx`, `AdaptivePerformanceProvider` + 4 vòng rAF Idle-Sleep (`CustomCursor`, `FabricParticleCanvas`, `GlintsCanvas`, `SmoothScrollProvider`). |
| **S6** *(`#6`)* | Service Worker Zero-Trust (Storefront PWA cho iOS/Android/Desktop & Admin Strict Static-Only PWA) | **✅ ĐẠT YÊU CẦU** | `apps/storefront/public/sw.js` (cấm cache `/bff`, `/api`, `/tai-khoan`, `/thanh-toan`, `/thu-do-ai`, trang `/offline`), `apps/admin-portal/public/sw.js` (chỉ cache tĩnh). |
| **S7** *(`#7`)* | Chuẩn Hóa PWA Manifest Shortcut, Redirect Kế Thừa (`/don-hang`, `/dat-lai-mat-khau`), Route Whitelist & App Links (`P0.7`) | **✅ ĐẠT YÊU CẦU** | `manifest.ts` (`/tai-khoan?tab=orders`), `don-hang/page.tsx`, `dat-lai-mat-khau/page.tsx`, `native-bridge.ts` (`native-bridge.spec.ts` PASS), `public/.well-known/assetlinks.json`. |
| **S8** *(`#8`)* | `@atelier/api-sdk` Dual-Auth & Android Capacitor Wrapper Hardening + Gói R8 `.aab` (`P0.6`) | **✅ ĐẠT YÊU CẦU** | `packages/api-sdk/src/client.ts`, `apps/mobile-capacitor/capacitor.config.ts` (strict HTTPS), `network_security_config.xml`, `build.gradle` (R8 minify), `hardening.spec.ts` (`22/22` PASS), xuất thành công `tryvibe-atelier-release.aab` (`3,03 MB`). |
| **S9** *(`#9`)* | Khóa Cứng Đối Xứng Giả Lập Thanh Toán `sepay/simulate` (`403 PAYMENT_SIMULATION_DISABLED` trên cả BFF & `payment-promo`, `P0.5`) | **✅ ĐẠT YÊU CẦU** | `apps/bff/src/storefront/storefront-checkout.controller.ts` (`p0-payment-lock.spec.ts` `6/6` PASS), `services/payment-promo` khóa đối xứng ở production, `CheckoutPageClient.tsx` & `OrderDetailClient.tsx` ẩn hoàn toàn UI giả lập. |
| **S10** *(`#10+#11`)* | Hiệu Ứng AI Restyle 6 Mùa (`P1.8`), Payload Compact `-93,7%`, Next Image AVIF/WebP & ISR Auto-Revalidate (`P1.9`) | **✅ ĐẠT YÊU CẦU** | `services/ai-tryon/app/api/tryon_v1.py` (`test_seasonal_ai_restyle.py` `8/8` PASS), `bootstrap?compact=1` (`66,0 KB`, `2ms HIT`), `next.config.ts` AVIF/WebP, ISR `/` (`60s`), `/bo-suu-tap` (`60s`), `/san-pham/[slug]` (`120s`), `/api/revalidate` (`route.spec.ts` `5/5` PASS). |

### 5.2. Miền 2 — Admin Portal (`:3001`) & 8/8 Full-TS Microservices Thương Mại / Kho / Thuế (`10 / 10 ✅`)

| Mã | Phân Hệ / Chức Năng Trong Phạm Vi | Trạng Thái | Bằng Chứng Thực Tế Trên Nhánh `Le_Bao` (Tệp / API / Kiểm Định) |
| :-: | :--- | :---: | :--- |
| **A1** *(`#15`)* | Admin Portal 5 Nhóm / **23 Tab Dynamic** (`278 kB` First Load JS), 100% Phân Trang, Polling 2 Màn Hình (`visibilityState === 'hidden'` + `60s` + `AbortController`, `K2`) & 4 Chốt QA (`K4`) | **✅ ĐẠT YÊU CẦU** | `AdminLedgerWorkspace.tsx` & `DashboardOverviewTab.tsx` (`next/dynamic` 23 tab + `McpCopilotDrawer`, dừng 100% polling khi ẩn tab, cập nhật êm mỗi `60s` khi mở trên màn hình phụ), 100% `usePagination` + `PaginationBar`, khóa cứng `:3002` & `Role.SUPPLIER`. |
| **A2** *(`#16`)* | 3 Microservices Đợt D1 (`auth-customer :4001`, `catalog-lookbook :4002`, `media-pipeline :4003`) Full TS, Vitest & `Dockerfile` | **✅ ĐẠT YÊU CẦU** | `services/{auth-customer,catalog-lookbook,media-pipeline}` đầy đủ `src/**/*.ts`, unit tests, `Dockerfile`; `CatalogRagService` chuyển sang Lazy On-Demand tiết kiệm ~490 MB RAM (`K2`). |
| **A3** *(`#24 / P0.1`)* | **5 Microservices Thương Mại Đợt D2–D3 (`inventory :4004`, `cart-outfit :4005`, `order-rma :4006`, `payment-promo :4007`, `notify-review :4008`) Full TS, Unit Tests & `Dockerfile` (`K3`)** | **✅ ĐẠT YÊU CẦU** *(Đã nâng từ ❌)* | Đồng bộ đầy đủ `src/**/*.ts`, `*.spec.ts`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `Dockerfile` từ `origin/Le_Bao` (`79b41ec`, `661fbb2`); giữ nguyên `model-styling-cart` trong `cart-outfit`, khóa đối xứng `P0.5` trong `payment-promo`, bảo toàn `src/db/schema.sql` và đăng ký đủ trong `vitest.workspace.ts`. |
| **A4** *(`ModelStyling`)* | Trạm Quản Trị Phối Đồ Người Mẫu `ModelStylingStudioTab` (Điểm Neo 3:4, Kéo-Thả Hotspot, Publish Gate Bản Quyền & Pre-bake Matrix `P3`) | **✅ ĐẠT YÊU CẦU** | `ModelStylingStudioTab.tsx`, `StudioModelsAnchorsPanel.tsx`, `LookbookPresetBuilderPanel.tsx` (`422 LICENSE_EXPIRED_IN_PRESET`), `PrebakeMatrixCombosPanel.tsx`, khóa xóa `409 MEDIA_ASSET_IN_USE` tại `media-pipeline`. |
| **A5** *(`#17 / K5`)* | Thu Mua Nội Bộ B2B (`ProcurementTab` — PO → GRN → RTV → AP 2 Chế Độ `VAT_ENTERPRISE` / `HOUSEHOLD_WORKSHOP`, VietQR & Xuất PDF Zalo) | **✅ ĐẠT YÊU CẦU** | `ProcurementTab.tsx` + `procurement/{InboundPoQuickGrnPanel,InboundGrnRtvPanel,InboundApVietQrPanel,SuppliersKycCatalogPanel}.tsx` và `services/inventory` Full TS. |
| **A6** *(`#18`)* | Bàn Trực SafeCSKH Admin 3 Cột, Thẻ Quy Tắc RAG (`RULE_*`), Biên Bản Đối Soát ERP Số Hóa (`remainingReturnDays`, `amountDiffVnd`, `*XXXX`), 1-Chạm Đền Bù / RMA & Audit SHA-256 | **✅ ĐẠT YÊU CẦU** | `ChatbotSessionsTab.tsx`, `ChatbotAgentWorkloadBar.tsx`, `ChatbotSessionListPanel.tsx`, `ChatbotTranscriptInspector.tsx`, `chatbot-utils.ts`, `IamAuditTab.tsx`, `audit.service.ts` (`verifyChainIntegrity`). |
| **A7** *(`#19`)* | OMS, Tách Vận Đơn 1:N Đa Hãng 3PL (GHN / GHTK / ViettelPost / AhaMove Dual-Mode HMAC) & Đổi Trả RMA Đa Dòng | **✅ ĐẠT YÊU CẦU** | `OrdersRmaTab.tsx`, `ShipmentsAwbPanel.tsx`, `RmaMultiLinePanel.tsx`, `CodSettlementPanel.tsx` và mã nguồn TS đầy đủ tại `services/order-rma`. |
| **A8** *(`#20+#25`)* | Thanh Toán 4 Cổng, Biên Lai Điện Tử QR HMAC-SHA256 & Khung HĐĐT TT78 Bất Biến (`TAX_DOCUMENT_IMMUTABLE` + Tự Điều Chỉnh Giảm RMA) | **✅ ĐẠT YÊU CẦU** | `PaymentLedgerTab.tsx`, `EInvoiceFinancePanel.tsx` và mã nguồn TS đầy đủ tại `services/payment-promo` (4 triggers SQL bất biến + tự phát hành `ADJUSTMENT_DECREASE` qua Outbox). |
| **A9** *(`#22`)* | Flash Sale Chống Oversell 2 Tầng (Redis Lua + PostgreSQL `FOR UPDATE`), Kịch Bản Tải `k6` & `DbPoolCircuitBreaker` (`P1.5`) | **✅ ĐẠT YÊU CẦU** | `CampaignsFlashSaleTab.tsx`, `tests/load/flash-sale.k6.js` (`439` dòng), `packages/db-client/src/circuit-breaker.ts` (`circuit-breaker.spec.ts` `6/6` PASS), đồng bộ giá LIVE sang Studio 3 Cột. |
| **A10** *(`#21+#23`)* | Thông Báo Giao Dịch (Email SMTP / Mailpit `:1025` / Zalo ZNS Adapter), 6 Luồng Remarketing, Loyalty & KOL Affiliate | **✅ ĐẠT YÊU CẦU** | `MarketingAutomationTab.tsx`, `AffiliateReferralTab.tsx`, `CrmModerationTab.tsx` và mã nguồn TS đầy đủ tại `services/notify-review` (`MarketingPolicyGuard` `2 tin/tuần`, `Quiet Hours 22:00–08:00`). |

### 5.3. Miền 3 — Cụm `TryVibe Fashion Store AI` 0₫ · Cô Lập PGlite · Zero-Trust · 10 CSDL · DevOps (`8 / 8 ✅`)

| Mã | Phân Hệ / Chức Năng Trong Phạm Vi | Trạng Thái | Bằng Chứng Thực Tế Trên Nhánh `Le_Bao` (Tệp / API / Kiểm Định) |
| :-: | :--- | :---: | :--- |
| **I1** *(`#28 / K1, K5`)* | **`TryVibe Fashion Store AI` 4 Pha (Contextual NLP → Auto-Seeded RAG `768d` + 4 Thẻ `RULE_*` + RAM LRU Cache → 3 Chốt Hậu Kiểm TypeScript)** | **✅ ĐẠT YÊU CẦU** | `contextual-nlu-rewriter.ts`, `rag-service.ts`, `pgvector-rag-store.ts`, `orchestrator.ts`, `packages/ai-harness` (`0` `callGeminiChat`, `keep_alive = '30m'`, `num_ctx = 4096`, CPU `nomic-embed-text` `num_gpu = 0`, Cooperative GPU Pacing Gate), `pnpm eval:ai` **`62/62 (100,0%)` PASS**. |
| **I2** *(`SafeCSKH`)* | Che PII Thị Giác Đa Góc `0°/90°/180°/270°` 100% CPU (`170ms` QR + `2,59s` RapidOCR) & Phân Loại Động 4 Nhóm Bằng Chứng | **✅ ĐẠT YÊU CẦU** | `services/media-pipeline` (`/internal/media/chat-sanitize`) + `services/ai-tryon/app/services/receipt_forensics.py` (`GaussianBlur sigma >= 28`, `0 MB VRAM`), `pytest test_receipt_forensics.py -W error` **`25/25` PASS**. |
| **I3** *(`#36`)* | SafeCSKH v2 Khép Kín: DB-First Order Legitimacy, Kiểm Hạn Đổi Trả 7/14 Ngày, Smart Handover Gate, WIP Cap/Round-Robin & Crypto-Shred | **✅ ĐẠT YÊU CẦU** | `customer-order-legitimacy.service.ts`, `order-proof-verification.service.ts`, `smart-handover-gate.ts`, `chat-session-service.ts`, `chat-lifecycle-scheduler.ts` (`transactionalDbConnections === 0`). |
| **I4** *(`VRAM Guard`)* | Hàng Đợi GPU 3 Mức Ưu Tiên `VtonPriorityScheduler` (`P1 > P2 > P3`, `concurrency = 1`), Xả VRAM `90s` & GPU VRAM Handoff | **✅ ĐẠT YÊU CẦU** | `services/ai-tryon/app/services/vton_priority_scheduler.py`, `services/ai-tryon-worker` (`fast` 12 bước / `hd` 20 bước, `handoff_gpu_vram_if_needed`), `pnpm verify:vton-selfhosted` **`5/5` PASS**. |
| **I5** *(`#29+#30`)* | Zero-Trust Edge BFF (`0` PG), Dual-`kid` JWKS Rotation, KEK Độc Lập Fail-Closed, Customer JWT Fail-Closed `503` & Nginx TLS 2 Cổng (`P1.1`) | **✅ ĐẠT YÊU CẦU** | `jwks.service.ts` (`jwks-rotation.spec.ts` `3/3`), `apps/mcp-copilot/src/config.ts` (`config-p11.spec.ts` `7/7`), `jwt-verifier.service.ts` (`p11-jwt-failclosed.spec.ts` `4/4`), `init-isolated-dbs.sh`, `pnpm verify:arch` **`5/5` PASS**. |
| **I6** *(`#31 / K1, K2`)* | 10 CSDL Cô Lập (`153` Bảng), **Single-Owner PGlite + `verifyAndHealChatbotTables()` + `rag-documents-snapshot.json`**, Cô Lập Mailpit `:1025` & 5 Bucket MinIO (`P1.2`) | **✅ ĐẠT YÊU CẦU** | `packages/db-client/src/pg-client.ts` (cô lập Vitest `.project-data/tmp/vitest-pgdata/pid-<pid>`), `rag-service.ts` (`verifyAndHealChatbotTables()` + snapshot JSON), `local-infra-dev.mjs` & `run.mjs`, `pnpm verify:db` **`5/5` PASS**. |
| **I7** *(`#34 / P0.2`)* | Trọn Bộ Production Docker Compose (Đủ 8/8 Service `Dockerfile` + GPU Worker `Dockerfile`) & Cụm Observability 11 Tệp | **✅ ĐẠT YÊU CẦU** | `infra/docker-compose.prod.yml`, `services/*/Dockerfile` (đủ 8/8 NestJS + `ai-tryon` + `ai-tryon-worker` + `mcp-copilot` + `bff` + 2 Portals), `infra/observability/*` (OTel, Prometheus 14 targets, Tempo, Loki, 4 Grafana dashboards). |
| **I8** *(`#35 / P0.3`)* | Pipeline CI/CD GitHub Actions (`.github/workflows/ci.yml` 4 Jobs), `23/23` Root Scripts Sạch & 6/6 Cổng Kiểm Định `verify:all` | **✅ ĐẠT YÊU CẦU** | `.github/workflows/ci.yml`, `package.json` (`pnpm verify:scripts` `23/23` PASS), `pnpm verify:all` **`6/6` cổng XANH** (`eval:ai`, `verify:ui`, `verify:db`, `verify:arch`, `verify:model-styling`, `git:check-safe`). |

---

## PHẦN VI — LỘ TRÌNH HỢP NHẤT TINH GỌN, CHECKLIST TRIỂN KHAI HẠ TẦNG THỰC TẾ & CỔNG KIỂM ĐỊNH ĐẦU RA

### 6.1. Sơ Đồ Lộ Trình Hợp Nhất 4 Giai Đoạn Tinh Gọn Trên Nhánh `Le_Bao` (Sơ Đồ Mermaid #5)

```mermaid
flowchart LR
    G1["Giai đoạn 1 (Hoàn tất)\nCô lập PGlite + Snapshot RAG\n& Polling 2 Màn Hình 60s"] --> G2["Giai đoạn 2 (Hoàn tất)\nZero-PII Single Image (:4003+:4009)\n& 4 Chỉ Số Đối Soát BFF Tất Định"]
    G2 --> G3["Giai đoạn 3 (Hoàn tất)\nContextual NLP -> 4 Thẻ RULE_*\n& 3 Chốt Hậu Kiểm AI Harness"]
    G3 --> G4["Giai đoạn 4 (Hoàn tất)\nHồ Sơ ERP Cột Phải Admin (:3001)\n& Đạt 7/7 Cổng Kiểm Định Đầu Ra"]
    G4 --> OPS["Sẵn Sàng Bảo Vệ Đồ Án &\nChecklist Ops Khi Đưa Lên Server Thật"]
```

### 6.2. Checklist Triển Khai Hạ Tầng Thực Tế Khi Đưa Lên Máy Chủ Production (Deployment Ops)

Thay vì giữ các tính năng giả định lệch miền trong backlog phần mềm, toàn bộ các thao tác thuộc về **môi trường máy chủ vật lý, tên miền và khóa đối tác bên ngoài** khi triển khai thương mại thực tế được tách gọn thành 6 bước cấu hình Ops dưới đây (không cần sửa đổi kiến trúc mã nguồn):

| STT | Hạng Mục Vận Hành Triển Khai (Ops) | Thành Phần Liên Quan Đã Sẵn Sàng Trong Kho Mã | Thao Tác Thực Hiện Khi Mở Máy Chủ Thật |
| :-: | :--- | :--- | :--- |
| **1** | **Khởi chạy Cụm Container Production & Observability** | `infra/docker-compose.prod.yml`, `infra/observability/docker-compose.observability.yml`, đủ `Dockerfile` toàn cụm | Cài đặt Linux Host + Docker Engine (kèm NVIDIA Container Toolkit cho `:4019`), chạy `docker compose -f infra/docker-compose.prod.yml --profile observability --profile gpu up -d`. |
| **2** | **Tên Miền, Chứng Chỉ TLS & Nạp Bí Mật Vault / Docker Secrets** | `infra/nginx/nginx.conf`, `infra/sql/init-isolated-dbs.sh`, `JwksService` Dual-`kid`, `CHAT_PII_ENCRYPTION_KEY` | Gắn chứng chỉ TLS thật cho tên miền cửa hàng & cổng quản trị; nạp mật khẩu 10 DB vào `/run/secrets/*_db_password`, khóa KEK `>= 32` byte độc lập và đặt lịch cron gọi `POST /internal/jwks/rotate` định kỳ 30 ngày. |
| **3** | **Ký Phát Hành Ứng Dụng Android Google Play (`.aab`)** | `apps/mobile-capacitor/scripts/build-android-apk.mjs --release`, `network_security_config.xml`, `assetlinks.json` | Nạp 4 biến môi trường `TRYVIBE_KEYSTORE_*` của keystore phát hành, điền 2 mã SPKI SHA-256 pin của chứng chỉ TLS thật và cập nhật SHA-256 fingerprint thật vào `.well-known/assetlinks.json`. |
| **4** | **Nạp Khóa Đối Tác Giao Vận, Thanh Toán & Email Tên Miền** | Adapter SePay/VNPay/MoMo (`P0.5` đã khóa `403` simulate), 4 adapter 3PL, `mail.service.ts` | Khi vận hành thương mại thật: điền API Key/HMAC Webhook HTTPS của cổng thanh toán & hãng vận chuyển 3PL, cấu hình bản ghi DNS `SPF / DKIM / DMARC` cho tên miền gửi email giao dịch. |
| **5** | **Chạy Nghiệm Thu Chịu Tải `k6` & Đo Điểm Lighthouse Thực Tế** | `tests/load/flash-sale.k6.js`, Storefront ISR + AVIF/WebP (`apps/storefront/next.config.ts`) | Chạy `k6` (`500 VU`) trực tiếp trên cụm Docker PostgreSQL 16 + Redis 7 để lưu biên bản `0% oversell`, và đo Lighthouse Mobile trên URL HTTPS Production (`Performance >= 85`, `LCP < 2,5s`). |
| **6** | **Vận Hành Định Kỳ Dài Hạn (Multi-Replica & Kiểm Toán Đêm)** | `IamAuditTab` (`GET /api/v1/admin/audit-logs/verify-chain`), `services/notify-review` | Đặt cron hằng đêm kiểm tra toàn vẹn chuỗi băm SHA-256 `audit_logs`; nếu mở rộng `notify-review` lên `>= 2` container song song thì bật khóa phân tán Redis/`pg_try_advisory_lock` cho vòng quét Remarketing. |

### 6.3. Bộ Cổng Kiểm Định Chốt Đầu Ra (Release Quality Gates — Windows PowerShell 5.1)

Mọi đợt cập nhật mã nguồn trên nhánh `Le_Bao` bắt buộc vượt qua toàn bộ các cổng kiểm định tự động dưới đây (trên Windows PowerShell 5.1 sử dụng dấu `;`, luôn trỏ `$env:TEMP` về ổ `D:` và **tuyệt đối không xóa** `.local-pgdata` hay `.local-minio`):

```powershell
# 0. Cô lập thư mục tạm về ổ D: trước khi biên dịch / kiểm thử
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"; $env:TMP = $env:TEMP; $env:CI = "true"

# 1. Toàn vẹn 23/23 root scripts & an toàn bảo mật Git (0 secret, 0 file >= 95 MB)
pnpm verify:scripts; node scripts/check-git-safety.mjs

# 2. Kiểm thử Python Local AI & CPU Visual PII Redaction (0 cảnh báo -W error, 0 MB VRAM cho OCR)
services\ai-tryon\.venv\Scripts\python.exe -m pytest services/ai-tryon/tests/test_receipt_forensics.py services/ai-tryon/tests/test_seasonal_ai_restyle.py -W error -v

# 3. Biên dịch, kiểm kiểu, lint & unit test toàn monorepo (bao gồm đủ 8/8 Full-TS DDD Microservices; Vitest cô lập hoàn toàn khỏi .local-pgdata)
pnpm build; pnpm typecheck; pnpm lint; pnpm test

# 4. Đánh giá 62/62 kịch bản vàng 8-Layer AI Security Harness & kiểm định giao diện Quiet Luxury
pnpm eval:ai; pnpm verify:ui

# 5. Chạy trọn bộ 6/6 cổng kiểm định kiến trúc v9.0 (eval:ai, verify:ui, verify:db, verify:arch, verify:model-styling, git:check-safe)
pnpm verify:all

# 6. Kiểm thử khói sống toàn cụm dịch vụ & xác nhận hội thoại đa lượt TryVibe Fashion Store AI
.\run.ps1 --smoke-test
```

---

## PHẦN VII — CÁC NÂNG CẤP ĐÃ HOÀN THIỆN MỚI NHẤT (`21–22/12/2026`) & LỘ TRÌNH NÂNG CẤP TIẾP THEO (`v9.1 → v10.0`)

### 7.1. Ghi Nhận 4 Cụm Tính Năng Mới Đã Triển Khai & Kiểm Định Xanh (`21–22/12/2026`)

| Mã Hoàn Thiện | Cụm Nâng Cấp Đã Đưa Vào Sản Xuất Trên Nhánh `Le_Bao` | Thành Phần Kỹ Thuật & Kết Quả Kiểm Định Thực Tế |
| :-: | :--- | :--- |
| **`DONE-W1`** | **Sổ Cái Hội Thoại Mật Mã 4 Lớp & Tham Mưu Nội Bộ `@TryVibe AI` (`INTERNAL_WHISPER`)** | Mã hóa hai chiều tại nơi lưu trữ `HKDF-SHA256 (Per-Session Salt) + AES-256-GCM`, tìm kiếm tốc độ cao qua Chỉ mục mù `HMAC-SHA256 GIN`, chuỗi băm toàn vẹn `HMAC-SHA256 Hash Chain` chống sửa/xóa SQL ngầm (`chat-crypto.ts`); gõ `@TryVibe AI` ngay trong luồng chat `:3001` để hỏi nội bộ cô lập 2 lớp REST + Socket.io (`0%` lộ sang khách), tự động phân ca không chạm `Zero-Click Auto-Assign`, tab `Đã hoàn thành` độc lập và huy hiệu đếm tin chưa xử lý realtime. |
| **`DONE-W2`** | **Kế Toán Kho `Moving WAC`, Tác Tử Dự Báo `NHAP_AI v2` (`HITL + 2FA` + Phiếu Zalo PNG/PDF) & Báo Cáo `BI Thác P&L 4 Tầng`** | Hạch toán giá vốn bình quân gia quyền di động (`Moving WAC + Landed Cost`), xuất Phiếu Đặt Hàng ma trận Màu × Size định dạng Ảnh PNG `960×1280` & PDF thuần CPU gửi Zalo xưởng, Biên lai điện tử QR `HMAC-SHA256` (`/bien-lai/[token]`) và Báo cáo `4-Layer SQL P&L Waterfall` từ Materialized Views (`0₫` sai lệch sổ cái). |
| **`DONE-W3`** | **Trợ Lý Điều Hành BI Vẽ Biểu Đồ SVG Trực Quan & Quản Trị Quyết Định `100% HITL + 2FA` (`:3001`)** | Chuẩn hóa truy vấn tiếng Việt chịu lỗi gõ phím (`admin-intent-time-resolver.ts`) + giải mốc thời gian tương đối động theo `Asia/Ho_Chi_Minh`, công nhận dữ liệu sống `TOOL_GROUNDED` vẽ trực tiếp biểu đồ SVG (`InlineCopilotChartCard` + Xuất CSV UTF-8 BOM) ngay trong `McpCopilotDrawer.tsx`, và khóa 5 miền quyết định quản trị ở chế độ `Propose-Only` trên bảng `admin_ai_proposals` (`AdminHitlProposalCard`, mô phỏng `Trước → Sau`, bắt buộc `SUPER_ADMIN + 2FA`, chống duyệt trùng `409 Conflict`). |
| **`DONE-W4`** | **Lá Chắn Đối Đáp Bảo Mật Đa Lượt Phong Cách Stylist Thông Minh (`:3000`)** | Bổ sung chốt chặn `STOREFRONT_ADMIN_CREDENTIAL_PROBE` (`0%` chặn nhầm câu hỏi tự phục vụ của khách) kết hợp máy trạng thái giữ mạch `SECURITY_FOLLOWUP_BANTER` (`witty-security-banter.ts` + `contextual-nlu-rewriter.ts`) xử lý các lượt hỏi vặn nối tiếp ở độ trễ `0 ms` LLM/RAG (`0%` khớp nhầm tài liệu sản phẩm, `0%` đẩy tin trêu đùa làm nghẽn bàn trực CSKH, tự mở lối thoát mượt khi khách hỏi sản phẩm thật). |

---

### 7.2. Lộ Trình Nâng Cấp Tiếp Theo (`v9.1 → v10.0` — Tương Thích 100% Cấu Hình `24 GB RAM · RTX 3050 Ti 4 GB VRAM · 0₫ Cloud AI`)

> [!TIP]
> Lộ trình nâng cấp giai đoạn tiếp theo tập trung mở rộng **TryVibe Fashion Store AI & SafeCSKH** từ phạm vi một website đơn lẻ sang **Trung tâm CSKH Đa nền tảng Thương mại Bảo mật Tập trung (Omnichannel Secure CSKH Hub)**, đồng thời khép kín chiều **Giám định hàng lỗi thời trang (`DAMAGE_PROOF`)** và **Phát hiện cụm gian lận hậu mãi + Xuất hồ sơ pháp chứng mật mã** mà **không tăng thêm `0 MB GPU VRAM`** và **không sinh thêm tiến trình OS độc lập gây nặng RAM**.

```mermaid
flowchart LR
    subgraph EXT["Đa Kênh Khách Hàng Bên Ngoài"]
        CH1["Website & Mobile PWA (:3000)"]
        CH2["TikTok Shop Seller Chat"]
        CH3["Shopee Chat Open API"]
        CH4["Zalo Official Account (ZOA)"]
        CH5["Facebook Messenger / IG"]
        SIM["Built-in Omnichannel Sandbox\n(Mô phỏng sống khi không có GPKD)"]
    end

    subgraph HUB["Cổng Hợp Nhất Đa Kênh Tại BFF (:4000)"]
        ADP["Hexagonal Channel Adapters\n(Xác thực HMAC + Chuẩn hóa Event)"]
        PII["Pipeline Khử PII Văn bản & Ảnh 4 Góc\n+ Đối chiếu SKU Hàng lỗi (100% CPU)"]
        FMT["ChannelResponseFormatter\n(Lọc link cấm Sàn + Cửa sổ 24h)"]
    end

    subgraph CORE["Bộ Não Đa Tác Tử & Bàn Trực Tập Trung (:4010 & :3001)"]
        AI["TryVibe AI (Hybrid RAG 768d\n+ Tồn kho Đa sàn + Cảm xúc NLP)"]
        FRD["Radar Cụm Gian Lận Blind Index/pHash\n& Hồ sơ Pháp chứng PDF/QR SHA-256"]
        DESK["Bàn Trực CSKH Hợp Nhất (:3001)\nHuy hiệu Kênh + @TryVibe AI Whisper"]
    end

    CH1 & CH2 & CH3 & CH4 & CH5 & SIM --> ADP --> PII --> AI
    AI --> FRD --> DESK --> FMT
    FMT --> CH1 & CH2 & CH3 & CH4 & CH5 & SIM
```

| Mã Nâng Cấp | Tên Hạng Mục Nâng Cấp (`v9.1 → v10.0`) | Thiết Kế Kỹ Thuật Cốt Lõi & Giải Pháp Vượt Rào Cản Thực Tế | Giai Đoạn & Tài Nguyên |
| :-: | :--- | :--- | :-: |
| **`UPG-01`** | **Trung Tâm CSKH Đa Nền Tảng Thương Mại Hợp Nhất (`Unified Omnichannel Secure CSKH Hub`: Website + TikTok Shop + Shopee + Zalo OA + Facebook Messenger)** | 1. **Kiến trúc `Hexagonal Channel Adapters` tại `apps/bff (:4000)`**: Chuẩn hóa mọi webhook tin nhắn/ảnh/đơn hàng từ `WEB_STOREFRONT`, `TIKTOK_SHOP`, `SHOPEE_SHOP`, `ZALO_OA`, `FACEBOOK_MESSENGER` về hợp đồng chung `NormalizedInboundChannelEvent` trong `@atelier/contracts` (xác thực chữ ký `X-Hub-Signature-256` Meta, `mac` SHA-256 Zalo, HMAC Partner Shopee/TikTok).<br>2. **Cổng `Omnichannel Sandbox Simulator` tích hợp sẵn**: Cho phép mô phỏng trực tiếp khung chat khách hàng từ TikTok Shop / Shopee / Zalo / Messenger bắn webhook ký HMAC thật ngay trên môi trường cục bộ để kiểm thử E2E & trình diễn sống `100%` mà không bị phụ thuộc giấy phép KYC pháp nhân bên ngoài.<br>3. **Định danh xuyên kênh ẩn danh & Đối soát đơn sàn**: Mở rộng `chat_sessions` (`channel_source`, `external_thread_id`, `external_order_sn`) và bảng `channel_customer_identities` nối hồ sơ khách đa kênh bằng **Chỉ mục mù `HMAC-SHA256`**.<br>4. **Bộ lọc quy tắc sàn (`ChannelResponseFormatter` & `24h SLA Window`)**: Tự động gỡ link ngoại sàn khi trả lời sang Shopee/TikTok (chống khóa shop), chuyển thẻ `ProductCard` sang định dạng tương thích từng nền tảng, hiển thị logo kênh + đồng hồ đếm ngược cửa sổ phản hồi `24h` trên `ChatbotSessionsTab.tsx`. | **Đợt `v9.1` (Ưu tiên 1)**<br>`0 MB VRAM`<br>In-process `:4000`/`:4010` |
| **`UPG-02`** | **Giám Định Thị Giác Ảnh Báo Hàng Lỗi Đổi Trả (`DAMAGE_PROOF`: Quét Cắt Ghép `ELA` + Đối Chiếu Màu `CIELAB` Với Mẫu SKU Đã Mua + Tham Mưu Bồi Hoàn Tối Ưu Lãi Gộp)** | Mở rộng luồng `DAMAGE_PROOF` sẵn có trong `services/ai-tryon/app/services/receipt_forensics.py` (`100% CPU OpenCV`):<br>1. Phân tích **Error Level Analysis (ELA)** phát hiện ảnh cắt ghép vết rách/vết bẩn nhân tạo hoặc ảnh lấy từ Internet.<br>2. So khớp khoảng cách màu `CIELAB Delta-E` và đặc trưng hình ảnh giữa ảnh khách khiếu nại với **ảnh gốc của đúng SKU trong đơn hàng đã giao** (cảnh báo ngay nếu khách gửi ảnh khác mẫu đã mua).<br>3. Tác tử AI tự tính toán chi phí logistics thu hồi 2 chiều so với giá vốn `Moving WAC` để tham mưu 2 phương án `HITL`: *(A) Tặng Voucher giữ hàng tối ưu biên lãi* hoặc *(B) Thu hồi đổi mới 1-1 & hạch toán vào kho hàng lỗi `QUARANTINE`*. | **Đợt `v9.2` (Ưu tiên 2)**<br>`0 MB VRAM`<br>CPU OpenCV `< 350 ms` |
| **`UPG-03`** | **Radar Phát Hiện Cụm Gian Lận Hậu Mãi Ẩn Danh (`Blind Index + pHash Fraud Ring Graph`) & Xuất Hồ Sơ Pháp Chứng Niêm Phong `SHA-256` (PDF/QR)** | Tận dụng trực tiếp `HMAC-SHA256 Blind Index`, `pHash` và `SHA-256 Hash Chain` đã hoàn thiện:<br>1. **Đồ thị liên kết ẩn danh**: Phát hiện nhiều tài khoản khác nhau trên Web / Shopee / TikTok / Zalo dùng chung số tài khoản nhận hoàn tiền hoặc gửi lại biến thể cùng một biên lai (`Hamming Distance <= 6` trên `pHash`) mà không cần giải mã PII gốc, bật cảnh báo `🕸️ Cụm liên kết nghi vấn` trên bàn trực.<br>2. **Nút `[⚖️ Xuất Hồ Sơ Pháp Chứng PDF/QR]`**: Đóng gói lịch sử chat, biên bản giám định ảnh, trạng thái vận đơn và chữ ký chuỗi băm `HMAC-SHA256` thành biên bản pháp chứng chống khiếu nại ngược (`Chargeback` / Tranh chấp sàn). | **Đợt `v9.3` (Ưu tiên 3)**<br>`0 MB VRAM`<br>SQL + CPU `< 80 ms` |
| **`UPG-04`** | **Nhiệt Kế Cảm Xúc Tiếng Việt Theo Lượt Chat (`Sentiment Trajectory`) & Huấn Luyện Hạ Nhiệt Tự Động Trên `@TryVibe AI Whisper`** | Bộ chấm điểm vận tốc bức xúc theo từng lượt tin nhắn (`Turn-by-Turn Frustration Velocity`) chạy trên CPU (`< 10 ms`):<br>1. Tự động gắn nhãn `🔥 Nguy cơ leo thang` và đẩy phiên khách đang nóng giận từ mọi kênh (Web/Zalo/FB/Shopee/TikTok) lên đầu hàng đợi `Cần xử lý`.<br>2. Điều chỉnh lời gợi ý của `@TryVibe AI Whisper` sang kịch bản đồng cảm – hạ nhiệt, đồng thời kết hợp chỉ số `LTV` của khách và chốt chặn `Margin Guard >= 15%` để đề xuất kèm mã Voucher xin lỗi chờ nhân viên duyệt 1 chạm. | **Đợt `v9.4` (Bổ trợ NLP)**<br>`0 MB VRAM`<br>CPU `< 10 ms` |

### 7.3. Ma Trận 6 Điểm Nghẽn Thực Chiến Khi Triển Khai Đa Sàn & Phương Pháp Hóa Giải Cấp Kiến Trúc (`BN-01 → BN-06`)

Khi mở rộng từ một cổng Web đơn lẻ sang 5 kênh đồng thời trên cấu hình **`24 GB System RAM · RTX 3050 Ti 4 GB VRAM`**, toàn bộ **6 điểm nghẽn giao thức, phần cứng và vật lý thị giác** dưới đây bắt buộc được khóa bằng cơ chế kỹ thuật tường minh (không được bỏ sót bất kỳ chốt chặn nào khi lập trình):

| Mã Chốt Chặn | Điểm Nghẽn Thực Tế Khi Chạy Thương Mại Đa Sàn | Phương Pháp Giải Quyết Cấp Thuật Toán & Kiến Trúc | Chỉ Số SLA Cam Kết |
| :-: | :--- | :--- | :-: |
| **`BN-01`** | **Timeout cứng `3–5 giây` của Webhook Sàn** (Shopee / TikTok / Zalo / Meta tự bắn lặp `3–5` lần và khóa Webhook nếu chờ OCR `2,59s` + LLM `4s` đồng bộ) | **Kiến trúc `ACK-First` + `Idempotent Dedup` + `Outbound Retry`**: Xác thực chữ ký HMAC trên `req.rawBody` → ghi `SET omni:dedup:{platform}:{eventId} 1 NX EX 86400` trên Redis → đẩy vào hàng đợi bất đồng bộ in-process và **trả `HTTP 200 OK` ngay lập tức**; phản hồi AI/CSKH gửi ngược qua Outbound API của sàn kèm `Exponential Backoff (1s/3s/9s)`. | `Webhook ACK < 50 ms`<br>`0%` trả lời trùng |
| **`BN-02`** | **Khách Việt Nam nhắn dồn `4–5` dòng ngắn liên tiếp** trên Zalo / Messenger / Shopee gây gọi AI chồng chéo 4 lần và xung đột thứ tự chuỗi băm `SHA-256` | **`Redis Sliding Window Coalescer (1.800 ms)` + `Per-Session Hash-Chain Mutex`**: Gom các câu ngắn khách gõ liên tiếp trong cửa sổ trượt `1,8s` (trần tối đa `maxWait = 5,0s`) thành **1 lượt ngữ cảnh hoàn chỉnh duy nhất**; khóa tuần tự theo `sessionId` trước khi cấp `seq_no` và tính `prev_integrity_hash -> integrity_hash`. | Gom mượt `3–5` câu rời<br>`100%` toàn vẹn `SHA-256` |
| **`BN-03`** | **Đỉnh tải Livestream / Flash Sale** (`30–60` khách nhắn cùng lúc) làm nghẽn hàng đợi `Ollama 4 GB VRAM` và nhân CPU `RapidOCR` | **Phễu Phân Tải 3 Tầng**: (1) `Tier-0 + Semantic LRU RAM Cache` hấp thụ `75–80%` câu hỏi lặp trên `24 GB RAM` (`0%` GPU); (2) Đặt chung dưới `_CPU_FORENSICS_SEMAPHORE = asyncio.Semaphore(2)` tại `:4009` bảo vệ Event Loop Node.js; (3) `Queue Depth Backpressure` khi `activeOllamaStreams > 6` tự phản hồi giữ chỗ / đẩy sang nhân viên trực tuyến (giữ mặc định `100% Local AI 0₫`). | `< 30 ms` cho câu hỏi Cache/Tier-0<br>`0` treo UI/BFF |
| **`BN-04`** | **Ảnh hàng lỗi gửi qua Zalo / FB bị nén lại mất EXIF & sai màu vải** do khách chụp dưới đèn ngủ vàng `2700K` (dễ báo giả cắt ghép hoặc báo sai mẫu áo) | **`Shades-of-Gray Color Constancy (p=6)` + `Localized High-Pass Seam ELA (HITL)`**: Khử ám màu nguồn sáng môi trường + tách nền vùng áo trước khi tính `CIELAB Chroma Delta-E (0,25·ΔL + Δa + Δb)` với ảnh SKU chuẩn; chỉ đo tỷ số phương sai cục bộ `99th-patch / median` để bắt vết cắt dán thật và **luôn gắn cờ tham mưu `HITL`**, cấm AI tự kết tội khách oan. | Miễn nhiễm đèn vàng `2700K`<br>`0%` tự từ chối oan |
| **`BN-05`** | **Đứt gãy mã đơn sàn (`Shopee/TikTok Order SN`)** chưa có trong `order_db` & **link ảnh CDN ngoài hết hạn `403`** sau `15–60 phút` | **`Just-in-Time External Order Mirror` + `One-Shot RAM-to-MinIO`**: Đồng bộ tức thời đơn sàn theo khóa duy nhất `(order_channel, external_order_sn)` kèm danh sách SKU/ảnh chuẩn về `order_db (:4006)`; tải ảnh CDN ngoài 1 lần qua whitelist chống SSRF vào RAM (`<= 5 MB`) → khử PII → lưu WebP nội bộ vào `atelier-private-tryon`. | Tra đơn xuyên 5 kênh<br>`0` ảnh gãy `403 Expired` |
| **`BN-06`** | **Nghẽn quét tuần tự `pHash` khi lượng ảnh lớn** trên PGlite/PG16 & nguy cơ làm phình hỏng file `storefront-stage9a-chat.controller.ts` (`6.809` dòng) | **`8-Band LSH GIN Index` + Cô Lập Mô-đun `apps/bff/src/omnichannel/`**: Cắt mã `phash_hex` (`64 bit`) thành 8 dải 8-bit `phash_lsh_bands TEXT[]` đánh chỉ mục `GIN` (theo Nguyên lý Chuồng bồ câu bắt buộc khớp `>= 1` dải khi `Hamming <= 7`), lọc ứng viên trong `< 2 ms`; tách toàn bộ code đa sàn sang thư mục riêng biệt. | Truy vấn cụm gian lận `< 5 ms`<br>`0` phình controller cũ |

---

### 7.4. Lộ Trình Triển Khai Tuần Tự 5 Giai Đoạn Hoàn Thiện Khép Kín (`STAGE-U1 → STAGE-U5`)

> [!IMPORTANT]
> **Kỷ luật triển khai chống bỏ sót:** Toàn bộ `4` cụm nâng cấp (`UPG-01 → UPG-04`) và `6` cơ chế chống nghẽn (`BN-01 → BN-06`) được chia thành **5 Giai đoạn tuần tự có cổng kiểm định độc lập**. Chỉ khi Giai đoạn trước đạt `100%` tiêu chí nghiệm thu (`DoD`) và `pnpm typecheck` xanh toàn repo mới chuyển sang Giai đoạn kế tiếp.

```mermaid
flowchart LR
    U1["GIAI ĐOẠN 1 (STAGE-U1)\nHợp đồng Đa kênh, Schema LSH GIN,\nĐịnh danh Mù & Mirror Đơn Sàn"] --> U2["GIAI ĐOẠN 2 (STAGE-U2)\nCổng BFF ACK-First <50ms,\nGom tin 1.8s, Luật Sàn & Cảm xúc NLP"]
    U2 --> U3["GIAI ĐOẠN 3 (STAGE-U3)\nGiám định Ảnh Hàng Lỗi DAMAGE_PROOF\nCân bằng trắng CIELAB & Seam ELA"]
    U3 --> U4["GIAI ĐOẠN 4 (STAGE-U4)\nRadar Cụm Gian Lận Xuyên Sàn <5ms\n& Hồ sơ Pháp chứng QR SHA-256"]
    U4 --> U5["GIAI ĐOẠN 5 (STAGE-U5)\nBàn trực Đa kênh :3001, Trạm Mô phỏng\n4 Sàn Sống & Tổng Kiểm định 6/6 Cổng"]
```

#### Giai Đoạn 1 (`STAGE-U1`) — Nền Móng Hợp Đồng Đa Kênh, Schema LSH `pHash` 8 Dải & Đồng Bộ Đơn Hàng Đa Sàn — ✅ ĐÃ HOÀN TẤT & KIỂM ĐỊNH XANH (22/12/2026)
- **Hạng mục phủ kín:** `UPG-01 (Phần dữ liệu)` + `UPG-03 (Phần chỉ mục LSH)` + `BN-05 (Mirror đơn sàn)` + `BN-06 (GIN Index)`.
- **Tệp thực thi bắt buộc:**
  1. `packages/contracts/src/omnichannel-cskh.ts` *(Mới)* & `packages/contracts/src/chatbot-sessions.ts` + `index.ts`: Khai báo đầy đủ Zod schemas cho 5 nền tảng (`WEB_STOREFRONT`, `TIKTOK_SHOP`, `SHOPEE_SHOP`, `ZALO_OA`, `FACEBOOK_MESSENGER`), sự kiện chuẩn hóa `NormalizedInboundChannelEvent`, báo cáo giám định hàng lỗi `DamageProofForensicsReport`, cảnh báo cụm gian lận `FraudRingClusterAlert`, hồ sơ pháp chứng `SignedDisputeDossier` và quỹ đạo cảm xúc `FrustrationTrajectory`.
  2. `apps/mcp-copilot/src/db/schema.sql`: Migration idempotent mở rộng `chat_sessions` (`source_platform`, `external_thread_id`, `external_order_sn`, `reply_window_expires_at`, `frustration_score`, `frustration_level`, `fraud_cluster_risk`), tạo bảng `channel_customer_identities` (liên kết định danh khách xuyên sàn qua `HMAC-SHA256 Blind Index`), và thêm cột `phash_lsh_bands TEXT[]` kèm `GIN Index` trên `chat_receipt_attachments`.
  3. `services/order-rma/src/db/schema.sql` & `services/order-rma/src/orders/*`: Thêm cột `external_order_sn` + Unique Index `(order_channel, external_order_sn)`, mở API nội bộ `POST /internal/orders/mirror-external` và nâng cấp tìm kiếm đơn hàng/khách hàng hỗ trợ mã đơn Shopee/TikTok cho cả AI lẫn `@TryVibe AI Whisper`.
- **Cổng nghiệm thu Giai đoạn 1:** `pnpm --filter @atelier/contracts test`, `pnpm --filter @atelier/order-rma test`, `pnpm verify:db` và `pnpm typecheck` đạt `0` lỗi.
- **Bằng chứng kiểm định độc lập (`22/12/2026`):** `pnpm typecheck` (`27/27`), `pnpm lint` (`28/28`), `pnpm test` (`25/25` tasks — `@atelier/contracts` `171/171`, `@atelier/order-rma` `43/43`, `@atelier/mcp-copilot` `144/144`, `@atelier/bff` `269/269`), `pnpm eval:ai` (`62/62` `100%`) & `pnpm verify:all` (`6/6` cổng XANH, `148` bảng PGlite x2 idempotent).

#### Giai Đoạn 2 (`STAGE-U2`) — Bộ Lọc Luật Sàn, Nhiệt Kế Cảm Xúc NLP & Cổng BFF Đa Kênh `ACK-First` + Gom Tin Trượt `1,8s` — ✅ ĐÃ HOÀN TẤT & KIỂM ĐỊNH XANH (22/12/2026)
- **Hạng mục phủ kín:** `UPG-01 (Adapters & Formatter)` + `UPG-04 (Nhiệt kế cảm xúc & Hạ nhiệt Whisper)` + `BN-01` + `BN-02` + `BN-03 (Phân tải & Backpressure)` + `BN-05 (Thu nạp ảnh CDN 1 lần)` + `BN-06 (Tách mô-đun BFF)`.
- **Tệp thực thi bắt buộc:**
  1. `packages/ai-harness/src/layer6-guardrails/channel-response-formatter.ts` *(Mới)*: Hậu kiểm `PlatformPolicyGuard` tự động gỡ sạch link ngoài/SĐT cấm khi gửi sang `SHOPEE_SHOP` & `TIKTOK_SHOP`, chuyển thẻ `ProductCard` thành văn bản SKU chuẩn sàn và kiểm tra hạn cửa sổ phản hồi `24h SLA`.
  2. `packages/ai-harness/src/layer6-guardrails/frustration-velocity.ts` *(Mới)* & tích hợp vào `apps/mcp-copilot`: Tính điểm vận tốc bức xúc tiếng Việt theo lượt (`< 3 ms` CPU), tự nâng độ ưu tiên `🔥 HIGH_ESCALATION_RISK` đẩy lên đầu hàng đợi `Cần xử lý` và bơm hướng dẫn giọng điệu đồng cảm + đề xuất Voucher xin lỗi (`Margin Guard >= 15%`) vào `@TryVibe AI Whisper`.
  3. `apps/bff/src/omnichannel/*` *(Mô-đun mới độc lập hoàn toàn với controller `6.809` dòng)*:
     - `omnichannel-webhooks.controller.ts`: Nhận Webhook 4 sàn (`X-Hub-Signature-256` Meta, `mac` Zalo, HMAC Shopee/TikTok) + `Redis SET NX` chống lặp `event_id` + trả `200 OK` trong `< 50 ms`; kèm API `POST /api/v1/admin/omnichannel/sandbox/simulate-inbound`.
     - `inbound-coalescer.service.ts`: Gom 3–5 tin nhắn ngắn liên tiếp trong cửa sổ trượt `1.800 ms` (`maxWait = 5.000 ms`), giữ `Per-Session Mutex` bảo vệ chuỗi băm `SHA-256`, tải ảnh CDN ngoài qua whitelist chống SSRF vào RAM → khử PII → lưu MinIO `atelier-private-tryon`.
     - `outbound-delivery.service.ts`: Hàng đợi gửi tin ra sàn có `Exponential Backoff (1s/3s/9s)` và `Queue Depth Backpressure` bảo vệ trần `4 GB VRAM`.
- **Cổng nghiệm thu Giai đoạn 2:** Unit & Integration test chứng minh `ACK < 50 ms`, bắn lặp 5 lần cùng `event_id` chỉ xử lý 1 lần, bắn dồn 4 câu ngắn trong 1 giây gộp thành đúng 1 lượt AI không đứt chuỗi băm `SHA-256`, và `0%` lọt link ngoài sang Shopee/TikTok.
- **Bằng chứng kiểm định độc lập (`22/12/2026`):** `pnpm typecheck` (`27/27`), `pnpm lint` (`28/28`), `pnpm test` (`25/25` tasks — `@atelier/ai-harness` `116/116`, `@atelier/bff` `277/277`, `@atelier/mcp-copilot` `148/148`), `pnpm eval:ai` (`62/62` `100%`) & `pnpm verify:all` (`6/6` cổng XANH, `0` dòng chạm `storefront-stage9a-chat.controller.ts`).

#### Giai Đoạn 3 (`STAGE-U3`) — Giám Định Thị Giác Ảnh Hàng Lỗi `DAMAGE_PROOF` Cân Bằng Trắng & Tham Mưu Bồi Hoàn Tối Ưu Lãi Gộp — ✅ ĐÃ HOÀN TẤT & KIỂM ĐỊNH XANH (22/12/2026)
- **Hạng mục phủ kín:** `UPG-02 (Trọn vẹn)` + `BN-03 (Semaphore CPU = 2)` + `BN-04 (Khử đèn vàng & Ảnh nén MXH)`.
- **Tệp thực thi bắt buộc:**
  1. `services/ai-tryon/app/services/damage_proof_forensics.py` *(Mới)* & `services/ai-tryon/app/api/forensics_internal.py`:
     - Đặt dưới `_CPU_FORENSICS_SEMAPHORE = asyncio.Semaphore(2)` (`0 MB GPU VRAM`).
     - Chuẩn hóa cân bằng trắng **Shades-of-Gray ($p=6$)** + tách vùng trang phục trung tâm → đo `CIELAB Chroma Delta-E` đối chiếu ảnh gốc của đúng mã SKU trong đơn khách mua (cảnh báo nếu gửi ảnh khác màu/mẫu đã mua, nhưng không báo sai dưới ánh đèn vàng `2700K`).
     - Phân tích `Localized High-Pass Seam ELA` phát hiện vùng cắt dán vết rách/bẩn cục bộ trên ảnh đã qua nén Zalo/Messenger (chỉ gắn cờ tham mưu `HITL`).
  2. Nối kết quả sang `apps/bff` & `apps/mcp-copilot`: Tự động đối chiếu giá vốn `Moving WAC` (che Layer-5 với CSKH thường) và phí ship hoàn 2 chiều để sinh 2 phương án tham mưu `HITL` (*Tặng Voucher giữ hàng* vs *Đổi mới 1-1 & chuyển tồn kho lỗi sang `QUARANTINE`*).
- **Cổng nghiệm thu Giai đoạn 3:** `pytest services/ai-tryon/tests/test_damage_proof_forensics.py -W error -v` PASS `100%` trên cả mẫu áo Kem chụp dưới ánh sáng vàng, mẫu gửi sai màu áo và mẫu cắt dán vết rách cục bộ.
- **Bằng chứng kiểm định độc lập (`22/12/2026`):** `pytest test_damage_proof_forensics.py test_receipt_forensics.py -W error` (`36/36` PASS — `6/6` `DAMAGE_PROOF` + `30/30` `receipt_forensics`, `0` cảnh báo, `0 MB VRAM`), `@atelier/bff` (`277/277`), `@atelier/mcp-copilot` (`148/148`, `0%` lộ `WAC/COGS`) & `pnpm verify:all` (`6/6` cổng XANH).

#### Giai Đoạn 4 (`STAGE-U4`) — Đồ Thị Radar Cụm Gian Lận Xuyên Sàn `< 5 ms` & Hồ Sơ Pháp Chứng Niêm Phong `SHA-256` (PDF/QR) — ✅ ĐÃ HOÀN TẤT & KIỂM ĐỊNH XANH (22/12/2026)
- **Hạng mục phủ kín:** `UPG-03 (Trọn vẹn)` + `BN-06 (Truy vấn LSH GIN < 5 ms)`.
- **Tệp thực thi bắt buộc:**
  1. `apps/mcp-copilot/src/fraud-ring-and-dossier.service.ts` *(Mới)* & `chatbot-routes.ts`:
     - Hàm tách 8 dải LSH `computePhashLshBands(phashHex)` + truy vấn `GIN` kết hợp `phash_lsh_bands && $bands` (`Hamming <= 6`) và `session_blind_hashes && $accountHashes` phát hiện cụm tài khoản khác nhau xuyên các sàn (`Shopee ↔ Zalo ↔ TikTok ↔ Web`) dùng chung tài khoản nhận hoàn tiền hoặc tái sử dụng ảnh chứng từ/ảnh hàng lỗi mà **không cần giải mã PII gốc**.
     - Trình kết xuất **Hồ sơ Pháp chứng Tranh chấp (`SignedDisputeDossier`)**: gom lịch sử hội thoại đã lọc PII, biên bản giám định ảnh (`pHash`, `EXIF`, `CIELAB/ELA`, chênh lệch tiền ERP), trạng thái vận đơn, chuỗi chữ ký liên kết `HMAC-SHA256` từ tin `#1..#N` và mã QR xác thực độc lập.
  2. Mở BFF Admin Endpoints `GET /api/v1/admin/chatbot/sessions/:id/fraud-cluster` và `POST /api/v1/admin/chatbot/sessions/:id/dispute-dossier` (ghi vết `audit_logs`).
- **Cổng nghiệm thu Giai đoạn 4:** Integration test xác nhận phát hiện chính xác cụm gian lận xuyên 2 sàn khác nhau trong `< 5 ms` và kiểm chứng chữ ký `HMAC-SHA256` trên Hồ sơ Pháp chứng phát hiện ngay nếu 1 ký tự bị thay đổi.
- **Bằng chứng kiểm định độc lập (`22/12/2026`):** `queryLatencyMs = 0.003 ms` (`<< 5 ms` warm LSH GIN Shopee ↔ Zalo), `pnpm typecheck` (`27/27`), `pnpm lint` (`28/28`), `pnpm test` (`25/25` tasks — `@atelier/mcp-copilot` `152/152`, `@atelier/bff` `282/282`, `@atelier/admin-portal` `107/107`, `0%` lộ `INTERNAL_WHISPER` / `WAC`), `pnpm eval:ai` (`62/62` `100%`) & `pnpm verify:all` (`6/6` cổng XANH, `149` bảng PGlite x2 idempotent).

#### Giai Đoạn 5 (`STAGE-U5`) — Bàn Trực CSKH Đa Kênh Hợp Nhất, Trạm Mô Phỏng Đa Sàn Trên `:3001` & Tổng Nghiệm Thu Toàn Hệ Thống — ✅ ĐÃ HOÀN TẤT & KIỂM ĐỊNH XANH (22/12/2026)
- **Hạng mục phủ kín:** `UPG-01 (Giao diện Bàn trực & Sandbox)` + Hợp nhất hiển thị `UPG-02 / UPG-03 / UPG-04` + Tuân thủ chuẩn phân trang `PaginationBar`.
- **Tệp thực thi bắt buộc:**
  1. `apps/admin-portal/src/components/tabs/ChatbotSessionsTab.tsx`, `ChatbotSessionListPanel.tsx`, `ChatbotTranscriptInspector.tsx`:
     - Thanh chip lọc kênh (`Tất cả kênh | Website | TikTok Shop | Shopee | Zalo OA | Messenger`) kèm reset `page = 1` an toàn trên `usePagination` + `PaginationBar`.
     - Huy hiệu nhận diện sàn, đồng hồ đếm ngược **`SLA 24h`**, chỉ báo nhiệt độ cảm xúc **`🔥 Nguy cơ leo thang`**, thẻ kết quả **Giám định ảnh hàng lỗi SKU (`CIELAB + ELA`)**, thẻ cảnh báo **`🕸️ Cụm liên kết nghi vấn xuyên sàn`** và nút **`[⚖️ Xuất Hồ Sơ Pháp Chứng QR]`** (xem Modal bản in A4 sắc nét & tải PDF/JSON).
  2. `apps/admin-portal/src/components/tabs/chatbot/OmnichannelSandboxDrawer.tsx` *(Mới)*:
     - Trạm **Mô phỏng Khách Đa Sàn Sống Động** ngay trên `:3001` với 4 kịch bản 1 chạm (*Khách Shopee nhắn dồn 4 câu hỏi size & gài xin link ngoài*, *Khách TikTok Shop gửi ảnh áo lỗi dưới đèn vàng*, *Khách Zalo OA tái sử dụng biên lai cắt góc từ đơn Shopee*, *Khách Messenger bức xúc giục giao đơn trễ*) bắn trực tiếp qua cổng HMAC Webhook thật.
- **Cổng nghiệm thu Giai đoạn 5 (Chốt hoàn tất toàn lộ trình):** Vượt qua `100%` **18 dòng kiểm soát ở Mục 7.5** và xanh toàn bộ `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pytest`, `pnpm eval:ai (62/62)` và `pnpm verify:all (6/6)`.
- **Bằng chứng kiểm định độc lập (`22/12/2026`):** Live HTTP E2E `stage-u5-omnichannel-e2e.spec.ts` (`4/4` kịch bản 4 sàn ký HMAC thật), `pytest` (`36/36`), `pnpm typecheck` (`27/27`), `pnpm lint` (`28/28`), `pnpm test` (`25/25` tasks — `@atelier/bff` `286/286`, `@atelier/mcp-copilot` `152/152`, `@atelier/admin-portal` `114/114` trên `27` suites), `pnpm eval:ai` (`62/62` `100%`) & `pnpm verify:all` (`6/6` cổng XANH, đủ `18/18` `CHK-01..CHK-18` đạt `100%`).

---

### 7.5. Bảng Kiểm Soát Nghiệm Thu Chống Bỏ Sót 18 Chức Năng & Chốt Chặn (Đủ 6 Lớp / Hạng Mục)

> [!NOTE]
> Bảng dưới đây là **Danh sách Kiểm tra Bắt buộc (Master Anti-Omission Checklist)**. Một hạng mục chỉ được phép đổi sang **`✅ HOÀN TẤT`** khi đã kiểm chứng đủ **6 lớp**: *(1) SQL Schema · (2) Zod Contracts · (3) Core/AI Engine · (4) BFF Security/Guard · (5) UI `:3001`/`:3000` · (6) Automated Test PASS*.

| Mã Kiểm Soát | Tên Chức Năng / Chốt Chặn Điểm Nghẽn Cụ Thể | Nguồn Yêu Cầu | Giai Đoạn | Đủ 6 Lớp Kiểm Chứng Bắt Buộc | Trạng Thái |
| :-: | :--- | :-: | :-: | :--- | :-: |
| **`CHK-01`** | Hợp đồng dữ liệu 5 kênh (`Web`, `TikTok`, `Shopee`, `Zalo`, `FB`) & `source_platform` tương thích ngược `100%` | `UPG-01` | `STAGE-U1` | Schema `chat_sessions` + Zod `OmnichannelPlatform` + Unit Test | **✅ HOÀN TẤT (U1)** |
| **`CHK-02`** | Liên kết định danh khách hàng xuyên sàn ẩn danh bằng `HMAC-SHA256 Blind Index` (`channel_customer_identities`) | `UPG-01` | `STAGE-U1` | Bảng + GIN Index + Service nối hồ sơ Zero-PII + Test | **✅ HOÀN TẤT (U1)** |
| **`CHK-03`** | Đồng bộ tức thời đơn hàng sàn (`(order_channel, external_order_sn)`) vào `order_db` & tra cứu trong `@TryVibe AI` | `UPG-01` · `BN-05` | `STAGE-U1` | Schema `orders` + `/internal/orders/mirror-external` + Whisper Lookup Test | **✅ HOÀN TẤT (U1)** |
| **`CHK-04`** | Chỉ mục `8-Band LSH GIN Index` (`phash_lsh_bands TEXT[]`) trên `chat_receipt_attachments` | `UPG-03` · `BN-06` | `STAGE-U1` | DDL `GIN` chạy sạch trên cả PGlite & PG16 + LSH Banding Helper Test | **✅ HOÀN TẤT (U1)** |
| **`CHK-05`** | Cổng Webhook 4 sàn xác thực chữ ký HMAC thật (`Meta`, `Zalo`, `Shopee`, `TikTok`) tách riêng tại `apps/bff/src/omnichannel/` | `UPG-01` · `BN-06` | `STAGE-U2` | `timingSafeEqual` trên `rawBody` + Chặn `401` chữ ký giả + `0` sửa controller cũ | **✅ HOÀN TẤT (U2)** |
| **`CHK-06`** | Phản hồi `ACK-First < 50 ms` + Khóa chống lặp `Redis SET NX (event_id)` + Hàng đợi gửi ra `Exponential Backoff` | `BN-01` | `STAGE-U2` | Dedup `24h` + In-process Async Worker sạch timer + Test bắn lặp 5 lần | **✅ HOÀN TẤT (U2)** |
| **`CHK-07`** | Bộ gom tin nhắn trượt `1.800 ms` (`maxWait 5s`) gộp 3–5 câu ngắn liên tiếp + `Per-Session Mutex` bảo vệ chuỗi băm `SHA-256` | `BN-02` | `STAGE-U2` | `InboundCoalescerService` + Khóa tuần tự `seq_no` + Test 4 tin dồn 1 giây | **✅ HOÀN TẤT (U2)** |
| **`CHK-08`** | Thu nạp ảnh CDN ngoài 1 lần qua whitelist chống SSRF vào RAM (`<= 5 MB`) → Khử PII 4 góc → Lưu WebP MinIO nội bộ | `UPG-01` · `BN-05` | `STAGE-U2` | Chặn IP nội bộ SSRF + `atelier-private-tryon` + `0` lưu link ngoài hết hạn | **✅ HOÀN TẤT (U2)** |
| **`CHK-09`** | Hậu kiểm `ChannelResponseFormatter`: lọc sạch link/SĐT cấm trên Shopee & TikTok, đổi `ProductCard` sang text SKU, kiểm `SLA 24h` | `UPG-01` | `STAGE-U2` | `PlatformPolicyGuard` + Cảnh báo quá hạn 24h + Unit Test 5 nền tảng | **✅ HOÀN TẤT (U2)** |
| **`CHK-10`** | Phễu chống nghẽn đỉnh tải Livestream (`Tier-0 / RAM Cache < 30 ms` + `Queue Depth Backpressure` giữ chuẩn `100% Local AI 0₫`) | `BN-03` | `STAGE-U2` | Giám sát `activeOllamaStreams` + Phản hồi giữ chỗ / chuyển ca + Load Test | **✅ HOÀN TẤT (U2)** |
| **`CHK-11`** | Nhiệt kế cảm xúc tiếng Việt theo lượt (`Frustration Velocity < 3 ms`), tự đẩy ưu tiên `🔥` & huấn luyện hạ nhiệt `@TryVibe AI Whisper` | `UPG-04` | `STAGE-U2` | `frustration-velocity.ts` + Gợi ý Voucher `Margin Guard >= 15%` + Test | **✅ HOÀN TẤT (U2)** |
| **`CHK-12`** | Giám định ảnh hàng lỗi `DAMAGE_PROOF`: Cân bằng trắng `Shades-of-Gray (p=6)` + Đối chiếu sắc độ `CIELAB` với ảnh SKU đã mua | `UPG-02` · `BN-04` | `STAGE-U3` | `damage_proof_forensics.py` (`Semaphore=2`, `0 MB VRAM`) + Test đèn vàng `2700K` | **✅ HOÀN TẤT (U3)** |
| **`CHK-13`** | Phát hiện biên cắt dán cục bộ `Localized High-Pass Seam ELA` chống báo giả trên ảnh nén Zalo/FB (chỉ gắn cờ `HITL`) | `UPG-02` · `BN-04` | `STAGE-U3` | Tỷ số `99th-patch / median` + `0%` tự khóa khách oan + Pytest ảnh nén MXH | **✅ HOÀN TẤT (U3)** |
| **`CHK-14`** | Tham mưu 2 phương án bồi hoàn hàng lỗi tối ưu lãi gộp (*Voucher giữ hàng* vs *Đổi 1-1 & kho lỗi `QUARANTINE`*, che `WAC` Layer-5) | `UPG-02` | `STAGE-U3` | Tính phí ship 2 chiều vs `Moving WAC` + `redactRestrictedFields()` + Test | **✅ HOÀN TẤT (U3)** |
| **`CHK-15`** | Đồ thị Radar phát hiện cụm gian lận ẩn danh xuyên sàn (`LSH GIN Hamming <= 6` + `Blind Index STK/SĐT`) trong `< 5 ms` | `UPG-03` · `BN-06` | `STAGE-U4` | `fraud-ring-and-dossier.service.ts` + Phát hiện trùng Shopee ↔ Zalo `< 5 ms` | **✅ HOÀN TẤT (U4)** |
| **`CHK-16`** | Xuất **Hồ sơ Pháp chứng Tranh chấp (`SignedDisputeDossier`)** niêm phong chuỗi băm `HMAC-SHA256` kèm mã QR kiểm định độc lập | `UPG-03` | `STAGE-U4` | API + Ghi `audit_logs` + Modal bản in A4 / Tải JSON-PDF + Test chống sửa đổi | **✅ HOÀN TẤT (U4)** |
| **`CHK-17`** | Giao diện Bàn trực Đa kênh trên `:3001`: bộ lọc 5 kênh (chuẩn `PaginationBar` reset `page=1`), huy hiệu sàn, `SLA 24h`, `🔥`, `🕸️`, `CIELAB/ELA` | `UPG-01..04` | `STAGE-U5` | `ChatbotSessionsTab.tsx` + `ChatbotTranscriptInspector.tsx` + UI Render Test | **✅ HOÀN TẤT (U5)** |
| **`CHK-18`** | Trạm **Mô phỏng Khách Đa Sàn Sống Động (`OmnichannelSandboxDrawer`)** trên `:3001` & Vượt toàn bộ `6/6` cổng `pnpm verify:all` | `UPG-01` | `STAGE-U5` | 4 kịch bản mô phỏng ký HMAC thật chạy E2E xanh + `eval:ai 62/62` + `verify:all` | **✅ HOÀN TẤT (U5)** |
