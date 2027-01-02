# Hồ Sơ Tổng Kết & Nghiệm Thu Liên Thông Mã A → Mã B → Mã C

**Đồ án:** Website thời trang thông minh **TryVibe · Fashion Atelier (v9.0)**  
**Học phần:** MAN104 — Quản lý dự án CNTT · **Lớp:** 23DTHB2 · **GVHD:** ThS. Nguyễn Mạnh Hùng  
**Nhánh bàn giao:** `Le_Bao` · **Phạm vi nghiệm thu:** Mốc M1 (Ngày 6) & Mốc M2 (Ngày 10) — Đạt **100% kế hoạch EVM**

---

## Mục lục

- [0. Thông tin Nhóm 3 và Tổng quan EVM](#0-thông-tin-nhóm-3-và-tổng-quan-evm)
- [1. Nghiệm Thu Mã A: Khảo Sát và Xác Định Phạm Vi](#1-nghiệm-thu-mã-a-khảo-sát-và-xác-định-phạm-vi)
- [2. Nghiệm Thu Mã B: Phân Tích Yêu Cầu và Chức Năng](#2-nghiệm-thu-mã-b-phân-tích-yêu-cầu-và-chức-năng)
- [3. Nghiệm Thu Mã C: Thiết Kế UI/UX, CSDL và Kiến Trúc](#3-nghiệm-thu-mã-c-thiết-kế-uiux-csdl-và-kiến-trúc)
- [4. Sơ Đồ Truy Vết Liên Thông A, B, C sang D/E và Checklist Nghiệm Thu](#4-sơ-đồ-truy-vết-liên-thông-a-b-c-sang-de-và-checklist-nghiệm-thu)

---

## 0. Thông tin Nhóm 3 và Tổng quan EVM

### 0.1. Phân công nhân sự Nhóm 3

| Mã TV | Họ và tên | MSSV | Vai trò & Trách nhiệm chính |
| :--- | :--- | :--- | :--- |
| **TV1** | **Quan Ngọc Như** | `2380601592` | Trưởng nhóm (PM), Khảo sát (Mã A), Phân tích nghiệp vụ (Mã B), Thiết kế phối hợp & Kiểm thử |
| **TV2** | **Lê Bảo** | `2380600137` | Chủ trì Mã C, Lập trình Website (Storefront `:3000`, Admin Portal `:3001`), BFF & Tích hợp hệ thống |
| **TV3** | **Huỳnh Anh Tuấn** | `2380602439` | Phát triển Gợi ý thông minh (Mix & Match, Tư vấn size) & AI thử đồ ảo (CatVTON, Local AI Ollama) |

### 0.2. Chỉ tiêu tài chính & Hiệu quả đầu tư (trích BT04 — Nhóm 3)

| Chỉ tiêu quản lý chi phí (BT04) | Giá trị chốt | Cơ sở xác nhận kỹ thuật & kinh tế |
| :--- | :--- | :--- |
| **Ngân sách cơ sở (BAC)** | `72,50 triệu đồng` | Cộng `2,50 triệu đồng` dự phòng quản lý = **`75,00 triệu đồng`** tổng nguồn vốn |
| **Chi phí API Cloud AI** | **`0,00 triệu đồng (0đ)`** | 100% Local AI tự lưu trữ (Ollama `qwen3.5:4b` + CatVTON `:4019`), 0 Cloud AI SDK |
| **Giá trị hiện tại ròng (NPV)** | **`+75,98 triệu đồng`** | Dự án khả thi cao nhờ loại bỏ hoàn toàn chi phí token / GPU thuê ngoài theo lượt |
| **Tỷ suất hoàn vốn (ROI)** | **`146,67%`** | Thời gian hoàn vốn dự kiến **`1,46 năm`** |

### 0.3. Bảng tổng hợp EVM & Mốc nghiệm thu A → B → C (Bảng B5)

| Mã WBS | Giai đoạn | Thời gian | Chủ trì (Phối hợp) | PV / EV (trđ) | Tỷ lệ | Mốc nghiệm thu | Trạng thái |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Mã A** | Khảo sát & Xác định phạm vi | N1–N3 (3 ngày) | **TV1** (PH: TV2, TV3) | 8,10 / 8,10 | 100% | M1 (Ngày 6) | Đạt |
| **Mã B** | Phân tích yêu cầu & Chức năng | N4–N6 (3 ngày) | **TV1** (PH: TV2, TV3) | 8,10 / 8,10 | 100% | **M1 (Ngày 6)** — Chốt SRS | Đạt |
| **Mã C** | Thiết kế UI/UX, CSDL & Kiến trúc | N7–N10 (4 ngày) | **TV2** (PH: TV1, TV3) | 11,20 / 11,20 | 100% | **M2 (Ngày 10)** — Chốt Thiết kế | Đạt |
| **Tổng A–C** | **3 giai đoạn đầu dự án** | **N1–N10 (10 ngày)** | **Cả Nhóm 3** | **27,40 / 27,40** | **100%** | **SPI = 1,00 · CPI = 1,00** | **Nghiệm thu** |

---

## 1. Nghiệm Thu Mã A: Khảo Sát và Xác Định Phạm Vi

**Thời gian:** N1–N3 (3 ngày) · **Ngân sách kế hoạch/thực hiện:** `8,10 / 8,10 trđ` (100%).  
**Chủ trì:** TV1 Quan Ngọc Như · **Phối hợp:** TV2 Lê Bảo, TV3 Huỳnh Anh Tuấn.  
**Mục tiêu:** Khảo sát thực tế nhu cầu mua sắm thời trang trực tuyến, bài toán quản trị tồn kho đa điểm và nhu cầu tư vấn kích cỡ / thử đồ ảo AI bảo mật ảnh cá nhân; từ đó chốt ranh giới phạm vi dự án và cây phân rã công việc WBS cho TryVibe.

### 1.1. Bảng đối chiếu 1–1 sản phẩm bàn giao Mã A

| STT | Hạng mục nghiệm thu Mã A | Nội dung đối chiếu thực tế | Tài liệu bàn giao (nhánh `Le_Bao`) | Kết quả |
| :--- | :--- | :--- | :--- | :--- |
| A1 | Phiếu khảo sát người dùng | Biểu mẫu Google Forms thu thập thói quen mua sắm thời trang, nỗi lo chọn sai size và yêu cầu bảo mật ảnh thử đồ | [Google Forms Khảo sát](https://docs.google.com/forms/d/e/1FAIpQLSeKyBQ2fccS9u2IAB5LNuSt_mmJluwkCugLTn0Hi4vhYQqGnQ/viewform) | Đạt |
| A2 | Hồ sơ khởi tạo dự án (bản v2) | Xác định bài toán kinh doanh, mục tiêu sản phẩm, các bên liên quan và định hướng tiết giảm chi phí AI | [BT01_KhoiTaoDuAn_TamXuan_v2.docx](../BT01_KhoiTaoDuAn_TamXuan_v2.docx) | Đạt |
| A3 | Biểu mẫu khởi tạo BT01 Nhóm 3 | Biểu mẫu chuẩn học phần MAN104 ghi nhận danh sách thành viên, vai trò TV1/TV2/TV3 và lịch trình tổng thể | [templace_BT01_nhóm_3.doc](../BT_Trên_Lớp/BaiTap1/templace_BT01_nhóm_3.doc) | Đạt |
| A4 | Đường cơ sở phạm vi (Scope Baseline) | Xác lập ranh giới Trong phạm vi (bán hàng thời trang 2 cổng, kho đa điểm, gợi ý & thử đồ AI cục bộ) và Ngoài phạm vi | [BT02_ScopeBaseline_nhóm_3.doc](../BT_Trên_Lớp/BaiTap2/BT02_ScopeBaseline_nhóm_3.doc) | Đạt |
| A5 | Cấu trúc phân rã công việc (WBS) | Cây WBS chuẩn hóa các gói công việc Mã A, B, C, D, E gắn chủ trì và thời lượng thực thi | [WBS_nhóm_3.csv](../BT_Trên_Lớp/BaiTap2/WBS_nhóm_3.csv) | Đạt |

### 1.2. Kết luận chốt phạm vi từ Mã A

- **Trong phạm vi (In-Scope):** Thương mại điện tử thời trang trực tuyến (Storefront), quản trị vận hành tập trung đa kho / OMS / POS / BI (Admin Portal), gợi ý phối đồ thông minh, tư vấn size và thử đồ ảo Local AI không phụ thuộc API trả phí.
- **Ràng buộc nền tảng chuyển sang Mã B:** Mọi chức năng AI phải tôn trọng quyền riêng tư ảnh khách hàng và giữ chi phí vận hành Cloud API ở mức `0đ`.

---

## 2. Nghiệm Thu Mã B: Phân Tích Yêu Cầu và Chức Năng

**Thời gian:** N4–N6 (3 ngày) · **Ngân sách kế hoạch/thực hiện:** `8,10 / 8,10 trđ` (100%).  
**Chủ trì:** TV1 Quan Ngọc Như · **Phối hợp:** TV2 Lê Bảo, TV3 Huỳnh Anh Tuấn · **Chốt Mốc M1 (Ngày 6).**  
**Mục tiêu:** Đặc tả chi tiết nghiệp vụ (SRS) cho 2 cổng Storefront & Admin Portal, thiết kế ma trận phân quyền RBAC tích hợp 2FA, luật hóa chính sách tự xóa ảnh thử đồ sau 15 phút và hoạch định chi phí / EVM dự án.

### 2.1. Bảng đối chiếu 1–1 tài liệu bàn giao Mã B

| STT | Hạng mục nghiệm thu Mã B | Nội dung đối chiếu thực tế | Tài liệu bàn giao (nhánh `Le_Bao`) | Kết quả |
| :--- | :--- | :--- | :--- | :--- |
| B1 | Đặc tả nghiệp vụ hệ thống (SRS) | Luồng mua hàng Storefront, vận hành đơn hàng OMS/POS/Kho đa điểm Admin, RBAC và luồng thử đồ ảo AI | [DacTaNghiepVu_WebThoiTrang.docx](../../DacTaNghiepVu_WebThoiTrang.docx) | Đạt |
| B2 | Quản lý chi phí, EVM & ROI/NPV | Bảng dự toán BAC `72,50 tr`, phí Cloud AI `0đ`, Bảng B5 EVM (`A+B+C = 27,40 tr`), `NPV +75,98 tr`, `ROI 146,67%` | [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) | Đạt |
| B3 | Kịch bản trình bày & bảo vệ 10 phút | Lộ trình thuyết trình trực tiếp hệ thống TryVibe, phân công vai diễn và minh chứng kỹ thuật Local AI 0đ | [KICH_BAN_BAO_VE_10_PHUT.md](../KICH_BAN_BAO_VE_10_PHUT.md) | Đạt |
| B4 | Hồ sơ tổng kết bản lưu sử (v3.0) | Tài liệu tổng kết bản cũ v3.0 được giữ nguyên để bảo toàn lịch sử nhóm; bản thiết kế cập nhật v9.0 2 cổng xem tại `docs/ma-c/` | [TONG_KET_KIEN_TRUC_VA_NGHIEM_THU.md](../TONG_KET_KIEN_TRUC_VA_NGHIEM_THU.md) | Lưu sử |

### 2.2. Ma trận truy vết yêu cầu Mã B sang mã nguồn thực thi Mã C

| Yêu cầu cốt lõi từ Mã B (SRS & BT04) | Hiện thực hóa kỹ thuật tại Mã C (v9.0) | Bằng chứng mã nguồn / cấu hình |
| :--- | :--- | :--- |
| Tách bạch 2 cổng Khách hàng & Quản trị | Storefront `:3000` (22 tuyến) và Admin Portal `:3001` (5 nhóm / 22 tab RBAC); Nginx 2 cổng / 2 SAN TLS | [apps/storefront](../../apps/storefront) · [apps/admin-portal](../../apps/admin-portal) · [infra/nginx](../../infra/nginx) |
| Phân quyền RBAC chặt chẽ theo vai trò | Chuẩn hóa hằng số `Role`, `RoleSchema`, nhãn hiển thị tiếng Việt và hàm ánh xạ tập trung cho Admin & BFF | [packages/contracts/src/rbac.ts](../../packages/contracts/src/rbac.ts) |
| Xác thực RS256, 2FA, CSRF & đồng thuận ảnh | `JwtAuthGuard`, `AdminPortalGuard`, `CsrfOriginGuard`, `hasValidPrivacyConsent` chặn xử lý ảnh khi thiếu đồng thuận | [apps/bff/src/security/guards.ts](../../apps/bff/src/security/guards.ts) |
| Tự động xóa ảnh thử đồ sau đúng 15 phút | `TRYON_RETENTION_SECONDS=900`, tiến trình `TryOnAutoPurgeTask` quét xóa đồng thời object lưu trữ và bản ghi DB | [services/ai-tryon/app/tasks/auto_purge.py](../../services/ai-tryon/app/tasks/auto_purge.py) |
| Cam kết chi phí Cloud AI = `0,00 trđ` (BT04) | Chế độ fail-closed `self_hosted`/`False`, chạy cục bộ Ollama `qwen3.5:4b` + CatVTON `:4019`, 0 Cloud AI SDK | [03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md](./03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md) |

---

## 3. Nghiệm Thu Mã C: Thiết Kế UI/UX, CSDL và Kiến Trúc

**Thời gian:** N7–N10 (4 ngày) · **Ngân sách kế hoạch/thực hiện:** `11,20 / 11,20 trđ` (100%).  
**Chủ trì:** TV2 Lê Bảo · **Phối hợp:** TV1 Quan Ngọc Như, TV3 Huỳnh Anh Tuấn · **Chốt Mốc M2 (Ngày 10).**  
Mã C hoàn tất trọn vẹn **3 đợt bàn giao độc lập** tương ứng **3 trụ cột thiết kế** đã được đẩy và kiểm chứng trên nhánh `Le_Bao`.

### 3.1. Bảng đối chiếu 3 Đợt / 3 Trụ cột Mã C

| Đợt | Commit | Quy mô | Thành phần bàn giao chính | Đặc tả kỹ thuật | Kết quả kiểm chứng |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Đợt 1** | `67ed86a` | 343 tệp | **Trụ cột 1 — UI/UX Quiet Luxury:** `packages/{ui-tokens,motion-kit,contracts,typescript-config}`, `apps/{storefront,admin-portal}`, `scripts/verify-ui-atelier.mjs` | [01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md](./01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md) | **15/15 PASS**, 10/10 UI gates, 0 Cloud SDK |
| **Đợt 2** | `8144294` | 37 tệp | **Trụ cột 2 — CSDL PostgreSQL Cô lập:** `infra/sql/*`, `packages/db-client`, **10 DB cô lập** (`144` bảng + `alembic_version`, `3` MVs, `5` triggers), Alembic `0001..0004`, `infra/docker-compose*.yml` (tách 10 `*_DB_PASSWORD`), `scripts/verify-db-isolation.mjs` | [02_CSDL_POSTGRESQL_CO_LAP_ERD.md](./02_CSDL_POSTGRESQL_CO_LAP_ERD.md) | **13/13 PASS**, 5/5 DB gates trên PGlite thật |
| **Đợt 3** | `dcb5d07` | 226 tệp | **Trụ cột 3 — BFF & Local AI 0đ:** `apps/bff` (`:4000`, 31 controller classes, 0 tuyến Partner, 0 direct DB, RS256+RBAC+2FA+13 rate limits+Socket.io), `apps/mcp-copilot` (`:4010`, `transactionalDbConnections === 0`), `packages/{observability,ai-harness}`, `services/ai-tryon*` (fail-closed `self_hosted`/`False`, `900s` auto-purge, SHA-256 cache), `infra/nginx/*` (2 cổng/2 SAN), `.env.example`, `scripts/verify-bff-local-ai.mjs` | [03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md](./03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md) | **11/11 PASS**, 5/5 Arch gates, **411/411 tests** |

### 3.2. Điểm nổi bật đã khóa chuẩn trên từng Trụ cột

- **Trụ cột 1 — UI/UX Quiet Luxury:** Đồng bộ bảng màu kem `#FBF7EF` / nâu đậm `#1C1410` / vàng đồng `#B08A4A`, Admin 2 chế độ sáng/tối (`--adm-*`), chuẩn phân trang `usePagination` + `PaginationBar` trên toàn bộ bảng dữ liệu và lưới sản phẩm.
- **Trụ cột 2 — 10 CSDL PostgreSQL 16 Cô lập:** Áp dụng chặt Database-per-Service với 10 tài khoản `svc_*` tối thiểu quyền, tách riêng 10 biến `*_DB_PASSWORD`, cơ chế Transactional Outbox 3 pha và fallback PGlite cho kiểm thử offline.
- **Trụ cột 3 — BFF Gateway & Local AI 0đ:** Toàn bộ lưu lượng đi qua Nginx 2 cổng → BFF `:4000` (Zero Direct DB); MCP Copilot `:4010` thuần đọc tri thức Vector/RAG (`transactionalDbConnections === 0`); VTON cục bộ kiểm soát dual-quota Redis, khóa đệm SHA-256 và xóa ảnh cứng sau `900s`.

### 3.3. Danh mục 10 CSDL cô lập & phân tách trách nhiệm (tóm tắt từ Đợt 2)

| Nhóm miền nghiệp vụ | Các CSDL PostgreSQL cô lập & tài khoản `svc_*` | Đặc trưng thiết kế cốt lõi |
| :--- | :--- | :--- |
| **Định danh, Danh mục & Media** | `auth_db` (`svc_auth`), `catalog_db` (`svc_catalog`), `media_db` (`svc_media`) | RBAC/Loyalty, Lookbook `3:4`, phân cấp SKU và đường ống ảnh tối ưu |
| **Kho vận, Giỏ hàng & Đơn hàng** | `inventory_db` (`svc_inventory`), `cart_db` (`svc_cart`), `order_db` (`svc_order`) | Tồn kho đa điểm, Outbox 3 pha, OMS/POS/RMA và đối soát tự động |
| **Thanh toán & Thông báo** | `payment_db` (`svc_payment`), `notify_db` (`svc_notify`) | Hóa đơn điện tử, voucher/flash sale, đánh giá sản phẩm và thông báo |
| **AI Thử đồ & Tri thức RAG** | `tryon_db` (`svc_tryon`), `rag_vector_db` (`svc_rag`) | Chuỗi migration Alembic `0001..0004`, tự hủy ảnh `900s` và vector RAG |

### 3.4. Tổng hợp kết quả bộ cổng kiểm chứng tự động (Offline Verification Gates)

| Cổng kiểm chứng | Lệnh thực thi & Tệp nguồn | Phạm vi xác minh | Kết quả ghi nhận |
| :--- | :--- | :--- | :--- |
| **UI Gate (Đợt 1)** | `pnpm run verify:ui` · [verify-ui-atelier.mjs](../../scripts/verify-ui-atelier.mjs) | Tokens Quiet Luxury, 2 cổng `:3000`/`:3001`, phân trang bảng, 0 Cloud AI SDK | **15/15 PASS · 10/10 gates** |
| **DB Gate (Đợt 2)** | `pnpm run verify:db` · [verify-db-isolation.mjs](../../scripts/verify-db-isolation.mjs) | 10 DB cô lập, 144 bảng + `alembic_version`, 3 MVs, 5 triggers, 10 role `svc_*` trên PGlite | **13/13 PASS · 5/5 gates** |
| **Arch Gate (Đợt 3)** | `pnpm run verify:arch` · [verify-bff-local-ai.mjs](../../scripts/verify-bff-local-ai.mjs) | BFF `:4000` Zero Direct DB, MCP `:4010` read-only, Local AI fail-closed, `900s` auto-purge, 2 SAN Nginx | **11/11 PASS · 5/5 gates** |
| **Unit & Integration** | `pnpm exec vitest run` & `pytest` (`services/ai-tryon*`) | Kiểm thử đơn vị và tích hợp trên toàn bộ TypeScript & Python | **411/411 PASS** (207 TS + 204 Py) |
| **Git Safety Gate** | `pnpm run git:check-safe` · [check-git-safety.mjs](../../scripts/check-git-safety.mjs) | Quét chặn lộ `.env`, `.secrets/`, khóa riêng tư trước khi đẩy Git | **0 cảnh báo rò rỉ** |

---

## 4. Sơ Đồ Truy Vết Liên Thông A, B, C sang D/E và Checklist Nghiệm Thu

### 4.1. Sơ đồ chuỗi truy vết dự án TryVibe v9.0

```mermaid
flowchart LR
    A["Mã A: Khảo sát & Phạm vi (N1-N3 · 8,10 trđ · TV1)"]
    B["Mã B: Đặc tả SRS, RBAC & BT04 (N4-N6 · 8,10 trđ · TV1)"]
    M1["Mốc M1 (Ngày 6): Chốt Phạm vi & SRS"]
    C1["Mã C - Đợt 1: UI/UX Quiet Luxury (343 tệp · 15/15 PASS)"]
    C2["Mã C - Đợt 2: 10 CSDL PostgreSQL Cô lập (144 bảng · 13/13 PASS)"]
    C3["Mã C - Đợt 3: BFF :4000 & Local AI 0đ (226 tệp · 411/411 tests)"]
    M2["Mốc M2 (Ngày 10): Nghiệm thu A-B-C (27,40 trđ · 100%)"]
    D["Mã D: Lập trình & Tích hợp Microservices Đầy đủ"]
    E["Mã E: Kiểm thử UAT, Đóng gói & Bàn giao Bảo vệ"]

    A --> B
    B --> M1
    M1 --> C1
    M1 --> C2
    M1 --> C3
    C1 --> M2
    C2 --> M2
    C3 --> M2
    M2 --> D
    D --> E
```

### 4.2. Checklist nghiệm thu cuối cùng (Mốc M1 & Mốc M2)

- [x] **Mã A (N1–N3 · 8,10 trđ):** Hoàn tất đủ 5 hồ sơ khảo sát (`ggform`), khởi tạo BT01, Scope Baseline BT02 và WBS Nhóm 3 trên nhánh `Le_Bao`.
- [x] **Mã B (N4–N6 · 8,10 trđ):** Hoàn tất đặc tả SRS 2 cổng, quản lý chi phí BT04 (`BAC 72,50 tr`, phí Cloud AI `0đ`, `NPV +75,98 tr`, `ROI 146,67%`), kịch bản bảo vệ 10 phút và lưu sử v3.0.
- [x] **Mã C — Đợt 1 (`67ed86a`):** Hoàn tất hệ thống thiết kế UI/UX Quiet Luxury 2 cổng (`:3000`, `:3001`), đạt **15/15 PASS** (10/10 UI gates, 0 Cloud SDK).
- [x] **Mã C — Đợt 2 (`8144294`):** Hoàn tất 10 CSDL PostgreSQL cô lập (`144` bảng + `alembic_version`, `3` MVs, `5` triggers, tách 10 mật khẩu `*_DB_PASSWORD`), đạt **13/13 PASS** (5/5 DB gates trên PGlite).
- [x] **Mã C — Đợt 3 (`dcb5d07`):** Hoàn tất BFF `:4000`, MCP Copilot `:4010`, Local AI 0đ (Ollama + CatVTON) và tự xóa ảnh `900s`, đạt **11/11 PASS** (5/5 Arch gates) và **411/411 tests** (207 TS + 204 Python).
- [x] **Sẵn sàng chuyển pha:** Đạt 100% kế hoạch EVM (`27,40 / 27,40 trđ`, `SPI = 1,00`), toàn bộ đặc tả, hợp đồng API, CSDL và bộ cổng kiểm chứng offline sẵn sàng làm nền tảng chuyển giao sang **Mã D** và **Mã E**.

### 4.3. Xác nhận nghiệm thu bàn giao Mốc M1 & Mốc M2 (Nhóm 3)

| Mốc nghiệm thu | Thời điểm | Phạm vi chốt bàn giao | Người chủ trì bàn giao | Trạng thái |
| :--- | :--- | :--- | :--- | :--- |
| **Mốc M1** | Cuối Ngày 6 | Hoàn tất **Mã A + Mã B** (`16,20 trđ`): Khảo sát, Phạm vi, WBS, SRS 2 cổng & BT04 | TV1 — Quan Ngọc Như (`2380601592`) | Đã nghiệm thu |
| **Mốc M2** | Cuối Ngày 10 | Hoàn tất **Mã C** (`11,20 trđ`): 3 Đợt UI/UX, 10 CSDL cô lập, BFF `:4000` & Local AI 0đ | TV2 — Lê Bảo (`2380600137`) | Đã nghiệm thu |
| **Liên thông A–C** | Tổng 10 ngày | Đạt `27,40 / 27,40 trđ` (100% Bảng B5 EVM), `411/411` tests & 3/3 cổng offline PASS | Nhóm 3 (TV1, TV2, TV3) | Sẵn sàng sang Mã D |

---

Quay lại trang chủ kho mã nguồn: [README.md](../../README.md) · Xem mẫu biến môi trường an toàn: [.env.example](../../.env.example)
