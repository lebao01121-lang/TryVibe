# TryVibe · Fashion Atelier (v9.0)

**Website thời trang thông minh tích hợp Gợi ý phối đồ & Thử đồ ảo Local AI 0₫**  
Kiến trúc **2 Cổng thuần nhất** (Storefront `:3000` · Admin Portal `:3001`), **BFF Gateway `:4000`**, **10 CSDL PostgreSQL cô lập (144 bảng)** và hạ tầng **Local AI 100% tự lưu trữ** (Ollama `qwen3.5:4b` + CatVTON + tự xóa ảnh khách hàng sau 15 phút).

> **Hồ sơ tổng kết & nghiệm thu liên thông Mã A → Mã B → Mã C:** xem đầy đủ tại [docs/ma-c/README.md](docs/ma-c/README.md).

---

## 1. Thông tin Đồ án & Nhóm 3

- **Học phần:** MAN104 — Quản lý dự án CNTT · **Lớp:** 23DTHB2 · **GVHD:** ThS. Nguyễn Mạnh Hùng
- **Nhánh phát triển chính:** `Le_Bao` · **Tiến độ nghiệm thu:** Mốc M1 (Ngày 6) & Mốc M2 (Ngày 10) — **27,40 / 27,40 trđ (100% kế hoạch EVM)**
- **Chỉ số hiệu quả tài chính (BT04):** `BAC = 72,50 trđ` (+ `2,50 trđ` dự phòng = `75,00 trđ`) · Phí Cloud AI = **`0,00 trđ (0đ)`** · `NPV = +75,98 trđ` · `ROI = 146,67%` · Hoàn vốn **`1,46 năm`**

| Mã TV | Họ và tên | MSSV | Phân công trọng tâm |
| :--- | :--- | :--- | :--- |
| **TV1** | **Quan Ngọc Như** | `2380601592` | Trưởng nhóm (PM), Khảo sát (Mã A), Phân tích nghiệp vụ (Mã B), Thiết kế phối hợp & Kiểm thử |
| **TV2** | **Lê Bảo** | `2380600137` | Chủ trì Mã C, Lập trình Website (Storefront `:3000`, Admin Portal `:3001`), BFF & Tích hợp hệ thống |
| **TV3** | **Huỳnh Anh Tuấn** | `2380602439` | Gợi ý thông minh (Mix & Match, Tư vấn size) & AI thử đồ ảo cục bộ (CatVTON, Ollama) |

---

## 2. Kiến trúc Tổng thể v9.0 (2 Cổng · 10 DB Cô lập · Local AI 0₫)

```mermaid
flowchart LR
    SF["Storefront (:3000 · 22 tuyến Quiet Luxury)"]
    ADM["Admin Portal (:3001 · 5 nhóm / 22 tab RBAC)"]
    NGX["Nginx Reverse Proxy (2 cổng · 2 SAN TLS)"]
    BFF["BFF Gateway (:4000 · 31 controllers · RS256/RBAC/2FA · Socket.io)"]
    DB["10 CSDL PostgreSQL Cô lập (144 bảng · 3 MVs · 5 triggers · 10 role svc_*)"]
    MCP["MCP Copilot (:4010 · Read-only RAG · 0 transactional DB)"]
    OLL["Ollama Local LLM (qwen3.5:4b · 0đ Cloud API)"]
    VTON["AI Try-On (:4009 / CatVTON :4019 / Video :4029 · SHA-256 cache · Tự xóa 900s)"]

    SF --> NGX
    ADM --> NGX
    NGX --> BFF
    BFF --> DB
    BFF --> MCP
    BFF --> VTON
    MCP --> OLL
```

### 2.1. Bản đồ cổng dịch vụ & trụ cột kiến trúc

