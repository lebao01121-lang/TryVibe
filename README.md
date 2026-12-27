# TryVibe · Fashion Atelier (v9.0)

**Website thời trang thông minh tích hợp Gợi ý phối đồ & Thử đồ ảo Local AI 0₫**  
Kiến trúc **2 Cổng thuần nhất** (Storefront `:3000` · Admin Portal `:3001`), **BFF Gateway `:4000` + Socket.io Realtime**, **8 NestJS Microservices (`:4001..:4008`)**, **10 CSDL PostgreSQL cô lập (144 bảng)**, hạ tầng **Local AI 100% tự lưu trữ** (Ollama `qwen3.5:4b` + CatVTON + Redis SHA-256 Cache + tự xóa ảnh sau 15 phút), hệ sinh thái **Observability (OTel · Prometheus · Tempo · Loki · 4 Dashboard Grafana)**, **CI/CD GitHub Actions** và **kiểm thử tải k6**.

> **Hồ sơ tổng kết & nghiệm thu liên thông Mã A → Mã B → Mã C → Mã D → Mã F (Mốc M4):** xem đầy đủ tại [docs/ma-f/README.md](docs/ma-f/README.md) · Hồ sơ Mã D (Mốc M3): [docs/ma-d/README.md](docs/ma-d/README.md) · Hồ sơ Mã C (Mốc M2): [docs/ma-c/README.md](docs/ma-c/README.md).

---

## 1. Thông tin Đồ án & Nhóm 3

- **Học phần:** MAN104 — Quản lý dự án CNTT · **Lớp:** 23DTHB2 · **GVHD:** ThS. Nguyễn Mạnh Hùng
- **Nhánh phát triển chính:** `origin/Le_Bao` · **Tiến độ nghiệm thu:** Mốc M1 (Ngày 6), Mốc M2 (Ngày 10), Mốc M3 (Ngày 16) & **Mốc M4 (Ngày 20 / 25 ngày)** — **Hoàn tất 100% Mã A + B + C + D + F (`50,00 / 72,50 trđ BAC` trên nhánh `origin/Le_Bao`; đạt `57,20 / 72,50 trđ` = `78,90%` BAC khi hợp nhất Mã E của TV3)**
- **Chỉ số hiệu quả tài chính (BT04):** `BAC = 72,50 trđ` (+ `2,50 trđ` dự phòng = `75,00 trđ`) · Phí Cloud AI = **`0,00 trđ (0₫)`** · `NPV = +75,98 trđ` · `ROI = 146,67%` · Hoàn vốn **`1,46 năm`**

| Mã TV | Họ và tên | MSSV | Phân công trọng tâm |
| :--- | :--- | :--- | :--- |
| **TV1** | **Quan Ngọc Như** | `2380601592` | Trưởng nhóm (PM), Khảo sát (Mã A), Phân tích yêu cầu (Mã B), Phối hợp Mã C/D/F, Kiểm thử UAT & Bàn giao (Mã G & H) |
| **TV2** | **Lê Bảo** | `2380600137` | **Chủ trì Mã C, Mã D & Mã F:** Website 2 cổng (`:3000`, `:3001`), 8 Microservices, BFF `:4000`, Socket.io Realtime, Redis SHA-256 Cache, Observability, CI/CD & k6 |
| **TV3** | **Huỳnh Anh Tuấn** | `2380602439` | Chủ trì Mã E (Gợi ý phối đồ Mix & Match, Tư vấn size, AI Thử đồ ảo CatVTON, Local AI Ollama) & Phối hợp Mã F |

---

## 2. Kiến trúc Tổng thể v9.0 (2 Cổng · 8 Microservices · 10 DB Cô lập · Local AI 0₫ · Observability)

