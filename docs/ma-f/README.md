# Hồ Sơ Tổng Kết & Nghiệm Thu Liên Thông Mã A → Mã B → Mã C → Mã D → Mã F (Mốc M4)

**Đồ án:** Website thời trang thông minh **TryVibe · Fashion Atelier (v9.0)**  
**Học phần:** MAN104 — Quản lý dự án CNTT · **Lớp:** 23DTHB2 · **GVHD:** ThS. Nguyễn Mạnh Hùng  
**Nhánh bàn giao:** `origin/Le_Bao` · **Phạm vi nghiệm thu:** Mốc M1 (Ngày 6), Mốc M2 (Ngày 10), Mốc M3 (Ngày 16) & **Mốc M4 (Ngày 20 / 25 ngày)** — Hoàn tất **100% Mã F (`11,40 trđ`, nâng tổng nghiệm thu nhóm TV1+TV2 lên `50,00 / 72,50 trđ BAC`; tổng liên thông A–F đạt `57,20 / 72,50 trđ` khi hợp nhất Mã E của TV3; giữ vững phí Cloud AI `0₫`)**

---

## Mục lục

- [1. Thông Tin Nhóm 3 và Tổng Quan EVM đến Mốc M4](#1-thông-tin-nhóm-3-và-tổng-quan-evm-đến-mốc-m4)
- [2. Lộ Trình 3 Đợt Bàn Giao Mã F Trên Nhánh Phát Triển](#2-lộ-trình-3-đợt-bàn-giao-mã-f-trên-nhánh-phát-triển)
- [3. Bảng Đối Chiếu 1–1 Hạng Mục Mã F Với Mã Nguồn Thực Tế](#3-bảng-đối-chiếu-11-hạng-mục-mã-f-với-mã-nguồn-thực-tế)
- [4. CI/CD GitHub Actions, Kiểm Thử Tải k6 và 4 Dashboard Grafana](#4-cicd-github-actions-kiểm-thử-tải-k6-và-4-dashboard-grafana)
- [5. Tổng Kết 5 Cổng Kiểm Chứng Offline và 605 Bài Kiểm Thử Tự Động](#5-tổng-kết-5-cổng-kiểm-chứng-offline-và-605-bài-kiểm-thử-tự-động)
- [6. Sơ Đồ Truy Vết Liên Thông Sang Mã G, H Cùng Xác Nhận Nghiệm Thu Mốc M4](#6-sơ-đồ-truy-vết-liên-thông-sang-mã-g-h-cùng-xác-nhận-nghiệm-thu-mốc-m4)

---

## 1. Thông Tin Nhóm 3 và Tổng Quan EVM đến Mốc M4

### 1.1. Phân công nhân sự Nhóm 3 (MAN104 · Lớp 23DTHB2)

| Mã TV | Họ và tên | MSSV | Vai trò & Trách nhiệm chính |
| :--- | :--- | :--- | :--- |
| **TV1** | **Quan Ngọc Như** | `2380601592` | Trưởng nhóm (PM), Khảo sát (Mã A), Phân tích yêu cầu (Mã B), Phối hợp Mã C/D/F, Chủ trì Kiểm thử UAT & Bàn giao (Mã G & H) |
| **TV2** | **Lê Bảo** | `2380600137` | **Chủ trì Mã C, Mã D & Mã F:** Kiến trúc BFF/CSDL/UI 2 cổng, 8 Microservices bán hàng, Tích hợp Realtime/Cache/Thanh toán/Thông báo, Observability, CI/CD & Kiểm thử tải k6 |
| **TV3** | **Huỳnh Anh Tuấn** | `2380602439` | Chủ trì Mã E (Gợi ý phối đồ thông minh, Tư vấn size, AI Thử đồ ảo CatVTON & Local Ollama) & Phối hợp tích hợp Mã F |

### 1.2. Tổng hợp EVM liên thông đến Mốc M4 (Ngày 20 / 25 ngày)

Theo [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) (`BAC = 72,50 trđ` + `2,50 trđ` dự phòng quản lý = `75,00 trđ`; `NPV = +75,98 trđ`; `ROI = 146,67%`; hoàn vốn `1,46 năm`), tính đến hết **Mốc M4 (Ngày 20 / 25 ngày)**, nhánh bàn giao `origin/Le_Bao` đã chốt **100% toàn bộ 3 hạng mục trọng tâm của TV2 (Mã C + Mã D + Mã F)** nối tiếp **Mã A + Mã B của TV1**:

| Mã WBS | Giai đoạn / Hạng mục bàn giao | Thời gian | Chủ trì (Phối hợp) | Ngân sách (trđ) | Trạng thái trên `origin/Le_Bao` | Mốc & Bằng chứng bàn giao |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| **Mã A** | Khảo sát & xác định phạm vi website TryVibe | N1–N3 (3 ngày) | **TV1** (PH: TV2, TV3) | `8,10` | **100%** | [ggform](../../ggform) · [BT01](../BT01_KhoiTaoDuAn_TamXuan_v2.docx) · [BT02](../BT/BT_Buoi1/BT02_ScopeBaseline_nhóm_3.doc) · [WBS](../BT/BT_Buoi1/WBS_nhóm_3.csv) |
| **Mã B** | Phân tích yêu cầu & chức năng (SRS, RBAC, xóa ảnh 15 phút) | N4–N6 (3 ngày) | **TV1** (PH: TV2, TV3) | `8,10` | **100%** | **Mốc M1 (Ngày 6)** · [SRS](../../DacTaNghiepVu_WebThoiTrang.docx) · [BT04](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) |
| **Mã C** | Thiết kế UI/UX Quiet Luxury, 10 CSDL PostgreSQL cô lập & BFF/Local AI 0₫ | N7–N10 (4 ngày) | **TV2** (PH: TV1, TV3) | `11,20` | **100%** | **Mốc M2 (Ngày 10)** · 4 đợt (`67ed86a`, `8144294`, `dcb5d07`, `eaeb4e8`) · [Hồ sơ Mã C](../ma-c/README.md) |
| **Mã D** | Lập trình website bán hàng TryVibe (Storefront, Admin Portal, Sào 3D, tài khoản, giỏ hàng, Flash Sale, thanh toán & RMA) | N11–N16 (6 ngày) | **TV2** (PH: TV1, TV3) | `11,20` | **100%** | **Mốc M3 (Ngày 16)** · 4 đợt (`89db2b8`, `79b41ec`, `661fbb2`, `aa5e2ae`) · [Hồ sơ Mã D](../ma-d/README.md) |
| **Mã E** | Phát triển gợi ý thời trang thông minh & thử đồ ảo cục bộ (CatVTON + Ollama) | N11–N16 (song song) | **TV3** (PH: TV2, TV1) | `7,20` | *Nhánh `Huynh_Anh_Tuan`* | Hợp đồng & hạ tầng nền AI 0₫ đã liên thông sẵn với Mã C & Mã F |
| **Mã F** | **Tích hợp Website bán hàng ↔ Gợi ý AI & Thử đồ ảo (BFF `:4000`, Socket.io realtime, Redis SHA-256 cache, thanh toán, thông báo & giám sát)** | **N17–N20 (4 ngày)** | **TV2** (PH: TV3, TV1) | **`11,40`** *(gồm `0,60` trđ CI/k6 & Zalo ZNS sandbox)* | **100%** | **Mốc M4 (Ngày 20)** · 3 đợt sạch (F1–F3) · [Phần 1](./01_TICH_HOP_BFF_REALTIME_VA_REDIS_SHA256.md) · [Phần 2](./02_TICH_HOP_THANH_TOAN_THONG_BAO_VA_GIAM_SAT.md) |
| **Tổng A+B+C+D+F** | **5/8 hạng mục đã chốt trên `origin/Le_Bao`** *(đạt `57,20 / 72,50 trđ` = `78,90%` BAC khi gộp Mã E)* | **N1–N20 (20/25 ngày)** | **TV1 + TV2 (+ TV3)** | **`50,00` (`57,20` kèm E)** | **100% Mã F** | **Mốc M4 Đạt · Phí Cloud AI = `0,00 trđ (0₫)`** |

---

## 2. Lộ Trình 3 Đợt Bàn Giao Mã F Trên Nhánh Phát Triển

Toàn bộ **Mã F** được chia thành **3 đợt bàn giao độc lập, sạch tuyệt đối** qua `git worktree` cô lập (bảo toàn 100% tài liệu nộp bài gốc của nhóm và `0` rò rỉ bí mật):

| Đợt | Commit (`origin/Le_Bao`) | Quy mô | Nội dung bàn giao trọng tâm | Kiểm chứng đạt chuẩn |
| :---: | :--- | :---: | :--- | :--- |
| **F1** | `9e517e6` — `Tích hợp Website bán hàng ↔ Gợi ý AI & Thử đồ ảo qua BFF :4000, Socket.io Realtime & Redis SHA-256 Cache` | `6 A` (`+5.035`) | 4 kịch bản kiểm chứng tích hợp live ([verify-p1-integration.mjs](../../scripts/verify-p1-integration.mjs), [verify-phase4.mjs](../../scripts/verify-phase4.mjs), [verify-self-hosted-vton.mjs](../../scripts/verify-self-hosted-vton.mjs), [verify-tryon-3d.mjs](../../scripts/verify-tryon-3d.mjs)), hồ sơ GPU RAM-only [docker-compose.video-gpu.yml](../../infra/docker/docker-compose.video-gpu.yml), đặc tả [Phần 1](./01_TICH_HOP_BFF_REALTIME_VA_REDIS_SHA256.md) | **11/11 PASS** (ESLint `0` lỗi, YAML, 19/19 links, 4 cổng offline) |
| **F2** | `f174503` — `Tích hợp Thanh toán đa cổng, Thông báo Email/Zalo ZNS & Giám sát Observability (4 Dashboard Grafana)` | `15 A` (`+5.709`) | 3 bộ E2E chuẩn hóa **2 cổng v9.0** ([verify-phase5.mjs](../../scripts/verify-phase5.mjs), [verify-stage9b-e2e.mjs](../../scripts/verify-stage9b-e2e.mjs), [stage9b-full-platform.mjs](../../e2e/stage9b-full-platform.mjs)), 11 tệp Observability (`OTel`, `Prometheus`, `Tempo`, `Loki`, **4 Dashboard Grafana / 32 panels**), đặc tả [Phần 2](./02_TICH_HOP_THANH_TOAN_THONG_BAO_VA_GIAM_SAT.md) | **13/13 PASS** (E2E dry-run 13 hành trình, ESLint `0` lỗi, 7 YAML + 4 JSON, 31/31 links, 4 cổng offline) |
| **F3** | Chốt nghiệm thu — `Công cụ CI/CD GitHub Actions, Kiểm thử tải k6, Cổng verify:ma-f & Nghiệm thu Mã F` | `5 A`, `2 M` | Quy trình CI/CD [.github/workflows/ci.yml](../../.github/workflows/ci.yml), bộ kiểm thử tải k6 [flash-sale.k6.js](../../tests/load/flash-sale.k6.js) & [tests/load/README.md](../../tests/load/README.md), cổng kiểm chứng offline [verify-integration-ma-f.mjs](../../scripts/verify-integration-ma-f.mjs) (`pnpm verify:ma-f`), hồ sơ [docs/ma-f/README.md](./README.md) & [README.md](../../README.md) | **5/5 cổng offline PASS** (`10/10`, `5/5`, `5/5`, `6/6`, `6/6`) · CI YAML hợp lệ · ESLint `0` lỗi · Git Safety `0` lỗi |

---

## 3. Bảng Đối Chiếu 1–1 Hạng Mục Mã F Với Mã Nguồn Thực Tế

| STT | Thành phần trong mô tả Mã F (BT04) | Năng lực tích hợp đã kiểm chứng | Đường dẫn tệp thực tế (nhánh `origin/Le_Bao`) |
| :-: | :--- | :--- | :--- |
| 1 | **Tích hợp Website bán hàng ↔ Gợi ý AI & Thử đồ ảo qua BFF `:4000`** | 31 controllers BFF Zero Direct DB, truyền JWT RS256 + `X-Internal-Secret` + `traceparent` sang `catalog-lookbook`, `cart-outfit`, `mcp-copilot` (`:4010` — 0 transactional DB, chặn Prompt Injection & ẩn giá vốn) và `ai-tryon` (`:4009` — fail-closed `self_hosted` `0₫`) | [app.module.ts](../../apps/bff/src/app.module.ts) · [storefront-stage9a-chat.controller.ts](../../apps/bff/src/storefront/storefront-stage9a-chat.controller.ts) · [storefront-commerce-tryon.controller.ts](../../apps/bff/src/storefront/storefront-commerce-tryon.controller.ts) · [admin-ops.controller.ts](../../apps/bff/src/admin/admin-ops.controller.ts) · [verify-p1-integration.mjs](../../scripts/verify-p1-integration.mjs) · [verify-tryon-3d.mjs](../../scripts/verify-tryon-3d.mjs) |
| 2 | **Socket.io Realtime & Dự phòng HTTP Polling** | Không gian tên `/realtime` + `@socket.io/redis-adapter`, cô lập phòng theo chủ sở hữu (`tryon:*`, `order:*`, `chat:*`, `admin:chat-queue`), bộ đệm phát lại **60 giây** (`atelier:ws:replay:*`), giới hạn luồng GPU `40s` và `tmpfs` RAM-only | [realtime.gateway.ts](../../apps/bff/src/realtime/realtime.gateway.ts) · [internal-realtime.controller.ts](../../apps/bff/src/realtime/internal-realtime.controller.ts) · [docker-compose.video-gpu.yml](../../infra/docker/docker-compose.video-gpu.yml) · [verify-phase4.mjs](../../scripts/verify-phase4.mjs) |
| 3 | **Redis SHA-256 Cache, Lua Quota & Tự Xóa Ảnh 15 Phút** | Khóa băm `tryon:v2:<sha256>` (`TTL = 900s`), trả `CACHE_HIT` (`< 1.000 ms`, `0₫`, `0` trừ quota), kịch bản Lua `ATELIER_LUA_QUOTA` / `ATELIER_LUA_QUOTA_REFUND` (`+1` hoàn lượt khi lỗi) và `TryOnAutoPurgeTask` quét xóa cứng DB + MinIO + Cache sau `900s` | [quota.py](../../services/ai-tryon/app/cache_quota/quota.py) · [auto_purge.py](../../services/ai-tryon/app/tasks/auto_purge.py) · [config.py](../../services/ai-tryon/app/config.py) · [verify-self-hosted-vton.mjs](../../scripts/verify-self-hosted-vton.mjs) |
| 4 | **Tích hợp Thanh toán đa cổng & Đổi trả RMA** | Webhook công khai bảo toàn `rawBody` + xác thực HMAC-SHA256 cho 4 cổng (`SePay/VietQR`, `VNPay`, `MoMo`, `PayOS`), chống lặp 100% (`processed_webhooks`), bảo vệ thanh toán trễ `LATE_PAYMENT_NEEDS_REFUND`, 2 chế độ RMA (`INSTANT_2WAY`, `STANDARD_QC`), hóa đơn TT78 bất biến | [public-webhooks.controller.ts](../../apps/bff/src/webhooks/public-webhooks.controller.ts) · [storefront-checkout.controller.ts](../../apps/bff/src/storefront/storefront-checkout.controller.ts) · [admin-phase5.controller.ts](../../apps/bff/src/admin/admin-phase5.controller.ts) · [verify-phase5.mjs](../../scripts/verify-phase5.mjs) · [stage9b-full-platform.mjs](../../e2e/stage9b-full-platform.mjs) |
| 5 | **Tích hợp Thông báo Email (SMTP/Mailpit) & Zalo ZNS Sandbox + DLQ** | Chuẩn hóa số điện thoại VN (`84xxxxxxxxx`), cache Zalo OA token trên Redis (`82.800s`), mặc định `LOCAL_SANDBOX_DRYRUN`, tự thử lại 3 lần (`400 → 1200 → 2400 ms`) và chuyển thư lỗi sang RabbitMQ DLQ không làm treo đơn hàng | [zalo-zns.client.ts](../../services/notify-review/src/notifications/zalo-zns.client.ts) · [notification.service.ts](../../services/notify-review/src/notifications/notification.service.ts) · [notify-dlq.service.ts](../../services/notify-review/src/notifications/notify-dlq.service.ts) |
| 6 | **Giám sát Observability (4 Dashboard Grafana), CI/CD & Kiểm thử tải k6** | 5 dịch vụ Observability nội bộ (chỉ lộ Grafana `:3005`, không mật khẩu mặc định, scrape 11 dịch vụ + RabbitMQ + OTel, 4 Dashboard / 32 panels), GitHub Actions 4 job tự động, k6 500–1.000 VU (`0%` oversell, `5xx < 0,1%`, `p95 < 500ms`) và cổng offline `pnpm verify:ma-f` | [docker-compose.observability.yml](../../infra/observability/docker-compose.observability.yml) · [prometheus.yml](../../infra/observability/prometheus.yml) · [ci.yml](../../.github/workflows/ci.yml) · [flash-sale.k6.js](../../tests/load/flash-sale.k6.js) · [verify-integration-ma-f.mjs](../../scripts/verify-integration-ma-f.mjs) |

---

## 4. CI/CD GitHub Actions, Kiểm Thử Tải k6 và 4 Dashboard Grafana

### 4.1. Đường ống CI/CD tự động ([.github/workflows/ci.yml](../../.github/workflows/ci.yml))
Kích hoạt tự động trên mỗi lần `push` / `pull_request` vào `main` và `Le_Bao` (cùng nút chạy thủ công `workflow_dispatch`) với **4 job song song**:

1. **`git-safety-and-scripts`:** Chạy `pnpm git:check-safe` (chặn tuyệt đối `.env`, khóa bí mật, tệp lớn) và kiểm tra 100% bộ lọc workspace cùng 6 script cổng gốc trong `package.json`.
2. **`monorepo-build-test-verify`:** Cài đặt `--frozen-lockfile`, biên dịch toàn bộ workspace (`pnpm turbo run build`), chạy `typecheck`, `lint`, `test` (392 TS tests), `test:oauth` (9 OAuth 2-Portal tests), `pnpm eval:ai`, chạy đủ **5 cổng offline (`verify:ui`, `verify:db`, `verify:arch`, `verify:ma-d`, `verify:ma-f`)** và `verify-stage9b-e2e.mjs --syntax-check`.
3. **`python-ai-tests`:** Chạy `pytest` chế độ CPU-only không gọi Cloud (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`) cho cả 3 dịch vụ `ai-tryon`, `ai-tryon-worker` và `ai-tryon-video-worker`.
4. **`docker-compose-validate`:** Nạp bộ secret giả lập tạm thời và kiểm chứng cú pháp cho 4 hồ sơ Compose (`docker-compose.prod.yml`, `--profile observability`, `docker-compose.video-gpu.yml`, `docker-compose.yml`).

### 4.2. Kiểm thử tải Flash Sale k6 ([tests/load/flash-sale.k6.js](../../tests/load/flash-sale.k6.js))
Mô phỏng **500–1.000 người dùng ảo (VUs)** đồng thời đặt mua **10 suất Flash Sale** qua `POST /bff/v1/storefront/orders`, khóa cứng 3 ngưỡng nghiệm thu (DoD):
- `atelier_flash_orders_created`: `count <= FLASH_STOCK` (**0% oversell**, 0 tồn âm)
- `atelier_flash_server_5xx_rate`: `rate < 0.001` (**< 0,1% lỗi 5xx**)
- `atelier_flash_checkout_latency_ms`: `p(95) < 500` (**độ trễ p95 < 500 ms**)

### 4.3. 4 Dashboard Grafana tự động nạp (32 biểu đồ)
1. [01-bff-http-slo.json](../../infra/observability/grafana/dashboards/01-bff-http-slo.json) — *BFF & Microservices HTTP SLO* (8 panels)
2. [02-inventory-commerce-oversell.json](../../infra/observability/grafana/dashboards/02-inventory-commerce-oversell.json) — *Inventory Anti-Oversell & Commerce* (8 panels)
3. [03-local-ai-ollama-vton.json](../../infra/observability/grafana/dashboards/03-local-ai-ollama-vton.json) — *Local AI (Ollama LLM & Self-Hosted VTON)* (8 panels)
4. [04-outbox-rabbitmq-dlq.json](../../infra/observability/grafana/dashboards/04-outbox-rabbitmq-dlq.json) — *Outbox Relay, RabbitMQ & DLQ* (8 panels)

---

## 5. Tổng Kết 5 Cổng Kiểm Chứng Offline và 605 Bài Kiểm Thử Tự Động

### 5.1. Ma trận kiểm chứng toàn hệ thống (100% PASS)

| Hạng mục kiểm chứng | Lệnh thực thi chuẩn | Phạm vi xác minh | Kết quả |
| :--- | :--- | :--- | :---: |
| **Cổng An toàn Git & Bí mật** | `node scripts/check-git-safety.mjs` | Quét toàn bộ tệp visible, chặn `.env`, `.secrets/`, khóa RSA/TLS & tệp `>= 95 MB` | **PASS (0 lỗi)** |
| **Cổng 1 — UI/UX Quiet Luxury** | `pnpm verify:ui` | 7 token màu, 3 font NFC, 2 cổng `:3000/:3001`, 0 Cloud AI SDK, error boundaries | **10/10 PASS** |
| **Cổng 2 — 10 CSDL Cô lập** | `pnpm verify:db` | 10 DB cô lập, 144 bảng + Alembic `0004`, 10 role `svc_*`, PGlite idempotent x2 | **5/5 PASS** |
| **Cổng 3 — BFF & Local AI 0₫** | `pnpm verify:arch` | BFF Zero Direct DB, Nginx 2 cổng, Local AI fail-closed `0₫`, `900s` auto-purge, OTel/Pino | **5/5 PASS** |
| **Cổng 4 — Website Mã D** | `pnpm verify:ma-d` | Sào 3D, Admin 22 tab, 8 microservices, Flash Sale Lua/PG, Launcher 1 chạm, 14 WS | **6/6 PASS** |
| **Cổng 5 — Tích hợp Mã F** | `pnpm verify:ma-f` | 6 cổng nghiệm thu tích hợp tại [verify-integration-ma-f.mjs](../../scripts/verify-integration-ma-f.mjs) | **6/6 PASS** |
| **E2E Stage 9B Offline Dry-Run** | `node scripts/verify-stage9b-e2e.mjs --dry-run` | 13 hành trình 2 cổng v9.0, 7/7 tuyến BFF, 22/22 tệp UI, 0 `apps/partner-portal` | **PASS (13/13)** |
| **Bộ kiểm thử tự động toàn dự án** | `vitest run` + `test:oauth` + `pytest` | 392 TS (`14/14` WS) + 9 OAuth2 2-Portal + 204 Python AI Try-On | **605/605 PASS** |

### 5.2. Chuỗi lệnh kiểm chứng chuẩn (Windows PowerShell 5.1)

```powershell
# 1. Quét an toàn Git & chạy đủ 5 cổng kiểm chứng offline (Mã C + Mã D + Mã F)
node scripts/check-git-safety.mjs; pnpm verify:ui; pnpm verify:db; pnpm verify:arch; pnpm verify:ma-d; pnpm verify:ma-f

# 2. Xác minh E2E 2 cổng v9.0 chế độ offline dry-run
node scripts/verify-stage9b-e2e.mjs --dry-run

# 3. (Khi chạy live Docker stack) Kiểm thử tải Flash Sale k6 (preflight hoặc 500-1000 VU)
k6 run -e BFF_URL=http://127.0.0.1:4000 -e DRY_RUN_PREFLIGHT=true tests/load/flash-sale.k6.js
```

---

## 6. Sơ Đồ Truy Vết Liên Thông Sang Mã G, H Cùng Xác Nhận Nghiệm Thu Mốc M4

```mermaid
flowchart LR
    A["Mã A: Khảo sát & Phạm vi\n(N1-N3 · 8,10 trđ · TV1 · 100%)"]
    B["Mã B: SRS & BT04\n(N4-N6 · 8,10 trđ · TV1 · 100%)"]
    M1["Mốc M1 (N6)"]
    C["Mã C: UI/UX, 10 DB & BFF/AI 0đ\n(N7-N10 · 11,20 trđ · TV2 · 100%)"]
    M2["Mốc M2 (N10)"]
    D["Mã D: Website Bán Hàng 8 Services\n(N11-N16 · 11,20 trđ · TV2 · 100%)"]
    E["Mã E: Gợi Ý AI & CatVTON\n(N11-N16 · 7,20 trđ · TV3)"]
    M3["Mốc M3 (N16)"]
    F1["Đợt F1 (9e517e6)\nBFF :4000 · Socket.io · Redis SHA-256"]
    F2["Đợt F2 (f174503)\nThanh toán · ZNS DLQ · 4 Grafana"]
    F3["Đợt F3 (M4)\nCI/CD · k6 Load Test · verify:ma-f"]
    M4["Mốc M4 (N20): Chốt Nghiệm Thu Mã F\n(5 cổng offline PASS · 0đ Cloud AI)"]
    GH["Mã G & H: UAT, Tài Liệu & Bảo Vệ\n(N21-N25 · 15,30 trđ · TV1)"]

    A --> B --> M1 --> C --> M2
    M2 --> D --> M3
    M2 --> E --> M3
    M3 --> F1 --> F2 --> F3 --> M4 --> GH
```

### Checklist chốt nghiệm thu Mốc M4 (Ngày 20 / 25 ngày)

- [x] **Hoàn tất trọn vẹn 3 đợt bàn giao Mã F (`F1` `9e517e6` → `F2` `f174503` → `F3`):** Tích hợp Website ↔ Gợi ý AI & Thử đồ ảo qua BFF `:4000`, Socket.io Realtime, Redis SHA-256 Cache, Thanh toán đa cổng, Thông báo Email/Zalo ZNS DLQ, Observability 4 Dashboard Grafana, CI/CD GitHub Actions và kiểm thử tải k6.
- [x] **Giữ vững 100% bất biến kiến trúc v9.0:** Kiến trúc 2 cổng (`:3000` & `:3001`, 0 `apps/partner-portal`), 10 CSDL cô lập, Local AI `0₫` (`self_hosted`, tự xóa ảnh `900s`) và `0` rò rỉ bí mật `.env`.
- [x] **Vượt qua 5/5 cổng kiểm chứng offline + E2E dry-run + 605 tests:** `verify:ui` (`10/10`), `verify:db` (`5/5`), `verify:arch` (`5/5`), `verify:ma-d` (`6/6`), `verify:ma-f` (`6/6`), `verify-stage9b-e2e --dry-run` (`13/13`), CI YAML hợp lệ và `check-git-safety` (`0` lỗi).
- [x] **Sẵn sàng bàn giao chuyển pha sang Mã G & Mã H (TV1 — N21–N25):** Toàn bộ kịch bản kiểm thử tích hợp live, bộ E2E Playwright, bộ tải k6, CI/CD và 4 Dashboard Grafana đã sẵn sàng phục vụ nghiệm thu UAT và bảo vệ đồ án.

| Mốc nghiệm thu | Thời điểm | Phạm vi chốt bàn giao | Người chủ trì bàn giao | Trạng thái |
| :--- | :--- | :--- | :--- | :---: |
| **Mốc M1** | Cuối Ngày 6 | Hoàn tất **Mã A + Mã B** (`16,20 trđ`): Khảo sát, Phạm vi, WBS, SRS 2 cổng & BT04 | TV1 — Quan Ngọc Như (`2380601592`) | Đã nghiệm thu |
| **Mốc M2** | Cuối Ngày 10 | Hoàn tất **Mã C** (`11,20 trđ`): UI/UX Quiet Luxury, 10 CSDL cô lập, BFF `:4000` & Local AI 0₫ | TV2 — Lê Bảo (`2380600137`) | Đã nghiệm thu |
| **Mốc M3** | Cuối Ngày 16 | Hoàn tất **Mã D** (`11,20 trđ`): Toàn bộ website bán hàng (D1–D4), 605 tests & bộ khởi chạy 1 chạm | TV2 — Lê Bảo (`2380600137`) · PH: TV1, TV3 | Đã nghiệm thu |
| **Mốc M4** | Cuối Ngày 20 | Hoàn tất **Mã F** (`11,40 trđ`, lũy kế nhánh `origin/Le_Bao`: **`50,00 trđ`**; **`57,20 trđ`** khi gộp Mã E): Tích hợp toàn diện, Observability 4 Dashboard Grafana, CI/CD, k6 & `verify:ma-f` | TV2 — Lê Bảo (`2380600137`) · PH: TV3, TV1 | **Đã nghiệm thu** |

---

Quay lại trang chủ kho mã nguồn: [README.md](../../README.md) · Hồ sơ Mã D (Mốc M3): [docs/ma-d/README.md](../ma-d/README.md) · Hồ sơ Mã C (Mốc M2): [docs/ma-c/README.md](../ma-c/README.md) · Mẫu môi trường an toàn: [.env.example](../../.env.example)