| Thành phần | Cổng mạng | Vai trò & Cam kết kỹ thuật v9.0 |
| :--- | :--- | :--- |
| **Storefront** (`apps/storefront`) | `:3000` | Cổng mua sắm Quiet Luxury (22 tuyến), lookbook `3:4`, tư vấn size, thử đồ ảo, phân trang chuẩn |
| **Admin Portal** (`apps/admin-portal`) | `:3001` | Cổng quản trị OMS / POS / Kho đa điểm / BI (5 nhóm / 22 tab RBAC), hỗ trợ Dark/Light mode |
| **BFF Gateway** (`apps/bff`) | `:4000` | 31 controller classes, Zero Direct DB, JWT RS256, RBAC + 2FA, CSRF Origin, 13 rate limits, Socket.io |
| **MCP Copilot** (`apps/mcp-copilot`) | `:4010` | Hybrid RAG & AI Copilot cục bộ kết nối Ollama `qwen3.5:4b` (`transactionalDbConnections === 0`) |
| **AI Try-On Suite** (`services/ai-tryon*`) | `:4009` / `:4019` / `:4029` | FastAPI + CatVTON cục bộ fail-closed (`self_hosted`/`False`), đệm Redis SHA-256, tự xóa ảnh sau `900s` |
| **10 CSDL PostgreSQL 16** (`infra/sql`) | `:5432` | 10 DB vật lý / 10 role `svc_*` tách mật khẩu (`144` bảng + `alembic_version`, `3` MVs, `5` triggers) |

### 2.2. Cam kết kỹ thuật cốt lõi đã được kiểm chứng tự động

- **Thiết kế Quiet Luxury & Phân trang bắt buộc:** Đồng bộ bảng màu kem `#FBF7EF` / nâu đậm `#1C1410` / vàng đồng `#B08A4A`, Admin Dark/Light (`--adm-*`), chuẩn phân trang `usePagination` + `PaginationBar` trên toàn bộ bảng và lưới sản phẩm.
- **Cô lập dữ liệu & Zero Direct DB:** BFF `:4000` không truy vấn CSDL trực tiếp; MCP Copilot `:4010` giữ `transactionalDbConnections === 0`; 10 CSDL PostgreSQL tách rời hoàn toàn theo từng dịch vụ cùng Transactional Outbox 3 pha (`packages/db-client`).
- **Bảo mật & Quyền riêng tư AI 0₫:** Loại bỏ 100% Cloud AI SDK, bảo vệ đa lớp RS256 + RBAC + 2FA + CSRF + 13 rate limits và tự động xóa ảnh thử đồ khách hàng sau đúng `900s` (15 phút).

---

## 3. Bản đồ Sản phẩm & Nghiệm thu Mã A, Mã B, Mã C