```mermaid
flowchart LR
    SF["Storefront (:3000 · 22 tuyến Quiet Luxury · Sào 3D)"]
    ADM["Admin Portal (:3001 · 5 nhóm / 22 tab RBAC)"]
    NGX["Nginx Reverse Proxy (2 cổng · 2 SAN TLS)"]
    BFF["BFF Gateway (:4000 · 31 controllers · RS256/RBAC/2FA · Socket.io /realtime)"]
    MS["8 NestJS Microservices (:4001..:4008 · Auth, Catalog, Media, Inventory, Cart, Order/RMA, Payment, Notify)"]
    DB["10 CSDL PostgreSQL Cô lập (144 bảng · 3 MVs · 5 triggers · 10 role svc_*)"]
    MCP["MCP Copilot (:4010 · Read-only RAG · 0 transactional DB)"]
    OLL["Ollama Local LLM (qwen3.5:4b · 0₫ Cloud API)"]
    VTON["AI Try-On (:4009 / CatVTON :4019 / Video :4029 · Redis SHA-256 · Tự xóa 900s)"]
    OBS["Observability Stack (OTel · Prometheus · Tempo · Loki · Grafana :3005 · 4 Dashboards)"]

    SF --> NGX
    ADM --> NGX
    NGX --> BFF
    BFF --> MS
    MS --> DB
    BFF --> MCP
    BFF --> VTON
    MCP --> OLL
    BFF -.-> OBS
    MS -.-> OBS
    VTON -.-> OBS
```

### 2.1. Bản đồ cổng dịch vụ & trụ cột kiến trúc

| Thành phần | Cổng mạng | Vai trò & Cam kết kỹ thuật v9.0 |
| :--- | :--- | :--- |
| **Storefront** (`apps/storefront`) | `:3000` | Cổng mua sắm Quiet Luxury (22 tuyến), Sào đồ 3D (R3F + 3 GLSL), tư vấn size, thử đồ ảo, phân trang chuẩn |
| **Admin Portal** (`apps/admin-portal`) | `:3001` | Cổng quản trị OMS / POS / Thu mua B2B / Kho đa điểm / HĐĐT / BI (5 nhóm / 22 tab RBAC), Dark/Light mode |
| **BFF Gateway** (`apps/bff`) | `:4000` | 31 controller classes, Zero Direct DB, JWT RS256, RBAC + 2FA, CSRF Origin, 13 rate limits, Socket.io + 60s Replay |
| **8 Microservices Bán hàng** (`services/*`) | `:4001..:4008` | `auth-customer`, `catalog-lookbook`, `media-pipeline`, `inventory`, `cart-outfit`, `order-rma`, `payment-promo`, `notify-review` |
| **MCP Copilot** (`apps/mcp-copilot`) | `:4010` | Hybrid RAG & AI Copilot cục bộ kết nối Ollama `qwen3.5:4b` (`transactionalDbConnections === 0`) |
| **AI Try-On Suite** (`services/ai-tryon*`) | `:4009` / `:4019` / `:4029` | FastAPI + CatVTON cục bộ fail-closed (`self_hosted`/`false`), đệm Redis SHA-256, tự xóa ảnh sau `900s` |
| **10 CSDL PostgreSQL 16** (`infra/sql`) | `:5432` | 10 DB vật lý / 10 role `svc_*` tách mật khẩu (`144` bảng + `alembic_version`, `3` MVs, `5` triggers) |
| **Observability & Grafana** (`infra/observability`) | `:3005` *(Grafana)* | OTel Collector, Prometheus (scrape 11 dịch vụ + RabbitMQ + OTel), Tempo, Loki & **4 Dashboard Grafana (32 panels)** |

### 2.2. Cam kết kỹ thuật cốt lõi đã được kiểm chứng tự động

- **Thiết kế Quiet Luxury & Phân trang bắt buộc:** Đồng bộ bảng màu kem `#FBF7EF` / nâu đậm `#1C1410` / vàng đồng `#B08A4A`, Admin Dark/Light (`--adm-*`), Sào đồ 3D WebGL tự hạ cấp 2D cho máy yếu và chuẩn phân trang `usePagination` + `PaginationBar` trên 100% bảng và lưới sản phẩm.
- **Toàn vẹn giao dịch & Cô lập dữ liệu:** Giữ tồn kho Flash Sale 2 lớp (Redis Lua + PostgreSQL `FOR UPDATE` sắp xếp `skuId` tăng dần → `0% oversell`, `0 deadlock`, xác minh tải cao bằng k6 500–1.000 VU), thanh toán đa cổng Sandbox (`0 double-charge`, `4` trigger `TAX_DOCUMENT_IMMUTABLE`), thông báo Email/Zalo ZNS qua RabbitMQ DLQ và 10 CSDL cô lập.
- **Bảo mật, Quyền riêng tư AI 0₫ & Khả năng quan sát:** Loại bỏ 100% Cloud AI SDK, bảo vệ đa lớp RS256 + OAuth2 2-cổng + RBAC + 2FA + CSRF + 13 rate limits, tự xóa ảnh thử đồ sau đúng `900s` (15 phút), truy vết W3C `traceparent` xuyên dịch vụ và CI/CD tự động trên GitHub Actions.

---

## 3. Bản đồ Sản phẩm & Nghiệm thu Liên thông Mã A → Mã B → Mã C → Mã D → Mã F

| Giai đoạn | Thời gian & EVM | Chủ trì | Hồ sơ & Đặc tả bàn giao (liên kết trực tiếp) | Kiểm chứng |
| :--- | :--- | :--- | :--- | :--- |
| **Tổng hợp A–F** | N1–N20 · `50,00` (`57,20` kèm E) / `72,50 trđ` | Nhóm 3 | [Hồ sơ Tổng kết & Nghiệm thu Liên thông A → B → C → D → F (Mốc M4)](docs/ma-f/README.md) | **Mốc M4 Đạt (5/5 cổng offline)** |
| **Mã A** | N1–N3 · `8,10 trđ` (100%) | TV1 | [Khảo sát ggform](ggform) · [BT01 Khởi tạo v2](docs/BT01_KhoiTaoDuAn_TamXuan_v2.docx) · [Template BT01](docs/BT/BT_Buoi1/templace_BT01_nhóm_3.doc) · [BT02 Scope Baseline](docs/BT/BT_Buoi1/BT02_ScopeBaseline_nhóm_3.doc) · [WBS Nhóm 3](docs/BT/BT_Buoi1/WBS_nhóm_3.csv) | 5/5 Hồ sơ |
| **Mã B** | N4–N6 · `8,10 trđ` (100%) | TV1 | [Đặc tả SRS](DacTaNghiepVu_WebThoiTrang.docx) · [BT04 Chi phí & EVM](docs/BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) · [Kịch bản bảo vệ 10 phút](docs/KICH_BAN_BAO_VE_10_PHUT.md) · [Bản lưu sử v3.0](docs/TONG_KET_KIEN_TRUC_VA_NGHIEM_THU.md) | Chốt Mốc M1 |
| **Mã C (Đợt 1–4)** | N7–N10 · `11,20 trđ` (100%) | TV2 | [Hồ sơ Tổng kết Mã A–C](docs/ma-c/README.md) (`eaeb4e8`) · [01 UI/UX Quiet Luxury](docs/ma-c/01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md) (`67ed86a`) · [02 10 CSDL PostgreSQL](docs/ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md) (`8144294`) · [03 BFF & Local AI 0₫](docs/ma-c/03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md) (`dcb5d07`) | Chốt Mốc M2 (`10/10`, `5/5`, `5/5`) |
| **Mã D (Đợt D1–D4)** | N11–N16 · `11,20 trđ` (100%) | TV2 | [Tổng kết & Nghiệm thu Mã D](docs/ma-d/README.md) (`aa5e2ae`) · [01 Sào 3D, Tài khoản, Danh mục & Media](docs/ma-d/01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md) (`89db2b8`) · Đợt D2 Flash Sale (`79b41ec`) · [02 Thanh toán, OMS/POS & RMA](docs/ma-d/02_FLASH_SALE_0_OVERSELL_THANH_TOAN_RMA.md) (`661fbb2`) · [verify-ecommerce-ma-d.mjs](scripts/verify-ecommerce-ma-d.mjs) | Chốt Mốc M3 (`6/6` Mã D · `605/605` tests) |
| **Mã F (Đợt F1–F3)** | N17–N20 · `11,40 trđ` (100%) | TV2 | [Tổng kết & Nghiệm thu Mã F](docs/ma-f/README.md) · [01 BFF, Socket.io Realtime & Redis SHA-256 Cache](docs/ma-f/01_TICH_HOP_BFF_REALTIME_VA_REDIS_SHA256.md) (`9e517e6`) · [02 Thanh toán, Zalo ZNS DLQ & Observability 4 Dashboard Grafana](docs/ma-f/02_TICH_HOP_THANH_TOAN_THONG_BAO_VA_GIAM_SAT.md) (`f174503`) · [CI/CD ci.yml](.github/workflows/ci.yml) · [k6 Flash Sale](tests/load/flash-sale.k6.js) · [verify-integration-ma-f.mjs](scripts/verify-integration-ma-f.mjs) | **Chốt Mốc M4 (`6/6` Mã F · E2E 13 hành trình · CI 4 jobs)** |