| Giai đoạn | Thời gian & EVM | Chủ trì | Hồ sơ & Đặc tả bàn giao (liên kết trực tiếp) | Kiểm chứng |
| :--- | :--- | :--- | :--- | :--- |
| **Tổng hợp A–C** | N1–N10 · `27,40 trđ` (100%) | Nhóm 3 | [Hồ sơ Tổng kết & Nghiệm thu Liên thông A → B → C](docs/ma-c/README.md) | Mốc M1 & M2 Đạt |
| **Mã A** | N1–N3 · `8,10 trđ` | TV1 | [Khảo sát ggform](https://docs.google.com/forms/d/e/1FAIpQLSeKyBQ2fccS9u2IAB5LNuSt_mmJluwkCugLTn0Hi4vhYQqGnQ/viewform) · [BT01 Khởi tạo v2](docs/BT01_KhoiTaoDuAn_TamXuan_v2.docx) · [Template BT01](docs/BT_Trên_Lớp/BaiTap1/templace_BT01_nhóm_3.doc) · [BT02 Scope Baseline](docs/BT_Trên_Lớp/BaiTap2/BT02_ScopeBaseline_nhóm_3.doc) · [WBS Nhóm 3](docs/BT_Trên_Lớp/BaiTap2/WBS_nhóm_3.csv) | 5/5 Hồ sơ |
| **Mã B** | N4–N6 · `8,10 trđ` | TV1 | [Đặc tả SRS](DacTaNghiepVu_WebThoiTrang.docx) · [BT04 Chi phí & EVM](docs/BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) · [Kịch bản bảo vệ 10 phút](docs/KICH_BAN_BAO_VE_10_PHUT.md) · [Bản lưu sử v3.0](docs/TONG_KET_KIEN_TRUC_VA_NGHIEM_THU.md) | Chốt Mốc M1 |
| **Mã C · Đợt 1** | `67ed86a` · 343 tệp | TV2 | [01 — Đặc tả Hệ thống UI/UX Quiet Luxury](docs/ma-c/01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md) | **15/15 PASS** (10/10 UI gates) |
| **Mã C · Đợt 2** | `8144294` · 37 tệp | TV2 | [02 — Đặc tả 10 CSDL PostgreSQL Cô lập & ERD](docs/ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md) | **13/13 PASS** (5/5 DB gates) |
| **Mã C · Đợt 3** | `dcb5d07` · 226 tệp | TV2 | [03 — Đặc tả Kiến trúc BFF & Local AI 0₫](docs/ma-c/03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md) | **11/11 PASS** · **411/411 tests** |

---

## 4. Cấu trúc Thư mục (nhánh `Le_Bao`)

```text
TryVibe/
├── apps/
│   ├── storefront/            # Cổng khách hàng Quiet Luxury (Next.js, :3000)
│   ├── admin-portal/          # Cổng quản trị OMS/Kho/BI/RBAC (Next.js, :3001)
│   ├── bff/                   # BFF Gateway bảo mật Zero-Trust & Socket.io (NestJS, :4000)
│   └── mcp-copilot/           # AI Copilot & Hybrid RAG cục bộ Read-only (:4010)
├── packages/
│   ├── ui-tokens/             # Hệ màu Quiet Luxury, Dark/Light Admin & Typography
│   ├── motion-kit/            # Bộ chuyển động chuẩn Atelier
│   ├── contracts/             # Schema Zod, RBAC roles & hợp đồng API dùng chung
│   ├── db-client/             # Pool PostgreSQL 16 cô lập, PGlite fallback & Outbox 3 pha
│   ├── observability/         # Tracing, metrics & structured logging thống nhất
│   ├── ai-harness/            # Bộ đánh giá & ràng buộc an toàn Local AI (Ollama)
│   └── typescript-config/     # Cấu hình TypeScript dùng chung cho monorepo
├── services/
│   ├── ai-tryon/              # FastAPI thử đồ ảo (:4009), cache SHA-256 & tự xóa 900s
│   ├── ai-tryon-worker/       # Worker suy luận CatVTON cục bộ (:4019)
│   ├── ai-tryon-video-worker/ # Worker tạo video thử đồ cục bộ (:4029)
│   └── {auth-customer,catalog-lookbook,media-pipeline,inventory,cart-outfit,order-rma,payment-promo,notify-review}/
├── infra/
│   ├── docker-compose.yml     # Hạ tầng Docker phát triển cục bộ
│   ├── docker-compose.prod.yml# Hạ tầng Docker Production (10 mật khẩu DB tách biệt)
│   ├── nginx/                 # Cấu hình Reverse Proxy 2 cổng & sinh chứng chỉ 2 SAN TLS
│   ├── sql/                   # Tập lệnh khởi tạo 10 DB cô lập, 144 bảng, MVs & triggers
│   └── secrets/               # Hướng dẫn quản trị & xoay vòng bí mật dịch vụ
├── scripts/                   # Bộ kiểm chứng offline (verify-ui, verify-db, verify-arch, git-safety)
├── docs/                      # Tài liệu quản lý dự án (BT_Trên_Lớp) & hồ sơ Mã C (docs/ma-c/)
├── DacTaNghiepVu_WebThoiTrang.docx
└── .env.example               # Mẫu biến môi trường di động, an toàn Git
```

---

## 5. Hướng dẫn Kiểm chứng Offline & Bảo mật Cấu hình

### 5.1. Chạy nhanh bộ kiểm chứng offline (không phụ thuộc dịch vụ Cloud)

```powershell
# 1. Cài đặt phụ thuộc monorepo (Node.js 20+, pnpm 9+)
pnpm install

# 2. Kiểm tra an toàn Git (chặn rò rỉ .env, khóa RSA và bí mật cục bộ)
pnpm run git:check-safe

# 3. Chạy 3 cổng kiểm chứng tự động cho Mã C (UI/UX · 10 DB PGlite · BFF & Local AI 0đ)
pnpm run verify:ui
pnpm run verify:db
pnpm run verify:arch

# 4. Chạy toàn bộ bộ kiểm thử tự động (207 TypeScript + 204 Python = 411 tests)
pnpm exec vitest run
Push-Location services/ai-tryon; .\.venv\Scripts\pytest.exe -q; Pop-Location
```

### 5.2. Bảng kết quả kiểm chứng mới nhất trên nhánh `Le_Bao`

| Hạng mục kiểm chứng | Lệnh thực thi | Kết quả xác nhận |
| :--- | :--- | :--- |
| An toàn Git & bí mật | `pnpm run git:check-safe` | **PASS** — 0 tệp `.env` / khóa bí mật rò rỉ |
| Cổng kiểm chứng UI/UX (Đợt 1) | `pnpm run verify:ui` | **15/15 PASS** (10/10 UI gates, 0 Cloud SDK) |
| Cổng kiểm chứng 10 DB cô lập (Đợt 2) | `pnpm run verify:db` | **13/13 PASS** (5/5 DB gates trên PGlite thật) |
| Cổng kiểm chứng BFF & Local AI (Đợt 3) | `pnpm run verify:arch` | **11/11 PASS** (5/5 Arch gates, `900s` auto-purge) |
| Kiểm thử đơn vị & tích hợp | `vitest run` + `pytest` | **411/411 PASS** (207 TypeScript + 204 Python) |

### 5.3. Lưu ý cấu hình môi trường & bảo mật (`.env.example`)

- Khởi tạo tệp cấu hình cục bộ từ mẫu chuẩn [`.env.example`](.env.example): `Copy-Item .env.example .env` và thiết lập đủ 10 mật khẩu tách biệt `*_DB_PASSWORD` tương ứng 10 role `svc_auth` .. `svc_rag` theo hướng dẫn tại [infra/secrets](infra/secrets).
- **Tuyệt đối không commit** `.env`, thư mục `.secrets/`, khóa ký JWT RSA hay chứng chỉ TLS cục bộ lên Git (đã được bảo vệ tự động bởi `.gitignore` và [scripts/check-git-safety.mjs](scripts/check-git-safety.mjs)).
- Duy trì mặc định fail-closed Local AI (`TRYON_ENGINE_STRATEGY=self_hosted`, `TRYON_ALLOW_ZEROGPU_FALLBACK=false`) và chính sách xóa ảnh cứng `TRYON_RETENTION_SECONDS=900` (15 phút) để bảo toàn cam kết **0₫ Cloud AI** và quyền riêng tư người dùng.

---

## 6. Lộ trình Tiếp theo (Mã D & Mã E)

- **Mã D — Lập trình & Tích hợp đầy đủ:** Hoàn thiện triển khai đồng bộ các microservice miền nghiệp vụ trên nền 10 CSDL cô lập, kết nối luồng sự kiện Transactional Outbox và tối ưu hiệu năng CatVTON cục bộ.
- **Mã E — Kiểm thử nghiệm thu & Bàn giao:** Kiểm thử tải Flash Sale, kiểm thử bảo mật đầu-cuối (E2E) trên 2 cổng qua Nginx TLS, hoàn thiện tài liệu vận hành và bảo vệ đồ án theo [Kịch bản bảo vệ 10 phút](docs/KICH_BAN_BAO_VE_10_PHUT.md).