---

## 4. Cấu trúc Thư mục (nhánh `origin/Le_Bao`)

```text
TryVibe/
├── .github/workflows/ci.yml   # Đường ống CI/CD GitHub Actions (4 jobs: Git Safety, Build/Test/5 Gates, Python AI, Compose)
├── run · run.cmd · run.ps1    # Bộ khởi chạy 1 chạm đa nền tảng (Bash, CMD, PowerShell)
├── .dockerignore              # Tối ưu bối cảnh đóng gói Docker sạch
├── apps/
│   ├── storefront/            # Cổng khách hàng Quiet Luxury & Sào 3D (Next.js, :3000)
│   ├── admin-portal/          # Cổng quản trị OMS/POS/Kho/HĐĐT/BI 22 tab (Next.js, :3001)
│   ├── bff/                   # BFF Gateway bảo mật Zero-Trust, Webhooks & Socket.io (NestJS, :4000)
│   └── mcp-copilot/           # AI Copilot & Hybrid RAG cục bộ Read-only (:4010)
├── packages/
│   ├── ui-tokens/             # Hệ màu Quiet Luxury, Dark/Light Admin & Typography
│   ├── motion-kit/            # Bộ chuyển động chuẩn Atelier & giải phóng VRAM WebGL
│   ├── contracts/             # Schema Zod, RBAC roles & hợp đồng API dùng chung
│   ├── db-client/             # Pool PostgreSQL 16 cô lập, PGlite fallback & Outbox 3 pha
│   ├── observability/         # W3C traceparent, OpenTelemetry, Prometheus metrics & Pino redaction
│   ├── ai-harness/            # Bộ đánh giá & ràng buộc an toàn Local AI (Ollama)
│   └── typescript-config/     # Cấu hình TypeScript dùng chung cho monorepo
├── services/
│   ├── auth-customer/         # Định danh RS256 JWKS, OAuth2 2-cổng, 2FA, IAM, Loyalty (:4001)
│   ├── catalog-lookbook/      # SPU/SKU, Brand/Line, Lookbook Hotspots, Meilisearch, Size (:4002)
│   ├── media-pipeline/        # Kiểm chuẩn Magic Bytes, WebP 2:3 & 3:4, Poster QR, Hero Lock (:4003)
│   ├── inventory/             # Kho đa điểm, Thu mua B2B, giữ tồn Flash Sale Lua + PG (:4004)
│   ├── cart-outfit/           # Giỏ hàng Redis/PG, Combo -5%/-10%, Phối đồ 7 lớp, Freeship (:4005)
│   ├── order-rma/             # Đơn hàng OMS/POS, 4 hãng vận chuyển, AWB PDF/QR, RMA QC (:4006)
│   ├── payment-promo/         # Thanh toán VietQR/VNPay/MoMo/PayOS/COD, Flash Sale, HĐĐT (:4007)
│   ├── notify-review/         # Email/Zalo ZNS Sandbox + RabbitMQ DLQ, Remarketing, Review AI 0đ (:4008)
│   ├── ai-tryon/              # FastAPI thử đồ ảo (:4009), cache SHA-256 & tự xóa 900s
│   ├── ai-tryon-worker/       # Worker suy luận CatVTON cục bộ (:4019)
│   └── ai-tryon-video-worker/ # Worker tạo video thử đồ cục bộ (:4029)
├── infra/
│   ├── docker-compose.yml     # Hạ tầng Docker phát triển cục bộ
│   ├── docker-compose.prod.yml# Hạ tầng Docker Production (10 mật khẩu DB tách biệt)
│   ├── docker/                # Hồ sơ GPU worker RAM-only (docker-compose.video-gpu.yml)
│   ├── observability/         # OTel Collector, Prometheus, Tempo, Loki & 4 Dashboard Grafana (:3005)
│   ├── nginx/                 # Cấu hình Reverse Proxy 2 cổng & sinh chứng chỉ 2 SAN TLS
│   ├── sql/                   # Tập lệnh khởi tạo 10 DB cô lập, 144 bảng, MVs & triggers
│   └── secrets/               # Hướng dẫn quản trị & xoay vòng bí mật dịch vụ
├── e2e/                       # Bộ E2E Playwright Chromium thật 2 cổng v9.0 (13 hành trình)
├── tests/load/                # Bộ kiểm thử tải Flash Sale k6 (500–1.000 VU, 0% oversell)
├── scripts/                   # Bộ khởi chạy 1 chạm, kịch bản tích hợp live (P1/Phase4/Phase5/TryOn3D) & 5 cổng kiểm chứng offline
├── docs/                      # Tài liệu PM (BT_Buoi1, BT_Buoi4, BT_Trên_Lớp) & hồ sơ nghiệm thu Mã C / D / F
├── DacTaNghiepVu_WebThoiTrang.docx
├── ggform
└── .env.example               # Mẫu biến môi trường di động, an toàn Git
```

---

## 5. Khởi chạy Toàn bộ Website 1 Chạm & Giám sát Observability

Bộ khởi chạy thống nhất ([run.ps1](run.ps1), [run.cmd](run.cmd), [run](run) → [scripts/run.mjs](scripts/run.mjs)) tự động kiểm tra `.env`, bật hạ tầng Docker (hoặc tự chuyển sang [scripts/local-infra-dev.mjs](scripts/local-infra-dev.mjs) khi không có Docker), kiểm tra Ollama cục bộ và khởi chạy đồng bộ **13 tiến trình** gồm **2 cổng web (`:3000`, `:3001`) + 11 dịch vụ nền (`:4000..:4010`)**:

```powershell
# Windows PowerShell (khởi chạy đầy đủ 1 chạm)
.\run.ps1

# Windows Command Prompt (CMD) & Bash/WSL
.\run.cmd
./run

# Các chế độ vận hành hữu ích
.\run.ps1 --local       # Chạy Local Dev Harness không cần Docker Desktop
.\run.ps1 --tryon-dev   # Chế độ gọn nhẹ Storefront + AI Try-On (tối ưu máy 16 GB RAM)
.\run.ps1 --status      # Xem bảng trạng thái sống của hạ tầng, Ollama và toàn bộ cổng
.\run.ps1 --down        # Dừng gọn toàn bộ tiến trình và giải phóng cổng

# Khởi động ngăn xếp Observability + 4 Dashboard Grafana (http://localhost:3005)
docker compose --env-file .env.prod -f infra/docker-compose.prod.yml --profile observability up -d

# Khôi phục dữ liệu danh mục demo sạch 0₫ dòng tiền hoặc đặt lại sạch CSDL
node scripts/restore-catalog-demo.mjs
node scripts/clean-slate.mjs --dry-run
```

---

## 6. Hướng dẫn Kiểm chứng Offline, Tải k6 & Bảo mật Cấu hình

### 6.1. Chạy nhanh bộ kiểm chứng offline (Windows PowerShell 5.1 · `0₫` Cloud AI)

```powershell
# 1. Cài đặt phụ thuộc monorepo (Node.js 20+, pnpm 9+)
pnpm install

# 2. Kiểm tra an toàn Git (chặn rò rỉ .env, khóa RSA và bí mật cục bộ)
node scripts/check-git-safety.mjs

# 3. Chạy đủ 5 cổng kiểm chứng tự động (Mã C + Mã D + Mã F)
pnpm verify:ui
pnpm verify:db
pnpm verify:arch
pnpm verify:ma-d
pnpm verify:ma-f

# 4. Xác minh E2E Playwright 2 cổng v9.0 (offline dry-run) & 605 bài kiểm thử tự động
node scripts/verify-stage9b-e2e.mjs --dry-run
pnpm exec vitest run
pnpm --filter @atelier/auth-customer test:oauth
Push-Location services/ai-tryon; .\.venv\Scripts\pytest.exe -q; Pop-Location

# 5. (Khi chạy cụm Docker thật) Kiểm thử tải Flash Sale k6 (xem tests/load/README.md)
k6 run -e BFF_URL=http://127.0.0.1:4000 -e DRY_RUN_PREFLIGHT=true tests/load/flash-sale.k6.js
```

### 6.2. Bảng kết quả kiểm chứng mới nhất trên nhánh `origin/Le_Bao`

| Hạng mục kiểm chứng | Lệnh thực thi | Kết quả xác nhận |
| :--- | :--- | :--- |
| An toàn Git & bí mật | `node scripts/check-git-safety.mjs` | **PASS** — `0` lỗi, `0` tệp `.env` / khóa bí mật rò rỉ |
| Cổng 1 — UI/UX Quiet Luxury (Mã C · Đợt 1) | `pnpm verify:ui` | **10/10 PASS** (Tokens Quiet Luxury, phân trang, `0` Cloud SDK) |
| Cổng 2 — 10 DB cô lập (Mã C · Đợt 2) | `pnpm verify:db` | **5/5 PASS** (10 DB cô lập, 144 bảng, 3 MVs, 5 triggers trên PGlite) |
| Cổng 3 — BFF & Local AI (Mã C · Đợt 3) | `pnpm verify:arch` | **5/5 PASS** (Zero Direct DB, MCP read-only, `900s` auto-purge) |
| Cổng 4 — Toàn website Mã D (Đợt D4) | `pnpm verify:ma-d` | **6/6 PASS** (Sào 3D, Admin 22 tab, 8 microservices, Flash Sale Lua/PG, Launcher 1 chạm) |
| Cổng 5 — Tích hợp toàn diện Mã F (Đợt F3) | `pnpm verify:ma-f` | **6/6 PASS** (BFF/Socket.io, SHA-256/0₫, Payment/ZNS DLQ, 4 Grafana Dashboards, CI/CD & k6, M4) |
| E2E Stage 9B 2 cổng v9.0 (Offline Dry-Run) | `node scripts/verify-stage9b-e2e.mjs --dry-run` | **PASS** — 13 hành trình, 7/7 tuyến BFF, 22/22 tệp UI, `0` `apps/partner-portal` |
| Bộ kiểm thử tự động toàn dự án | `vitest run` + `test:oauth` + `pytest` | **605/605 PASS** (`392` TS trên `14/14` WS + `9` OAuth2 + `204` Python) |

### 6.3. Lưu ý cấu hình môi trường & bảo mật (`.env.example`)

- Khởi tạo tệp cấu hình cục bộ từ mẫu chuẩn [`.env.example`](.env.example): `Copy-Item .env.example .env` và thiết lập đủ 10 mật khẩu tách biệt `*_DB_PASSWORD` tương ứng 10 role `svc_auth` .. `svc_rag` theo hướng dẫn tại [infra/secrets](infra/secrets).
- **Tuyệt đối không commit** `.env`, thư mục `.secrets/`, khóa ký JWT RSA hay chứng chỉ TLS cục bộ lên Git (đã được bảo vệ tự động bởi `.gitignore` và [scripts/check-git-safety.mjs](scripts/check-git-safety.mjs)).
- Duy trì mặc định fail-closed Local AI (`TRYON_ENGINE_STRATEGY=self_hosted`, `TRYON_ALLOW_ZEROGPU_FALLBACK=false`) và chính sách xóa ảnh cứng `TRYON_RETENTION_SECONDS=900` (15 phút) để bảo toàn cam kết **0₫ Cloud AI** và quyền riêng tư người dùng.

---

## 7. Lộ trình Hoàn tất Dự án (Hợp nhất Mã E → Mã G & Mã H)

- **Hợp nhất Mã E (`7,20 trđ` · TV3 — nhánh `Huynh_Anh_Tuan`):** Ghép nối trọn vẹn gói gợi ý thời trang thông minh & nâng cấp mô hình thử đồ ảo CatVTON/Ollama với khung tích hợp Mã F đã sẵn sàng.
- **Mã G & Mã H (`15,30 trđ` · TV1 — N21–N25):** Chạy nghiệm thu E2E/UAT toàn hệ thống, ghi nhận kết quả tải k6 trên Docker, hoàn thiện hồ sơ vận hành và bảo vệ đồ án theo [Kịch bản bảo vệ 10 phút](docs/KICH_BAN_BAO_VE_10_PHUT.md).
