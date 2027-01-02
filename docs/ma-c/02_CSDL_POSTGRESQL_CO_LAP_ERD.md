# ĐẶC TẢ KIẾN TRÚC CSDL POSTGRESQL CÔ LẬP & SƠ ĐỒ THỰC THỂ QUAN HỆ (ERD)
## TryVibe · Fashion Atelier v9.0 (Mã C — Đợt 2 · Trụ cột 2)

| Hạng mục | Thông tin chi tiết |
| :--- | :--- |
| **Dự án** | TryVibe · Fashion Atelier v9.0 (`@atelier/*` Monorepo) |
| **Gói công việc** | **Mã C — Trụ cột 2: CSDL PostgreSQL cô lập (Database-per-Service & ERD)** |
| **Đợt bàn giao** | Đợt 2 (Wave 2 — Hạ tầng 10 CSDL cô lập, 144 bảng, Outbox/Idempotency & Alembic `0001..0004`) |
| **Phụ trách chính** | **TV2 — Lê Bảo** |
| **Phối hợp thực hiện** | **TV1 — Quan Ngọc Như** & **TV3 — Huỳnh Anh Tuấn** |
| **Khung thời gian** | **N7 – N10** |
| **Ngân sách phân bổ Mã C** | **11,20 triệu đồng** |
| **Hệ quản trị & Công nghệ** | **PostgreSQL 16 (`pgvector/pgvector:pg16`)** · `pgvector` HNSW + FTS GIN · SQL thuần *(0 Prisma ORM)* · SQLAlchemy 2.0 + Alembic · `@electric-sql/pglite` WASM Fallback |
| **Quy mô kiểm kê thực tế** | **10 CSDL cô lập · 10 Role `svc_*` · 144 bảng nghiệp vụ (+ `alembic_version`) · 3 Materialized Views · 5 Triggers bất biến** |
| **Cổng kiểm chứng tự động** | `pnpm verify:db` (`scripts/verify-db-isolation.mjs`), `pnpm --filter @atelier/db-client test`, `pnpm git:check-safe` |

---

## Mục lục

1. [Tổng quan Kiến trúc CSDL Cô lập (Database-per-Service)](#1-tổng-quan-kiến-trúc-csdl-cô-lập-database-per-service)
2. [Bảng Kiểm Kê Toàn Bộ 10 CSDL (144 Bảng + `alembic_version`, 3 MVs, 5 Triggers)](#2-bảng-kiểm-kê-toàn-bộ-10-csdl-144-bảng--alembic_version-3-mvs-5-triggers)
3. [Sơ Đồ Thực Thể Quan Hệ (Mermaid `erDiagram`) Theo Miền Nghiệp Vụ](#3-sơ-đồ-thực-thể-quan-hệ-mermaid-erdiagram-theo-miền-nghiệp-vụ)
4. [Cơ Chế Transactional Outbox, Idempotency & Dev PGlite Fallback (`packages/db-client`)](#4-cơ-chế-transactional-outbox-idempotency--dev-pglite-fallback-packagesdb-client)
5. [Quản Trị Migration, Bảo Mật Production & Xoay Vòng Mật Khẩu](#5-quản-trị-migration-bảo-mật-production--xoay-vòng-mật-khẩu)
6. [Bảng Đối Chiếu Sản Phẩm Đợt 2 & Lệnh Kiểm Chứng](#6-bảng-đối-chiếu-sản-phẩm-đợt-2--lệnh-kiểm-chứng)

---

## 1. Tổng quan Kiến trúc CSDL Cô lập (Database-per-Service)

### 1.1. Nguyên tắc Cô lập Vật lý & Phân quyền Tối thiểu (10 DB / 10 Role `svc_*`)

Khác với kiến trúc Monolith dùng chung một lược đồ (dễ rò rỉ dữ liệu nhạy cảm giữa các miền và khóa bảng chéo nhau khi Flash Sale), **TryVibe · Fashion Atelier v9.0** áp dụng nghiêm ngặt mô hình **Database-per-Service** trên cụm **PostgreSQL 16 (`pgvector/pgvector:pg16`)**:

- **10 cơ sở dữ liệu logic độc lập (`ENCODING 'UTF8'`):** `auth_db`, `catalog_db`, `media_db`, `inventory_db`, `cart_db`, `order_db`, `payment_db`, `notify_db`, `tryon_db`, `rag_vector_db`.
- **10 vai trò dịch vụ tối thiểu quyền (`svc_*`):** `svc_auth`, `svc_catalog`, `svc_media`, `svc_inventory`, `svc_cart`, `svc_order`, `svc_payment`, `svc_notify`, `svc_tryon`, `svc_rag`.
- **Không sử dụng khóa ngoại vật lý liên CSDL (No Cross-DB Foreign Keys):** Mọi liên kết chéo miền (ví dụ `orders.user_id`, `order_items.sku_id`, `stock_levels.product_id`, `einvoices.order_id`) đều là tham chiếu UUID logic, đồng bộ nhất quán cuối cùng (Eventual Consistency) qua mô hình **Transactional Outbox → RabbitMQ `atelier.events` → Idempotent Consumer**.
- **Không dùng Prisma ORM trên 8 dịch vụ NestJS:** Toàn bộ 8 dịch vụ NestJS sử dụng SQL thuần chuẩn PostgreSQL 16 thông qua `@atelier/db-client` (`pg.Pool` / `PGlite`) với DDL idempotent (`src/db/schema.sql`) giúp kiểm soát tuyệt đối khóa dòng (`SELECT ... FOR UPDATE`, `FOR UPDATE SKIP LOCKED`), chỉ mục một phần (`WHERE ...`), trigger bất biến và Materialized Views. Riêng dịch vụ Python `services/ai-tryon` dùng SQLAlchemy 2.0 Async + chuỗi migration **Alembic (`0001..0004`)**.

**Bốn lớp khóa phân quyền bắt buộc trong `infra/sql/init-isolated-dbs.sql`:**

| Lớp bảo vệ | Câu lệnh PostgreSQL 16 thực thi | Hiệu lực cô lập |
| :--- | :--- | :--- |
| **1. Vai trò tối thiểu quyền** | `CREATE ROLE svc_* WITH LOGIN PASSWORD ... NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT` | Chặn tuyệt đối nâng quyền, tạo DB/Role trái phép hoặc kế thừa quyền từ nhóm khác |
| **2. Chặn kết nối chéo cấp Database** | `ALTER DATABASE <db> OWNER TO svc_*;` · `REVOKE ALL ON DATABASE <db> FROM PUBLIC;` · `GRANT CONNECT, TEMP ON DATABASE <db> TO svc_*;` | Mọi nỗ lực kết nối chéo (như `svc_order -> auth_db` hay `svc_tryon -> auth_db`) bị PostgreSQL từ chối ngay ở bước bắt tay (`permission denied for database`) |
| **3. Cô lập lược đồ `public`** | `\connect <db>` → `REVOKE ALL ON SCHEMA public FROM PUBLIC;` · `ALTER SCHEMA public OWNER TO svc_*;` · `GRANT ALL ON SCHEMA public TO svc_*;` | Loại bỏ quyền đọc/tạo đối tượng mặc định của `PUBLIC` trong lược đồ `public` của từng DB |
| **4. Khóa quyền mặc định bảng tương lai** | `ALTER DEFAULT PRIVILEGES FOR ROLE svc_* IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;` | Mọi bảng/view/MV mới sinh ra sau khi chạy migration tự động bị khóa khỏi `PUBLIC` |

> **Kỹ thuật khởi tạo Idempotent:** Vì PostgreSQL cấm thực thi `CREATE DATABASE` bên trong khối giao dịch `DO $$ ... $$`, tệp `infra/sql/init-isolated-dbs.sql` sử dụng kỹ thuật `SELECT 'CREATE DATABASE <db> OWNER <role> ENCODING ''UTF8''' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '<db>')\gexec` kết hợp `\set ON_ERROR_STOP on`. Tiện ích mở rộng `CREATE EXTENSION IF NOT EXISTS vector;` được cài trên `rag_vector_db` (phục vụ `vector(768)` + HNSW) và `catalog_db` (dự phòng mở rộng tìm kiếm ngữ nghĩa).

### 1.2. Ranh giới Zero Direct DB & Quy tắc `transactionalDbConnections === 0`

| Thành phần hệ thống | Cổng | Kết nối PostgreSQL trực tiếp | Cơ chế truy cập dữ liệu & Ranh giới bảo mật |
| :--- | :---: | :---: | :--- |
| **`apps/storefront`** & **`apps/admin-portal`** | `:3000`, `:3001` | **0** | Chỉ gọi qua proxy `/bff/*` tới BFF; Storefront cách ly tuyệt đối 0 tham chiếu giá vốn `cost_price_vnd` hay tài nguyên nội bộ |
| **`apps/bff`** *(Zero-Trust API Gateway)* | `:4000` | **0** | **Zero Direct DB:** Không khai báo bất kỳ biến `*_DATABASE_URL` nào; điều phối hoàn toàn qua HTTP nội bộ (`x-internal-secret` + JWT) và Redis Socket.io Adapter |
| **`services/ai-tryon-worker`** *(Local VTON HD)* | `:4019` | **0** | **Zero Direct DB:** Worker suy luận ảnh thử đồ cục bộ độc lập không giữ thông tin đăng nhập CSDL nghiệp vụ *(lưu ý: trong `docker-compose.prod.yml`, tiến trình `ai-tryon-worker` chạy chế độ `TRYON_ROLE=worker` của `services/ai-tryon` chỉ kết nối `tryon_db` để xử lý hàng đợi RabbitMQ và tự hủy ảnh 15 phút)* |
| **`services/ai-tryon-video-worker`** | `:4029` | **0** | **Zero Direct DB:** Worker xử lý video thử đồ hoàn toàn tách khỏi tầng PostgreSQL |
| **`apps/mcp-copilot`** *(8-Layer AI Copilot)* | `:4010` | **Chỉ `rag_vector_db`** (`svc_rag`) | **Quy tắc `transactionalDbConnections === 0`:** Chỉ đọc/ghi `rag_vector_db` (`rag_documents`, telemetry và 5 bảng Chatbot Stage 9A). **0 kết nối** tới 9 CSDL giao dịch còn lại; mọi thao tác tra cứu tồn kho/đơn hàng hoặc tạo bản nháp HITL (`NHAP_AI`) bắt buộc đi qua `BFF_URL` (`http://bff:4000`) bằng cơ chế **JWT Pass-Through** để thực thi RBAC & Audit Log |

> **Ghi chú đồng sở hữu `rag_vector_db`:** Trên môi trường PostgreSQL chuẩn (Docker/Production), cả `apps/mcp-copilot` (`:4010`) và `services/catalog-lookbook` (`:4002`, mô-đun `CatalogRagService` lập chỉ mục sản phẩm/chính sách) cùng sử dụng role `svc_rag` vào `rag_vector_db`. Khi chạy cục bộ không có Docker (fallback PGlite WASM), `mcp-copilot` tách thư mục dữ liệu riêng (`rag_vector_db_copilot`) để tránh khóa tệp WASM giữa hai tiến trình.

### 1.3. Sơ đồ Kiến trúc 10 CSDL Cô lập & Kiểm soát Chặn Truy cập Chéo

```mermaid
flowchart LR
    subgraph ZERO_DB["Tầng Biên & Worker (Zero Direct DB)"]
        SF["Storefront :3000"]
        ADM["Admin Portal :3001"]
        BFF["Zero-Trust BFF :4000\n0 PG Connections"]
        VTON_W["ai-tryon-worker :4019\nZero Direct DB"]
        VID_W["ai-tryon-video-worker :4029\nZero Direct DB"]
    end

    subgraph SVC["10 Dịch Vụ Nghiệp Vụ & AI"]
        S1["auth-customer :4001"]
        S2["catalog-lookbook :4002"]
        S3["media-pipeline :4003"]
        S4["inventory :4004"]
        S5["cart-outfit :4005"]
        S6["order-rma :4006"]
        S7["payment-promo :4007"]
        S8["notify-review :4008"]
        S9["ai-tryon :4009 (Python)"]
        S10["mcp-copilot :4010\ntransactionalDbConnections = 0"]
    end

    subgraph PG16["PostgreSQL 16 (pgvector/pgvector:pg16) · REVOKE PUBLIC"]
        D1["auth_db\nsvc_auth · 16 bảng · 1 trg"]
        D2["catalog_db\nsvc_catalog · 20 bảng"]
        D3["media_db\nsvc_media · 2 bảng"]
        D4["inventory_db\nsvc_inventory · 36 bảng · 2 MVs"]
        D5["cart_db\nsvc_cart · 3 bảng"]
        D6["order_db\nsvc_order · 14 bảng · 1 MV"]
        D7["payment_db\nsvc_payment · 27 bảng · 4 trgs"]
        D8["notify_db\nsvc_notify · 12 bảng"]
        D9["tryon_db\nsvc_tryon · 6 bảng + Alembic"]
        D10["rag_vector_db\nsvc_rag · 8 bảng · HNSW+GIN"]
    end

    SF --> BFF
    ADM --> BFF
    BFF --> S1
    BFF --> S2
    BFF --> S3
    BFF --> S4
    BFF --> S5
    BFF --> S6
    BFF --> S7
    BFF --> S8
    BFF --> S9
    BFF --> S10

    S9 --> VTON_W
    S9 --> VID_W
    S10 -->|"JWT Pass-Through"| BFF

    S1 -->|"svc_auth"| D1
    S2 -->|"svc_catalog"| D2
    S2 -->|"svc_rag (Index RAG)"| D10
    S3 -->|"svc_media"| D3
    S4 -->|"svc_inventory"| D4
    S5 -->|"svc_cart"| D5
    S6 -->|"svc_order"| D6
    S7 -->|"svc_payment"| D7
    S8 -->|"svc_notify"| D8
    S9 -->|"svc_tryon"| D9
    S10 -->|"svc_rag ONLY"| D10

    S6 -.->|"DENIED · REVOKE PUBLIC"| D1
    S9 -.->|"DENIED · REVOKE PUBLIC"| D1
    S10 -.->|"DENIED · 0 Transactional DB"| D4
```

---

## 2. Bảng Kiểm Kê Toàn Bộ 10 CSDL (144 Bảng + `alembic_version`, 3 MVs, 5 Triggers)

### 2.1. Bảng Tổng Hợp Kiểm Kê 10 CSDL Cô lập

Tất cả số lượng bảng, Materialized View và Trigger dưới đây đã được đối chiếu trực tiếp 100% với 9 tệp `schema.sql`, `infra/sql/init-isolated-dbs.sql` và chuỗi Alembic `0001..0004` đang hiện hữu trên nhánh làm việc Đợt 2:

| STT | Cơ sở dữ liệu | Role tối thiểu quyền | Dịch vụ chủ quản & Cổng | Số bảng | MVs / Triggers | Nguồn DDL / Migration | Ràng buộc & Điểm nhấn kỹ thuật |
| :-: | :--- | :--- | :--- | :-: | :-: | :--- | :--- |
| **1** | `auth_db` | `svc_auth` | `services/auth-customer` (`:4001`) | **16** | `0 MV` · **1 Trg** | `services/auth-customer/src/db/schema.sql` | Token family rotation, 2FA, Loyalty `CHECK >= 0`, **Trigger append-only `loyalty_point_ledger`**, RFM & Wishlist |
| **2** | `catalog_db` | `svc_catalog` | `services/catalog-lookbook` (`:4002`) | **20** | `0 MV` · `0 Trg` | `services/catalog-lookbook/src/db/schema.sql` | Phân cấp Brand/Copyright/Line/SPU/Variant/SKU, Lookbook Hotspots (`0–100%`), Editorial CMS, `Outbox` + `Processed` |
| **3** | `media_db` | `svc_media` | `services/media-pipeline` (`:4003`) | **2** | `0 MV` · `0 Trg` | `services/media-pipeline/src/db/schema.sql` | `CHECK` 10 loại `asset_type`, tọa độ neo móc treo Sào 3D (`hanger_anchor_y = 0.14`, `bounding_box_jsonb`) |
| **4** | `inventory_db` | `svc_inventory` | `services/inventory` (`:4004`) | **36** | **2 MVs** · `0 Trg` | `services/inventory/src/db/schema.sql` | `stock_levels` (`CHECK >= 0` + optimistic `version`), TTL reservations, WAC + FIFO lots, chuyển kho 2 bước, 22 bảng B2B P2P, **2 BI MVs** |
| **5** | `cart_db` | `svc_cart` | `services/cart-outfit` (`:4005`) | **3** | `0 MV` · `0 Trg` | `services/cart-outfit/src/db/schema.sql` | Dual owner (`user_id`/`guest_session_id`), unique index hàm `COALESCE(bundle_group_id, '')`, phối đồ `share_code` |
| **6** | `order_db` | `svc_order` | `services/order-rma` (`:4006`) | **14** | **1 MV** · `0 Trg` | `services/order-rma/src/db/schema.sql` | `idempotency_key UNIQUE`, vận đơn tách kiện **1:N**, đối soát COD, RMA, P&L 4 tầng, **1 BI MV** (`mv_bi_daily_pnl_summary`) |
| **7** | `payment_db` | `svc_payment` | `services/payment-promo` (`:4007`) | **27** | `0 MV` · **4 Trgs** | `services/payment-promo/src/db/schema.sql` | `flash_sold <= flash_quota`, cấp số liên tục `FOR UPDATE`, **4 Triggers `TAX_DOCUMENT_IMMUTABLE`**, KOL 4 bậc + PIT |
| **8** | `notify_db` | `svc_notify` | `services/notify-review` (`:4008`) | **12** | `0 MV` · `0 Trg` | `services/notify-review/src/db/schema.sql` | Đánh giá + Ollama sentiment, 6 luồng Remarketing tự động, quiet hours `22:00–08:00`, Zero-PII `tryon_demand_events` |
| **9** | `tryon_db` | `svc_tryon` | `services/ai-tryon` (`:4009`, Python) | **6** *(+ `alembic_version`)* | `0 MV` · `0 Trg` | `services/ai-tryon/alembic/versions/0001..0004` | **Privacy TTL 15 phút** (`privacy_consent`, `expires_at`, `is_purged`, partial idx), `estimated_cost_usd = 0.0`, đồng bộ 7 cột Phase-5 |
| **10** | `rag_vector_db` | `svc_rag` | `apps/mcp-copilot` (`:4010`) + `catalog-lookbook` RAG | **8** | `0 MV` · `0 Trg` | `init-isolated-dbs.sql` + `002_rag_hnsw_versioning.sql` + `apps/mcp-copilot/src/db/schema.sql` | `vector(768)` **HNSW** (`m=16, ef_construction=64`) + **FTS GIN**, Stage 9A Chatbot HITL + mã hóa PII **AES-256-GCM** |
| **TỔNG** | **10 CSDL** | **10 Role** | **10 dịch vụ kết nối DB** | **144** *(+ `alembic_version`)* | **3 MVs · 5 Trgs** | **100% Idempotent DDL & Alembic** | **0 Prisma ORM · 0 Cross-DB FK · 0 Direct DB ở BFF/Workers** |

### 2.2. Chi Tiết Danh Mục 144 Bảng Theo Từng Cơ Sở Dữ Liệu

#### 2.2.1. `auth_db` (`svc_auth` — 16 bảng, 1 Trigger bất biến)
- **Định danh & Liên kết OAuth (2 bảng):**
  - `users`: Tài khoản lõi (`email UNIQUE`, `phone UNIQUE`, soft-delete `is_active`/`deleted_at`, `auth_provider`, `permission_version`, `loyalty_tier`, `cod_trust_score = 100`, `referral_code` unique partial index, `marketing_email_opt_in`, `marketing_zns_opt_in`).
  - `user_oauth_accounts`: Liên kết OAuth (`CHECK (provider IN ('GOOGLE', 'GITHUB'))`, `UNIQUE (provider, provider_account_id)`, `UNIQUE (user_id, provider)`).
- **RBAC, Phiên xác thực & 2FA (6 bảng):**
  - `roles`, `permissions`, `role_permissions` (`PK (role_id, permission_id)`), `user_roles` (`PK (user_id, role_id)`).
  - `auth_sessions`: Xoay vòng refresh token chống tái sử dụng (`refresh_token_hash UNIQUE`, `token_family_id`, `csrf_token`, `last_access_jti`, `mfa_verified`, `revoked`).
  - `two_factor_auth`: Xác thực 2 lớp (`method IN ('TOTP', 'EMAIL_OTP')`, `totp_secret_encrypted`, `recovery_codes_jsonb`).
- **Hồ sơ khách hàng, Hạn mức Try-On & Nhật ký kiểm toán (4 bảng):**
  - `customer_addresses`, `customer_body_profiles` (`fit_preference IN ('SLIM', 'REGULAR', 'RELAXED')`), `tryon_quotas` (`daily_limit = 5`, `used_today`, `reset_at`), `audit_logs` (`actor_type IN ('USER', 'AI_COPILOT', 'SYSTEM')`, `before_jsonb`, `after_jsonb`, `correlation_id`).
- **Loyalty Stage 8, Phân khúc RFM & Danh sách yêu thích (4 bảng):**
  - `loyalty_wallets`: 5 ràng buộc `CHECK >= 0` (`available_points`, `pending_points`, `lifetime_earned_points`, `lifetime_spent_points`, `lifetime_spend_vnd`), 4 hạng (`BRONZE`, `SILVER`, `GOLD`, `DIAMOND`).
  - `loyalty_point_ledger`: Sổ cái điểm chỉ ghi thêm (`tx_type` gồm 7 loại từ `EARN_ORDER` đến `CLAWBACK_RMA`/`ADMIN_ADJUST`, `CHECK (balance_after >= 0)`, `idempotency_key UNIQUE`, **Trigger `trg_loyalty_point_ledger_append_only`** chặn mọi lệnh `UPDATE`/`DELETE`).
  - `customer_rfm_snapshots`: Điểm RFM (`r_score`, `f_score`, `m_score BETWEEN 1 AND 5`, 6 phân khúc `CHAMPIONS`/`LOYAL`/`POTENTIAL`/`AT_RISK`/`HIBERNATING`/`NEW_VIP`).
  - `customer_wishlists`: `UNIQUE (user_id, product_id)`, `price_at_save_vnd >= 0`, cờ `price_drop_alert_enabled`.

#### 2.2.2. `catalog_db` (`svc_catalog` — 20 bảng)
- **Phân loại, Bảng Size & Thương hiệu / Bản quyền (5 bảng):** `categories` (cây cha-con `parent_id`, SEO), `size_charts` (`measurements_jsonb`, `stretch_level`), `brands` (`IN_HOUSE_ATELIER`/`PARTNER_BRAND`/`LIMITED_COLLAB`), `copyrights` (`ngay_het_han`, `ACTIVE`/`EXPIRED`/`REVOKED`), `brand_product_lines` (`UNIQUE(brand_id, slug)`, `enable_3d_rack`).
- **Cây Sản phẩm SPU / Biến thể / SKU (3 bảng):** `products` (`is_tryon_enabled`, `tryon_flat_verified`, `fit_stats_jsonb`, `license_expires_at`), `product_variants` (URL ảnh Lookbook, Sào 3D mặt trước/sau, lớp Studio phối đồ `layer_spec_jsonb`), `skus` (`sku_code UNIQUE`, `base_price_vnd`, `sale_price_vnd`, `cost_price_vnd`, `barcode`, `is_returnable`).
- **Lookbook, Editorial CMS & Bao bì (7 bảng):** `occasion_lookbooks`, `occasion_lookbook_items` (`UNIQUE(occasion_id, product_id)`), `seasonal_collections`, `lookbook_hotspots` (`CHECK (pin_x_pct >= 0 AND pin_x_pct <= 100)`, `CHECK (pin_y_pct >= 0 AND pin_y_pct <= 100)`), `editorial_articles` (5 trạng thái CMS + `auto_expire_with_campaign`), `packaging_options`, `homepage_campaigns` (`privacy_guarantee_minutes = 15`).
- **Đệ trình NCC, AI Lookbook Studio & Thư viện Media SP (3 bảng):** `supplier_product_submissions`, `lookbook_studio_sessions`, `product_media`.
- **Transactional Outbox & Idempotency (2 bảng):** `outbox_events`, `processed_events` (`PK (consumer_group, event_id)`).

#### 2.2.3. `media_db` (`svc_media` — 2 bảng)
- `media_assets`: Kho siêu dữ liệu tệp MinIO với ràng buộc `CHECK` **10 loại tài sản chuẩn**: `RACK_CUTOUT_2_3`, `STUDIO_LAYER_2_3`, `PACKAGING_LAYER`, `TRYON_FLAT_3_4`, `LOOKBOOK_PHOTO`, `HERO_VIDEO`, `HERO_POSTER`, `EDITORIAL_PHOTO`, `PAYMENT_ADVICE`, `PROMO_POSTER`; trạng thái `PENDING`/`READY`/`REJECTED`.
- `asset_spatial_metadata`: Quan hệ 1:1 (`asset_id PK FK ON DELETE CASCADE`), lưu điểm neo móc treo Sào 3D (`hanger_anchor_x = 0.5`, `hanger_anchor_y = 0.14`), `bounding_box_jsonb` (`shoulderY/waistY/hipY/hemY`) và `layer_z_hint = 10`.

#### 2.2.4. `inventory_db` (`svc_inventory` — 36 bảng, 2 Materialized Views)
- **Kho hàng, Tồn kho, Giữ chỗ TTL & Sổ cái (6 bảng):**
  - `warehouses` (`CENTRAL`/`SHOWROOM`, `supports_2h_delivery`).
  - `stock_levels` (`PK (sku_id, warehouse_id)`, **6 ràng buộc `CHECK >= 0`** cho `available_qty`, `reserved_qty`, `committed_qty`, `in_transit_qty`, `damaged_qty`, `safety_threshold`, kết hợp cột khóa lạc quan **`version`**).
  - `stock_reservations` (`idempotency_key UNIQUE`, `CHECKOUT`/`SIZE_EXCHANGE`, trạng thái `ACTIVE`/`COMMITTED`/`RELEASED`/`EXPIRED`, TTL `expires_at`, partial index `idx_stock_res_active_exp WHERE status = 'ACTIVE'`), `stock_reservation_items` (`qty > 0`).
  - `inventory_outbound_shipments` (`idempotency_key PK` chống trừ kho kép giữa HTTP & RabbitMQ `order.shipped`).
  - `inventory_ledger` (14 mã lý do từ `INITIAL_SEED`, `RESERVE`, `COMMIT`, `OUTBOUND_SHIP`, `GRN_INBOUND`, `RMA_RESTOCK`, `OUTBOUND_RTV` tới `TRANSFER_IN`, lưu `unit_cost_vnd`, `wac_after_vnd`).
- **Định giá Giá vốn Moving WAC & Lô nhập FIFO (2 bảng):**
  - `sku_valuations` (`PK (sku_id, warehouse_id)`, các cột tồn & giá vốn `CHECK >= 0`).
  - `inventory_cost_lots` (truy vết từng lô `batch_code`, partial index FIFO `idx_inventory_cost_lots_fifo_open ON (sku_id, warehouse_id, received_at ASC) WHERE remaining_qty > 0`).
- **Điều chuyển kho 2 bước (2 bảng):** `warehouse_transfer_orders` (`CHECK (from_warehouse_id <> to_warehouse_id)`, 6 trạng thái từ `DRAFT` → `IN_TRANSIT` → `COMPLETED`), `warehouse_transfer_items` (`lot_allocations_jsonb`).
- **Thu mua B2B Procure-to-Pay toàn trình (22 bảng):**
  - *6 bảng P2P lõi:* `suppliers` (KYC/MST/ngân hàng/`VAT_ENTERPRISE`/`HOUSEHOLD_WORKSHOP`/SLA Tier `A–D`), `purchase_orders` (18 trạng thái từ `NHAP_AI`/`PO_DRAFT` tới `MATCHING_3WAY`/`AP_APPROVED`/`COMPLETED`/`CANCELLED`, `PLANNED_PO`/`DIRECT_GRN`), `purchase_order_items`, `goods_receipts` (4 thành phần chi phí nhập khẩu/vận chuyển Landed Cost `CHECK >= 0`), `goods_receipt_items` (`landed_unit_cost_vnd`), `supplier_payables` (AP + khấu trừ đặt cọc & debit note).
  - *16 bảng P2P mở rộng Stage 6.3:* `supplier_sku_catalog` (`UNIQUE(supplier_id, sku_id)`, `moq > 0`), `supplier_price_tiers` (`max_qty IS NULL OR max_qty >= min_qty`), `rfq_requests`, `rfq_items`, `rfq_quotes` (`UNIQUE(rfq_id, supplier_id)`), `rfq_quote_items`, `po_revisions` (`UNIQUE(po_id, revision_no)`), `supplier_shipments` (ASN), `supplier_shipment_items`, `supplier_invoices` (đối soát 3 chiều PO–GRN–Invoice, `UNIQUE(supplier_id, invoice_number)`), `return_to_vendor_orders` (RTV), `rtv_items`, `supplier_debit_notes`, `supplier_payment_installments` (`DEPOSIT`/`INSTALLMENT`/`FINAL_SETTLEMENT`), `supplier_statements` (`UNIQUE(supplier_id, period_ym)`), `supplier_sla_snapshots` (OTIF, `UNIQUE(supplier_id, period_ym)`).
- **Transactional Outbox & Idempotency (2 bảng):** `outbox_events`, `processed_events`.
- **Kho dữ liệu BI Tồn kho & Hiệu quả NCC Stage 9B (2 bảng + 2 Materialized Views):**
  - `bi_sku_inventory_health_facts` (`PK (sku_id, warehouse_code)`, 6 KPI: STR%, Inventory Turnover, DOI, Aging 4 khung `0–30 / 31–60 / 61–90 / 90+`, GMROI, ROP) → **`mv_bi_sku_inventory_health`**.
  - `bi_supplier_profitability_facts` (`supplier_id PK FK`) → **`mv_bi_supplier_profitability`**.

#### 2.2.5. `cart_db` (`svc_cart` — 3 bảng)
- `carts`: Giỏ hàng gắn `owner_key UNIQUE` (hỗ trợ cả `user_id` và `guest_session_id`), tùy chọn hộp quà `packaging_option_id` & `gift_note`.
- `cart_items`: Chi tiết mặt hàng (`qty > 0`, `from_ai_tryon`), bảo vệ chống trùng lặp dòng sản phẩm/combo bằng chỉ mục duy nhất biểu thức **`uq_cart_items_cart_sku_bundle ON (cart_id, sku_id, COALESCE(bundle_group_id, ''))`**.
- `saved_outfits`: Bộ phối đồ lưu từ Studio (`share_code UNIQUE`, `slots_jsonb`).

#### 2.2.6. `order_db` (`svc_order` — 14 bảng, 1 Materialized View)
- **Đơn hàng, Vận đơn 1:N & Đối soát COD (7 bảng):**
  - `orders`: `order_code UNIQUE`, `idempotency_key UNIQUE`, `reservation_expires_at`, `edit_version`, ràng buộc 6 phương thức thanh toán (`COD`, `VIETQR`, `VNPAY`, `MOMO`, `CASH`, `POS_CARD`) và 5 đơn vị vận chuyển (`GHN`, `GHTK`, `AHAMOVE_2H`, `PICKUP`, `VIETTEL_POST`), đầy đủ trường UTM/Affiliate/Loyalty/VAT/Seeding COGS.
  - `order_items` (`qty > 0`, `cancelled_qty >= 0`, `unit_cost_snapshot_vnd`, `cogs_total_vnd`).
  - `shipments` (thiết kế **1:N** nhiều vận đơn trên 1 đơn hàng để tách kiện theo kho, `tracking_code UNIQUE`, `cod_reconciliation_status`), `shipment_items` (`UNIQUE(shipment_id, order_item_id)`).
  - `order_edit_history` (`UNIQUE(order_id, version_no)`), `cod_settlement_batches` (`batch_code UNIQUE`), `cod_settlement_lines` (`MATCHED`/`AMOUNT_MISMATCH`/`NOT_FOUND`/`ALREADY_SETTLED`).
- **Đổi trả & Bảo hành RMA (2 bảng):** `rma_requests` (`rma_code UNIQUE`, `restock_cogs_reversal_vnd`, `rma_shrinkage_loss_vnd`, `replacement_order_id`), `rma_items` (`qty > 0`).
- **Outbox, Idempotency & Webhook Vận chuyển (3 bảng):** `outbox_events`, `processed_events`, `processed_shipping_webhooks` (`event_id PK`).
- **Kho dữ liệu BI P&L 4 tầng Stage 9B (2 bảng + 1 Materialized View):**
  - `bi_daily_order_counts` (`PK (report_date, order_channel)`).
  - `bi_daily_pnl_facts` (unique grain 6 chiều `report_date, order_channel, sku_id, category_id, seasonal_collection_id, supplier_id` lưu đủ thác P&L 4 tầng: GMV → Doanh thu thuần → Lợi nhuận gộp → Lợi nhuận đóng góp) → **`mv_bi_daily_pnl_summary`** (xử lý > 10.000 đơn không cắt xén).

#### 2.2.7. `payment_db` (`svc_payment` — 27 bảng, 4 Triggers bất biến)
- **Giao dịch Thanh toán & Webhook (2 bảng):** `payment_transactions` (`idempotency_key UNIQUE`, `CHARGE`/`REFUND`, `amount_vnd >= 0`, `gateway_fee_vnd >= 0`, hỗ trợ xử lý thanh toán trễ `LATE_SUCCEEDED`), `processed_webhooks` (`PK (provider, provider_event_id)`).
- **Biên lai Điện tử & Hóa đơn Điện tử NĐ 123/2020/NĐ-CP · TT 78/2021/TT-BTC (6 bảng + 4 Triggers):**
  - `receipt_sequences` (cấp số biên lai liên tục không nhảy cóc theo năm qua khóa dòng `SELECT ... FOR UPDATE`), `payment_receipts` (`receipt_number UNIQUE`, `hmac_signature`, `public_verify_token UNIQUE`, 3 partial unique index chống cấp trùng).
  - `einvoice_series` (dải ký hiệu mặc định `1C26TTR`, `current_seq <= 99999999`, VAT `0/5/8/10%`), `einvoices` (`UNIQUE(symbol, invoice_number)`, partial unique index `uq_einvoices_order_original_active`, `cqt_code`, `xml_sha256`, `form_04ss_ref`), `einvoice_items` (`UNIQUE(einvoice_id, line_no)`, phân bổ chiết khấu voucher/combo/loyalty), `einvoice_audit_logs`.
- **Khuyến mãi, Chiến dịch, Flash Sale & Hero Stage (11 bảng):**
  - `promotions` (HITL `NHAP_AI`/`PENDING_HITL_APPROVAL`, Margin Guard `min_margin_guard_pct DEFAULT 15`, `stacking_group IN ('PRODUCT', 'SHIPPING', 'EXCLUSIVE')`, `budget_cap_vnd >= 0`), `voucher_redemptions` (partial unique `uq_voucher_redemptions_active_promo_order`), `voucher_code_pools`.
  - `marketing_campaigns` (`CHECK (ends_at > starts_at)`), `flash_sale_events` (`CHECK (ends_at > starts_at)`), `flash_sale_items` (**ràng buộc cứng chống bán lố `CHECK (flash_sold >= 0 AND flash_sold <= flash_quota)`**, `UNIQUE(flash_sale_id, sku_id)`), `flash_sale_reservations` (`UNIQUE(flash_sale_item_id, order_id)`).
  - `promo_banners`, `hero_stage_slots` (`CAMPAIGN_TAKEOVER`/`DEFAULT_FALLBACK`), `hero_stage_metrics` (`PK (slot_id, metric_date)`), `social_posts`.
- **Hệ sinh thái KOL / Affiliate 4 bậc & True Net ROAS (6 bảng):** `kol_affiliates` (`NANO`/`MICRO`/`MACRO`/`AMBASSADOR`, `commission_rate_bps <= 5000`), `referral_clicks`, `affiliate_commission_ledger` (`UNIQUE(affiliate_id, order_id)`, khóa đối soát 14 ngày `unlock_after_at` & clawback RMA), `kol_campaign_assignments` (`UNIQUE(campaign_id, affiliate_id)`), `kol_seeding_shipments`, `kol_payout_settlements` (khấu trừ thuế TNCN `pit_tax_withheld_vnd`, payload VietQR).
- **Transactional Outbox & Idempotency (2 bảng):** `outbox_events`, `processed_events`.

#### 2.2.8. `notify_db` (`svc_notify` — 12 bảng)
- **Đánh giá & Nhật ký gửi tin (2 bảng):** `product_reviews` (`order_item_id UNIQUE`, `rating BETWEEN 1 AND 5`, `fit_feedback`, điểm cảm xúc Ollama `sentiment_score`/`sentiment_label`), `notification_logs` (`UNIQUE (event_id, channel)`, kênh `EMAIL`/`ZALO_ZNS`/`SMS`).
- **Remarketing 6 Luồng Tự động & Tùy chọn Khách hàng Stage 8 (8 bảng):** `automation_flows` (6 luồng mặc định: `ABANDONED_CART`, `TRYON_SCARCITY_2H`, `BACK_IN_STOCK`, `WISHLIST_PRICE_DROP`, `POST_DELIVERY_REVIEW`, `VIP_WINBACK`), `automation_enrollments` (`UNIQUE(flow_code, dedupe_key)`), `back_in_stock_subscriptions` (`UNIQUE(sku_id, email)`), `price_drop_subscriptions` (`UNIQUE(user_id, product_id)`), `marketing_broadcasts`, `customer_channel_preferences` (`max_mkt_per_week BETWEEN 0 AND 20`, khung giờ yên tĩnh `22:00–08:00`), `newsletter_subscribers` (`UNIQUE(email)`), `tryon_demand_events` (tín hiệu nhu cầu Zero-PII không lưu ảnh cho luồng `TRYON_SCARCITY_2H`).
- **Transactional Outbox & Idempotency (2 bảng):** `outbox_events`, `processed_events`.

#### 2.2.9. `tryon_db` (`svc_tryon` — 6 bảng nghiệp vụ + `alembic_version`)
- `temp_user_images`: Lưu siêu dữ liệu ảnh tạm người dùng (`privacy_consent`, `sha256_hash`, `minio_object_key`, `pose_score`, `expires_at`, `is_purged`, `purged_at`), có chỉ mục kép `(is_purged, expires_at)` và chỉ mục lọc một phần `idx_temp_user_images_unpurged_expires (expires_at) WHERE is_purged = false` (Alembic `0003`) phục vụ worker tự hủy sau **15 phút**.
- `tryon_sessions`: Quản lý phiên thử đồ (`temp_image_id FK CASCADE`, `mode`, `upper/lower/one_piece_product_id`, `progress_pct`, `step_order`, `total_steps`), bao gồm đầy đủ **7 cột Phase-5** được đồng bộ trong Alembic `0004_sync_tryon_session_phase5_columns` (`provider_display_badge`, `error_code`, `cache_key` + `ix_tryon_sessions_cache_key`, `lighting_preset`, `expires_at`, `is_purged`, `purged_at`).
- `tryon_jobs`: Nhật ký từng tác vụ suy luận (`session_id FK CASCADE`, `cache_hash`, `estimated_cost_usd = 0.0` thực thi cam kết Local AI 0đ, `api_latency_ms`).
- `tryon_results`: Ảnh kết quả (`session_id UNIQUE FK CASCADE`, `result_object_key`, `expires_at`, `is_purged`, `satisfaction_rating`).
- `saved_tryon_looks`: Bộ thử đồ khách chủ động lưu (`owner_key`, `session_id FK CASCADE`, `upper/lower/one_piece_sku_id`).
- `tryon_demand_events`: Tín hiệu nhu cầu thử đồ (`product_id`, `sku_id`, `sku_code` & `size_code` từ Alembic `0002`, `signal_type`).
- *(Bảng siêu dữ liệu di trú)* `alembic_version`: Lưu mã phiên bản hiện hành (`0004_sync_tryon_session_phase5_columns`).

#### 2.2.10. `rag_vector_db` (`svc_rag` — 8 bảng)
- **Kho Tri thức Hybrid RAG (1 bảng — `init-isolated-dbs.sql` & `002_rag_hnsw_versioning.sql`):** `rag_documents` với cột `embedding vector(768)` (mô hình cục bộ Ollama `nomic-embed-text`), phiên bản & phân mảnh (`version`, `is_active`, `parent_doc_id`, `chunk_index`, `embedding_status`, `embedding_model`), chỉ mục vector **HNSW** (`idx_rag_documents_embedding_hnsw USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`) và chỉ mục toàn văn **FTS GIN** (`idx_rag_documents_fts_simple`).
- **Telemetry & Phản hồi AI Copilot (2 bảng — khởi tạo bởi `PgVectorRagStore`, mở rộng forensics Stage 9A):** `ai_telemetry_events` (bổ sung 6 cột điều tra `user_id`, `session_id`, `blocked_layer`, `matched_rules_jsonb`, `prompt_redacted`, `metadata_jsonb`), `ai_copilot_feedback`.
- **Quản trị Phiên Chatbot Đa kênh & HITL Stage 9A (5 bảng — `apps/mcp-copilot/src/db/schema.sql`):** `chat_sessions` (kênh `STOREFRONT`/`ADMIN_MCP`/`PARTNER`, 6 trạng thái, `ai_muted`, `anonymized_at`), `chat_messages` (`UNIQUE(session_id, seq_no)`, `content_redacted`, `content_encrypted_ref` mã hóa PII bằng **AES-256-GCM**, `rag_citations_jsonb`), `chat_tool_traces` (audit gọi MCP tool & quyết định HITL `NONE`/`PENDING`/`APPROVED`/`REJECTED`), `chat_handover_events` (8 loại sự kiện chuyển giao AI ↔ nhân viên), `chat_feedback_annotations` (gán nhãn `CHINH_XAC`/`AO_GIAC`/`THIEU_TRI_THUC_RAG`/`SAI_CHINH_SACH` & promote sang `rag_documents`).

### 2.3. Tổng Hợp 5 Triggers Bất Biến & 3 Materialized Views Phân Tích BI

#### A. 5 Triggers Bất Biến Cấp CSDL (Hard Database Invariants)

| STT | CSDL | Bảng áp dụng | Tên Trigger | Hàm thực thi | Quy tắc cưỡng chế ở tầng PostgreSQL |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **1** | `auth_db` | `loyalty_point_ledger` | `trg_loyalty_point_ledger_append_only` | `prevent_loyalty_point_ledger_mutation()` | Chặn cứng `BEFORE UPDATE OR DELETE` — sổ cái điểm thưởng chỉ được phép ghi thêm (append-only) |
| **2** | `payment_db` | `payment_receipts` | `trg_payment_receipts_immutable` | `fn_block_immutable_tax_table_mutation()` | Ném ngoại lệ `TAX_DOCUMENT_IMMUTABLE` (`ERRCODE = '55000'`) khi có `UPDATE` hoặc `DELETE` trên biên lai điện tử |
| **3** | `payment_db` | `einvoices` | `trg_einvoices_immutable` | `fn_guard_einvoices_immutable()` | Chặn tuyệt đối `DELETE`; đóng băng 25 cột tài chính/thuế sau khi đạt `CQT_SIGNED`; khóa trạng thái kết thúc `REPLACED`/`CANCELLED`; bắt buộc `form_04ss_ref` + `adjustment_reason` khi hủy theo TT 78 |
| **4** | `payment_db` | `einvoice_items` | `trg_einvoice_items_immutable` | `fn_block_immutable_tax_table_mutation()` | Ném `TAX_DOCUMENT_IMMUTABLE` (`ERRCODE = '55000'`) cấm sửa/xóa chi tiết dòng hàng hóa đơn điện tử |
| **5** | `payment_db` | `einvoice_audit_logs` | `trg_einvoice_audit_logs_immutable` | `fn_block_immutable_tax_table_mutation()` | Ném `TAX_DOCUMENT_IMMUTABLE` (`ERRCODE = '55000'`) cấm sửa/xóa nhật ký kiểm toán hóa đơn điện tử |

#### B. 3 Materialized Views Phân Tích BI (Hỗ trợ `REFRESH MATERIALIZED VIEW CONCURRENTLY`)

| STT | CSDL | Tên Materialized View | Bảng Fact nguồn | Unique Index cho `CONCURRENTLY` | Mục đích phân tích BI Stage 9B |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **1** | `inventory_db` | `mv_bi_sku_inventory_health` | `bi_sku_inventory_health_facts` | `uq_mv_bi_sku_inventory_health_sku_wh (sku_id, warehouse_code)` | 6 KPI sức khỏe tồn kho (STR%, Turnover, DOI, Aging 4 khung, GMROI, ROP) phục vụ gợi ý đặt PO & xả hàng tồn lâu |
| **2** | `inventory_db` | `mv_bi_supplier_profitability` | `bi_supplier_profitability_facts` | `uq_mv_bi_supplier_profitability_supplier (supplier_id)` | Tổng hợp hiệu quả NCC: giá trị PO/GRN, Landed Cost, tỷ lệ lỗi QC/RTV, OTIF, công nợ AP và `supplier_gmroi` |
| **3** | `order_db` | `mv_bi_daily_pnl_summary` | `bi_daily_pnl_facts` | `uq_mv_bi_daily_pnl_summary_grain (report_date, order_channel, category_id, seasonal_collection_id, supplier_id)` | Báo cáo thác lợi nhuận P&L 4 tầng theo ngày/kênh/danh mục/mùa/NCC không cắt xén dữ liệu khi vượt 10.000 đơn |

---

## 3. Sơ Đồ Thực Thể Quan Hệ (Mermaid `erDiagram`) Theo Miền Nghiệp Vụ

> **Quy ước đọc sơ đồ:** Đường nối liền (`--`) biểu thị **khóa ngoại vật lý (Physical FK)** trong cùng một CSDL cô lập; đường nối nét đứt (`..`) biểu thị **tham chiếu UUID logic liên CSDL** (không tạo FK vật lý xuyên DB nhằm giữ tuyệt đối nguyên tắc Database-per-Service).

### 3.1. Core ERD 1 — Miền Định Danh, Loyalty (`auth_db`) & Danh Mục Sản Phẩm (`catalog_db`)

#### 3.1.1. `auth_db` — Identity, RBAC, 2FA, Loyalty Wallet/Ledger & Wishlist

```mermaid
erDiagram
    users {
        uuid id PK
        varchar email UK
        varchar phone UK
        text password_hash
        varchar full_name
        varchar status "ACTIVE | LOCKED | PENDING"
        boolean mfa_enabled
        int permission_version
        varchar loyalty_tier "BRONZE..DIAMOND"
        int cod_trust_score
        varchar referral_code UK
        boolean is_active
        timestamptz deleted_at
    }
    user_oauth_accounts {
        uuid id PK
        uuid user_id FK
        varchar provider "GOOGLE | GITHUB"
        varchar provider_account_id
        varchar email
    }
    roles {
        uuid id PK
        varchar code UK
        varchar name
    }
    permissions {
        uuid id PK
        varchar code UK
        varchar domain
    }
    user_roles {
        uuid user_id PK
        uuid role_id PK
    }
    role_permissions {
        uuid role_id PK
        uuid permission_id PK
    }
    auth_sessions {
        uuid id PK
        uuid user_id FK
        varchar refresh_token_hash UK
        uuid token_family_id
        varchar csrf_token
        boolean mfa_verified
        timestamptz expires_at
        boolean revoked
    }
    two_factor_auth {
        uuid user_id PK
        varchar method "TOTP | EMAIL_OTP"
        text totp_secret_encrypted
        jsonb recovery_codes_jsonb
        timestamptz verified_at
    }
    customer_addresses {
        uuid id PK
        uuid user_id FK
        varchar recipient_name
        varchar province_code
        varchar street_line
        boolean is_default
    }
    customer_body_profiles {
        uuid user_id PK
        float height_cm
        float weight_kg
        varchar fit_preference "SLIM | REGULAR | RELAXED"
    }
    tryon_quotas {
        uuid user_id PK
        int daily_limit
        int used_today
        timestamptz reset_at
    }
    loyalty_wallets {
        uuid user_id PK
        int available_points "CHECK >= 0"
        int pending_points "CHECK >= 0"
        int lifetime_earned_points "CHECK >= 0"
        bigint lifetime_spend_vnd "CHECK >= 0"
        varchar current_tier
    }
    loyalty_point_ledger {
        uuid id PK
        uuid user_id FK
        varchar tx_type "Append-only trigger"
        int points_delta
        int balance_after "CHECK >= 0"
        varchar idempotency_key UK
        varchar order_code
        timestamptz created_at
    }
    customer_rfm_snapshots {
        uuid user_id PK
        int recency_days
        int frequency_count
        bigint monetary_vnd
        smallint r_score "1..5"
        smallint f_score "1..5"
        smallint m_score "1..5"
        varchar rfm_segment
    }
    customer_wishlists {
        uuid id PK
        uuid user_id FK
        uuid product_id "Logical ref catalog_db"
        uuid preferred_sku_id
        bigint price_at_save_vnd
        boolean price_drop_alert_enabled
    }

    users ||--o{ user_oauth_accounts : "liên kết OAuth"
    users ||--o{ user_roles : "được gán"
    roles ||--o{ user_roles : "áp dụng cho"
    roles ||--o{ role_permissions : "có quyền"
    permissions ||--o{ role_permissions : "cấp cho vai trò"
    users ||--o{ auth_sessions : "quản lý phiên"
    users ||--o| two_factor_auth : "bảo mật 2FA"
    users ||--o{ customer_addresses : "sổ địa chỉ"
    users ||--o| customer_body_profiles : "hồ sơ số đo"
    users ||--o| tryon_quotas : "hạn mức thử đồ"
    users ||--o| loyalty_wallets : "sở hữu ví điểm"
    users ||--o{ loyalty_point_ledger : "sổ cái bất biến"
    users ||--o| customer_rfm_snapshots : "phân khúc RFM"
    users ||--o{ customer_wishlists : "lưu yêu thích"
```

#### 3.1.2. `catalog_db` — Categories, Brands, Products, Variants, SKUs & Lookbooks

```mermaid
erDiagram
    categories {
        uuid id PK
        uuid parent_id FK
        text slug UK
        text name
        int sort_order
        boolean is_active
    }
    size_charts {
        uuid id PK
        uuid category_id FK
        text code UK
        text garment_group
        jsonb measurements_jsonb
    }
    brands {
        uuid id PK
        varchar slug UK
        varchar name
        varchar brand_type "IN_HOUSE | PARTNER | COLLAB"
        boolean is_active
    }
    copyrights {
        uuid id PK
        uuid brand_id FK
        varchar code UK
        varchar licensor_name
        timestamptz ngay_het_han
        varchar status "ACTIVE | EXPIRED | REVOKED"
    }
    brand_product_lines {
        uuid id PK
        uuid brand_id FK
        uuid license_id FK
        varchar code UK
        varchar slug
        varchar name_vi
        boolean enable_3d_rack
    }
    products {
        uuid id PK
        uuid category_id FK
        uuid size_chart_id FK
        uuid brand_id FK
        uuid product_line_id FK
        text slug UK
        text name
        int min_price_vnd
        boolean is_tryon_enabled
        boolean tryon_flat_verified
        text status
    }
    product_variants {
        uuid id PK
        uuid product_id FK
        text color_name
        text color_hex
        text lookbook_main_url
        text rack_front_url
        text studio_layer_url
        jsonb layer_spec_jsonb
    }
    skus {
        uuid id PK
        uuid variant_id FK
        text sku_code UK
        text size_code
        int base_price_vnd
        int sale_price_vnd
        int cost_price_vnd "Admin only"
        boolean in_stock
        boolean is_returnable
    }
    occasion_lookbooks {
        uuid id PK
        text slug UK
        text title
        text palette_bg
        boolean is_dark
    }
    occasion_lookbook_items {
        uuid id PK
        uuid occasion_id FK
        uuid product_id FK
        text slot_label
    }
    lookbook_hotspots {
        uuid id PK
        varchar collection_type "OCCASION | SEASONAL | EDITORIAL"
        uuid collection_id
        uuid product_id FK
        uuid variant_id FK
        uuid sku_id FK
        numeric pin_x_pct "0..100"
        numeric pin_y_pct "0..100"
    }
    product_media {
        uuid id PK
        uuid product_id FK
        uuid variant_id FK
        varchar media_type
        text url
        int sort_order
    }
    lookbook_studio_sessions {
        uuid id PK
        uuid product_id FK
        uuid variant_id FK
        varchar virtual_model_code
        varchar provider_used
        text result_url
    }

    categories ||--o{ categories : "cây cha con"
    categories ||--o{ size_charts : "quy đổi size"
    categories ||--o{ products : "chứa sản phẩm"
    size_charts ||--o{ products : "áp dụng size"
    brands ||--o{ copyrights : "sở hữu bản quyền"
    brands ||--o{ brand_product_lines : "phát hành dòng SP"
    copyrights ||--o{ brand_product_lines : "cấp phép"
    brands ||--o{ products : "thương hiệu"
    brand_product_lines ||--o{ products : "thuộc dòng SP"
    products ||--o{ product_variants : "biến thể màu"
    product_variants ||--o{ skus : "phân rã SKU size"
    occasion_lookbooks ||--o{ occasion_lookbook_items : "phối đồ theo dịp"
    products ||--o{ occasion_lookbook_items : "gắn lookbook"
    products ||--o{ lookbook_hotspots : "ghim mua sắm"
    product_variants ||--o{ lookbook_hotspots : "chọn màu"
    skus ||--o{ lookbook_hotspots : "chọn SKU"
    products ||--o{ product_media : "ảnh lookbook"
    products ||--o{ lookbook_studio_sessions : "tạo ảnh AI Studio"
```

---

### 3.2. Core ERD 2 — Miền Tồn Kho & Thu Mua B2B (`inventory_db`) và Đơn Hàng / Thanh Toán / Hóa Đơn (`order_db` & `payment_db`)

#### 3.2.1. `inventory_db` — Warehouses, Stock Levels, Reservations TTL, Ledger, FIFO/WAC & B2B P2P

```mermaid
erDiagram
    warehouses {
        uuid id PK
        varchar code UK
        varchar name
        varchar type "CENTRAL | SHOWROOM"
        varchar province_code
        boolean supports_2h_delivery
        int priority
    }
    stock_levels {
        uuid sku_id PK
        uuid warehouse_id PK
        uuid product_id
        int available_qty "CHECK >= 0"
        int reserved_qty "CHECK >= 0"
        int committed_qty "CHECK >= 0"
        int in_transit_qty "CHECK >= 0"
        int damaged_qty "CHECK >= 0"
        int version "Optimistic lock"
    }
    stock_reservations {
        uuid id PK
        varchar idempotency_key UK
        varchar reservation_type "CHECKOUT | SIZE_EXCHANGE"
        varchar reference_id
        varchar status "ACTIVE | COMMITTED | RELEASED | EXPIRED"
        timestamptz expires_at "Partial idx ACTIVE"
    }
    stock_reservation_items {
        uuid id PK
        uuid reservation_id FK
        uuid sku_id
        uuid warehouse_id FK
        int qty "CHECK > 0"
    }
    inventory_ledger {
        uuid id PK
        uuid sku_id
        uuid warehouse_id
        int delta_available
        int balance_available_after
        bigint unit_cost_vnd
        bigint wac_after_vnd
        varchar reason "14 enum reasons"
        varchar batch_code
        timestamptz created_at
    }
    sku_valuations {
        uuid sku_id PK
        uuid warehouse_id PK
        int on_hand_qty "CHECK >= 0"
        bigint weighted_avg_cost_vnd "Moving WAC"
        bigint total_inventory_value_vnd
    }
    inventory_cost_lots {
        uuid lot_id PK
        uuid sku_id
        uuid warehouse_id FK
        uuid grn_item_id FK
        uuid supplier_id FK
        varchar batch_code
        int initial_qty
        int remaining_qty "FIFO partial idx > 0"
        bigint landed_unit_cost_vnd
    }
    warehouse_transfer_orders {
        uuid id PK
        varchar transfer_code UK
        uuid from_warehouse_id FK
        uuid to_warehouse_id FK
        varchar status "DRAFT..COMPLETED"
    }
    warehouse_transfer_items {
        uuid id PK
        uuid transfer_order_id FK
        uuid sku_id
        int requested_qty
        int dispatched_qty
        int received_accepted_qty
        jsonb lot_allocations_jsonb
    }
    suppliers {
        uuid id PK
        varchar code UK
        varchar name
        varchar supplier_tax_type "VAT_ENTERPRISE | HOUSEHOLD_WORKSHOP"
        varchar kyc_status
        varchar sla_tier "A | B | C | D"
    }
    purchase_orders {
        uuid id PK
        varchar po_number UK
        uuid supplier_id FK
        uuid warehouse_id FK
        varchar inbound_mode "PLANNED_PO | DIRECT_GRN"
        varchar status "NHAP_AI..COMPLETED"
        bigint total_amount_vnd
    }
    purchase_order_items {
        uuid id PK
        uuid po_id FK
        uuid sku_id
        int ordered_qty
        int received_accepted_qty
        bigint unit_cost_vnd
    }
    goods_receipts {
        uuid id PK
        varchar grn_number UK
        uuid po_id FK
        uuid warehouse_id FK
        bigint freight_cost_vnd
        bigint import_duty_vnd
        bigint packaging_cost_vnd
    }
    goods_receipt_items {
        uuid id PK
        uuid grn_id FK
        uuid po_item_id FK
        uuid sku_id
        int accepted_qty
        int rejected_defect_qty
        varchar batch_code
        bigint landed_unit_cost_vnd
    }
    supplier_invoices {
        uuid id PK
        varchar invoice_number
        uuid supplier_id FK
        uuid po_id FK
        uuid grn_id FK
        bigint total_amount_vnd
        varchar match_status "3-Way Match"
    }
    supplier_payables {
        uuid id PK
        uuid supplier_id FK
        uuid grn_id FK
        uuid po_id FK
        bigint amount_payable_vnd
        bigint debit_offset_vnd
        bigint paid_amount_vnd
        bigint balance_due_vnd
        varchar status
    }
    return_to_vendor_orders {
        uuid id PK
        varchar rtv_number UK
        uuid supplier_id FK
        uuid po_id FK
        uuid grn_id FK
        uuid warehouse_id FK
        varchar status
    }
    supplier_debit_notes {
        uuid id PK
        varchar debit_note_number UK
        uuid supplier_id FK
        uuid rtv_id FK
        uuid payable_id FK
        bigint amount_vnd
        varchar status
    }

    warehouses ||--o{ stock_levels : "lưu tồn kho"
    warehouses ||--o{ stock_reservation_items : "giữ chỗ tại kho"
    stock_reservations ||--o{ stock_reservation_items : "gồm các dòng giữ chỗ"
    warehouses ||--o{ sku_valuations : "tính WAC theo kho"
    warehouses ||--o{ inventory_cost_lots : "quản lý lô FIFO"
    warehouses ||--o{ warehouse_transfer_orders : "xuất và nhập nội bộ"
    warehouse_transfer_orders ||--o{ warehouse_transfer_items : "chi tiết chuyển kho"
    suppliers ||--o{ purchase_orders : "nhận đơn PO"
    warehouses ||--o{ purchase_orders : "kho tiếp nhận"
    purchase_orders ||--o{ purchase_order_items : "dòng hàng đặt mua"
    purchase_orders ||--o{ goods_receipts : "lập phiếu nhập GRN"
    goods_receipts ||--o{ goods_receipt_items : "chi tiết QC nhập kho"
    purchase_order_items ||--o{ goods_receipt_items : "đối chiếu dòng PO"
    goods_receipt_items ||--o{ inventory_cost_lots : "sinh lô giá vốn FIFO"
    suppliers ||--o{ supplier_invoices : "phát hành hóa đơn"
    purchase_orders ||--o{ supplier_invoices : "đối soát 3 chiều"
    goods_receipts ||--o{ supplier_payables : "ghi nhận công nợ AP"
    suppliers ||--o{ supplier_payables : "phải trả NCC"
    suppliers ||--o{ return_to_vendor_orders : "xuất trả RTV"
    return_to_vendor_orders ||--o{ supplier_debit_notes : "phát sinh debit note"
    supplier_payables ||--o{ supplier_debit_notes : "khấu trừ công nợ"
```

#### 3.2.2. `order_db` & `payment_db` — Đơn hàng, Vận đơn 1:N, RMA, Thanh toán, Flash Sale & Hóa đơn Điện tử Bất biến

```mermaid
erDiagram
    orders {
        uuid id PK
        varchar order_code UK
        varchar idempotency_key UK
        uuid user_id "Logical ref auth_db"
        varchar status
        varchar order_channel
        varchar payment_method "6 channels CHECK"
        varchar shipping_method "5 carriers CHECK"
        bigint grand_total_vnd
        bigint loyalty_discount_vnd
        boolean vat_invoice_requested
        int edit_version
        timestamptz reservation_expires_at
    }
    order_items {
        uuid id PK
        uuid order_id FK
        uuid sku_id "Logical ref catalog_db"
        varchar sku_code
        bigint unit_price_vnd
        bigint unit_cost_snapshot_vnd
        int qty "CHECK > 0"
        int cancelled_qty "CHECK >= 0"
    }
    shipments {
        uuid id PK
        uuid order_id FK "1:N multi-parcel"
        varchar warehouse_code
        varchar carrier
        varchar tracking_code UK
        varchar status
        bigint cod_collect_vnd
        varchar cod_reconciliation_status
    }
    shipment_items {
        uuid id PK
        uuid shipment_id FK
        uuid order_item_id FK
        uuid sku_id
        int qty "CHECK > 0"
    }
    cod_settlement_batches {
        uuid id PK
        varchar batch_code UK
        varchar carrier
        bigint total_expected_cod_vnd
        bigint total_actual_cod_vnd
        bigint total_cod_variance_vnd
    }
    cod_settlement_lines {
        uuid id PK
        uuid batch_id FK
        uuid shipment_id FK
        uuid order_id FK
        varchar tracking_code
        varchar match_status
    }
    rma_requests {
        uuid id PK
        varchar rma_code UK
        uuid order_id FK
        varchar rma_type
        varchar status
        bigint refund_amount_vnd
        bigint restock_cogs_reversal_vnd
        bigint rma_shrinkage_loss_vnd
    }
    rma_items {
        uuid id PK
        uuid rma_id FK
        uuid order_item_id FK
        uuid sku_id
        int qty "CHECK > 0"
    }
    payment_transactions {
        uuid id PK
        uuid order_id "Logical ref order_db"
        varchar order_code
        varchar provider
        varchar tx_type "CHARGE | REFUND"
        bigint amount_vnd "CHECK >= 0"
        bigint gateway_fee_vnd "CHECK >= 0"
        varchar status
        varchar idempotency_key UK
    }
    marketing_campaigns {
        uuid id PK
        varchar slug UK
        varchar campaign_type
        varchar status
        timestamptz starts_at
        timestamptz ends_at "CHECK > starts_at"
    }
    flash_sale_events {
        uuid id PK
        uuid campaign_id FK
        varchar code UK
        varchar status
        timestamptz starts_at
        timestamptz ends_at "CHECK > starts_at"
    }
    flash_sale_items {
        uuid id PK
        uuid flash_sale_id FK
        varchar sku_id
        bigint flash_price_vnd
        int flash_quota "CHECK > 0"
        int flash_sold "CHECK <= flash_quota"
        int per_user_limit
    }
    flash_sale_reservations {
        uuid id PK
        uuid flash_sale_id FK
        uuid flash_sale_item_id FK
        varchar order_id "Logical ref order_db"
        varchar user_id
        int qty "CHECK > 0"
        varchar status "RESERVED | CONFIRMED | RELEASED"
    }
    payment_receipts {
        uuid id PK
        varchar receipt_number UK
        uuid order_id "Logical ref order_db"
        varchar receipt_type "Immutable trigger"
        bigint amount_vnd
        varchar hmac_signature
        varchar public_verify_token UK
    }
    einvoice_series {
        uuid id PK
        varchar form_code
        varchar symbol UK "1C26TTR"
        bigint current_seq "FOR UPDATE gap-free"
        numeric default_vat_rate_pct
    }
    einvoices {
        uuid id PK
        uuid series_id FK
        uuid parent_einvoice_id FK
        uuid order_id "Logical ref order_db"
        varchar invoice_kind "ORIGINAL | ADJUSTMENT | REPLACEMENT"
        varchar symbol
        varchar invoice_number
        varchar status "Immutable after CQT_SIGNED"
        bigint grand_total_vnd
        varchar cqt_code
        varchar xml_sha256
    }
    einvoice_items {
        uuid id PK
        uuid einvoice_id FK
        int line_no "Immutable trigger"
        varchar item_name
        numeric qty
        bigint net_amount_before_vat_vnd
        bigint vat_amount_vnd
        bigint line_total_vnd
    }
    einvoice_audit_logs {
        uuid id PK
        uuid einvoice_id FK
        varchar action "Immutable trigger"
        varchar from_status
        varchar to_status
        varchar actor_id
    }

    orders ||--o{ order_items : "chi tiết đơn"
    orders ||--o{ shipments : "vận đơn 1:N"
    shipments ||--o{ shipment_items : "đóng gói kiện"
    order_items ||--o{ shipment_items : "phân bổ kiện"
    cod_settlement_batches ||--o{ cod_settlement_lines : "bảng kê COD"
    shipments ||--o{ cod_settlement_lines : "đối soát vận đơn"
    orders ||--o{ rma_requests : "yêu cầu đổi trả"
    rma_requests ||--o{ rma_items : "dòng hàng hoàn"
    order_items ||--o{ rma_items : "đối chiếu dòng đơn"

    marketing_campaigns ||--o{ flash_sale_events : "tổ chức Flash Sale"
    flash_sale_events ||--o{ flash_sale_items : "hạn mức SKU"
    flash_sale_events ||--o{ flash_sale_reservations : "giữ suất Flash"
    flash_sale_items ||--o{ flash_sale_reservations : "khóa suất theo đơn"
    einvoice_series ||--o{ einvoices : "cấp dải số liên tục"
    einvoices ||--o{ einvoices : "điều chỉnh hoặc thay thế"
    einvoices ||--o{ einvoice_items : "dòng hàng thuế"
    einvoices ||--o{ einvoice_audit_logs : "nhật ký bất biến"

    orders ||..o{ payment_transactions : "tham chiếu logic order_id"
    orders ||..o{ flash_sale_reservations : "tham chiếu logic order_id"
    orders ||..o{ payment_receipts : "tham chiếu logic order_id"
    orders ||..o{ einvoices : "tham chiếu logic order_id"
```

---

### 3.3. Core ERD 3 — Miền Thử Đồ AI Bảo Mật 15 Phút (`tryon_db`) & Tri Thức Vector / Chatbot (`rag_vector_db`)

#### 3.3.1. `tryon_db` — Privacy TTL 15 Phút, Local AI 0đ & Đồng Bộ 7 Cột Phase-5 (Alembic `0004`)

```mermaid
erDiagram
    temp_user_images {
        varchar id PK
        varchar user_id "Logical ref auth_db"
        varchar guest_session_id
        varchar ip_address
        varchar source
        varchar minio_object_key "atelier-private-tryon"
        varchar sha256_hash
        float pose_score
        boolean privacy_consent "Bắt buộc true"
        timestamptz expires_at "TTL 15 phút"
        boolean is_purged "Partial idx WHERE false"
        timestamptz purged_at
        timestamptz created_at
    }
    tryon_sessions {
        varchar id PK
        varchar user_id
        varchar guest_session_id
        varchar temp_image_id FK
        varchar mode
        varchar upper_product_id
        varchar lower_product_id
        varchar one_piece_product_id
        varchar provider_used "SMART_POSE_WARP"
        varchar provider_display_badge "Alembic 0004"
        varchar status
        int progress_pct
        int step_order
        int total_steps
        varchar error_code "Alembic 0004"
        varchar cache_key "Alembic 0004 indexed"
        varchar lighting_preset "Alembic 0004"
        timestamptz expires_at "Alembic 0004 TTL 15m"
        boolean is_purged "Alembic 0004"
        timestamptz purged_at "Alembic 0004"
        timestamptz created_at
        timestamptz completed_at
    }
    tryon_jobs {
        varchar id PK
        varchar session_id FK
        int step_order
        varchar product_id
        varchar garment_category
        varchar cache_hash
        varchar external_job_id
        varchar status
        float estimated_cost_usd "Default 0.0 Local AI"
        int api_latency_ms
        timestamptz created_at
    }
    tryon_results {
        varchar id PK
        varchar session_id FK "UNIQUE 1:1"
        varchar result_object_key
        boolean is_purged
        int satisfaction_rating
        timestamptz expires_at "TTL 15 phút"
        timestamptz created_at
    }
    saved_tryon_looks {
        varchar id PK
        varchar owner_key
        varchar session_id FK
        varchar upper_sku_id
        varchar lower_sku_id
        varchar one_piece_sku_id
        varchar result_object_key
        varchar label
        timestamptz created_at
    }
    tryon_demand_events {
        varchar id PK
        varchar product_id
        varchar sku_id
        varchar sku_code "Alembic 0002"
        varchar size_code "Alembic 0002"
        varchar session_id "Zero-PII signal"
        varchar user_id
        varchar signal_type
        timestamptz created_at
    }

    temp_user_images ||--o{ tryon_sessions : "khởi tạo phiên thử đồ"
    tryon_sessions ||--o{ tryon_jobs : "phân rã tác vụ VTON"
    tryon_sessions ||--o| tryon_results : "xuất ảnh kết quả"
    tryon_sessions ||--o{ saved_tryon_looks : "lưu bộ trang phục"
    tryon_sessions ||..o{ tryon_demand_events : "phát tín hiệu nhu cầu Zero-PII"
```

#### 3.3.2. `rag_vector_db` — Hybrid RAG `vector(768)` HNSW + FTS GIN & Quản Trị Phiên Chatbot Stage 9A

```mermaid
erDiagram
    rag_documents {
        text id PK
        text domain
        text category
        text title
        text content
        text source_uri
        jsonb metadata_jsonb
        vector_768 embedding "vector(768) HNSW cosine m=16"
        int version
        boolean is_active
        text parent_doc_id
        int chunk_index
        text embedding_status
        text embedding_model "nomic-embed-text"
        timestamptz updated_at
    }
    ai_telemetry_events {
        text id PK
        text trace_id
        text portal
        text role
        text model
        int tier
        float latency_ms
        boolean cache_hit
        text status
        text tool_name
        text user_id "Stage 9A Forensics"
        text session_id
        text blocked_layer
        jsonb matched_rules_jsonb
        text prompt_redacted
        jsonb metadata_jsonb
        timestamptz created_at
    }
    ai_copilot_feedback {
        text id PK
        text trace_id
        text session_id
        text portal
        text actor_role
        text user_id
        text rating "UP | DOWN"
        text reason
        timestamptz created_at
    }
    chat_sessions {
        text id PK
        text session_code UK
        text channel "STOREFRONT | ADMIN_MCP | PARTNER"
        text status "6 trạng thái HITL"
        text user_id
        text guest_session_id
        text actor_role
        boolean ai_muted
        text assigned_agent_id
        int rag_hit_count
        int rag_miss_count
        timestamptz anonymized_at
        timestamptz last_message_at
    }
    chat_messages {
        text id PK
        text session_id FK
        int seq_no "UNIQUE(session_id, seq_no)"
        text sender_type "USER | AI_ASSISTANT | HUMAN_AGENT | SYSTEM"
        text content_redacted
        text content_encrypted_ref "AES-256-GCM PII"
        jsonb pii_masked_types_jsonb
        text rag_status "HIT | MISS | SKIPPED"
        jsonb rag_citations_jsonb
        text model_name
        float latency_ms
        text trace_id
        timestamptz created_at
    }
    chat_tool_traces {
        text id PK
        text session_id FK
        text message_id FK
        text trace_id
        text tool_name
        jsonb args_redacted_jsonb
        text status "SUCCESS | DENIED_RBAC | BLOCKED_GUARDRAIL | ERROR"
        boolean hitl_required
        text hitl_status "NONE | PENDING | APPROVED | REJECTED"
        text hitl_target_ref
        text hitl_decided_by
    }
    chat_handover_events {
        text id PK
        text session_id FK
        text event_type "8 handover events"
        text from_status
        text to_status
        text actor_id
        text reason
        float trigger_confidence
    }
    chat_feedback_annotations {
        text id PK
        text session_id FK
        text message_id FK
        text source "CUSTOMER_CSAT | ADMIN_COPILOT_CSAT | QA_ANNOTATION"
        text rating "UP | DOWN"
        text quality_label "CHINH_XAC | AO_GIAC | THIEU_TRI_THUC_RAG | SAI_CHINH_SACH"
        text promoted_rag_doc_id "Promote sang rag_documents"
    }

    chat_sessions ||--o{ chat_messages : "lưu hội thoại"
    chat_sessions ||--o{ chat_tool_traces : "nhật ký MCP Tool"
    chat_messages ||--o{ chat_tool_traces : "kích hoạt công cụ"
    chat_sessions ||--o{ chat_handover_events : "lịch sử chuyển nhân viên"
    chat_sessions ||--o{ chat_feedback_annotations : "đánh giá phiên"
    chat_messages ||--o{ chat_feedback_annotations : "gắn nhãn chất lượng"
    rag_documents ||..o{ chat_feedback_annotations : "bổ sung tri thức RAG"
    chat_sessions ||..o{ ai_telemetry_events : "đối chiếu forensics"
```

---

## 4. Cơ Chế Transactional Outbox, Idempotency & Dev PGlite Fallback (`packages/db-client`)

Gói lõi dùng chung **`@atelier/db-client`** (`packages/db-client`, phiên bản `3.0.0`) chuẩn hóa toàn bộ giao tiếp dữ liệu cho 8 dịch vụ NestJS và `apps/mcp-copilot` qua 5 mô-đun (`pg-client.ts`, `outbox.ts`, `amqp-client.ts`, `redis-client.ts`, `env.ts`).

### 4.1. `createIsolatedPgClient()` — PostgreSQL 16 Pool & Dev PGlite WASM Fallback

Hàm `createIsolatedPgClient(opts)` trong `packages/db-client/src/pg-client.ts` tự động phát hiện môi trường chạy để giữ nguyên 100% cú pháp PostgreSQL 16 ở cả Docker/Production lẫn môi trường phát triển không cần Docker:

1. **Bước thăm dò TCP (`isTcpReachable`):** Kiểm tra kết nối TCP tới `host:port` của `databaseUrl` với ngưỡng mặc định **`connectTimeoutMs = 1500ms`** (bỏ qua ngay nếu bật `forcePglite: true` trong kiểm thử đơn vị).
2. **Chế độ Production / Docker (`mode: 'postgres'`):**
   - Khởi tạo `pg.Pool` với các tham số an toàn chống treo kết nối:
     - `max: 10` kết nối đồng thời tối đa mỗi dịch vụ.
     - `connectionTimeoutMillis: Math.max(timeoutMs, 3000)` (tối thiểu `3s`).
     - `statement_timeout: 30_000` (`30s`) ngăn truy vấn lỗi làm kiệt quệ CPU cụm DB.
     - `idle_in_transaction_session_timeout: 15_000` (`15s`) tự cắt giao dịch bị treo, giải phóng khóa dòng (`FOR UPDATE`).
   - Hỗ trợ `transaction(fn)` bọc chuẩn `BEGIN` → `COMMIT` / `ROLLBACK`, tự chuyển `releaseError` vào `client.release(releaseError)` để loại bỏ kết nối hỏng khỏi pool.
3. **Chế độ Auto-Fallback PGlite WASM (`mode: 'pglite'`):**
   - Khi cổng PostgreSQL không mở (local dev offline / CI unit test), tự động mở thực thể **`@electric-sql/pglite`** (PostgreSQL 16 chạy trên WebAssembly) lưu cô lập hoàn toàn theo thư mục **`.local-pgdata/<dbName>`** (hỗ trợ tùy chọn `enableVector: true` nạp `@electric-sql/pglite/vector`).
   - **Bảo vệ tương tranh nội tiến trình (`createAsyncMutex`):** Xếp hàng tuần tự mọi lệnh `query`/`exec`/`transaction` trong tiến trình PGlite để tránh lỗi cạnh tranh bộ nhớ WASM.
   - **Tự phục hồi WAL hỏng (Corrupted-WAL Auto-Recovery):** Nếu phát hiện lỗi khởi tạo WAL (`Aborted()`, `_pg_initdb`, `checkpoint`, `PANIC`, `RuntimeError`) trên thư mục có sẵn dữ liệu, tự động sao lưu thư mục hỏng sang **`.project-data/pgdata-auto-recovery/<dbName>-<timestamp>`** rồi khởi tạo lại sạch sẽ mà không làm sập tiến trình.

**Bổ trợ hạ tầng kết nối cùng gói `@atelier/db-client`:**
- **`createRedisClient()` (`src/redis-client.ts`):** Kết nối `ioredis` ở chế độ `lazyConnect: true`, chống sập tiến trình khi Redis ngoại tuyến, và cung cấp `delByPattern()` dùng **`SCAN` (`COUNT 100`)** thay vì `KEYS *` để không khóa luồng chính Redis.
- **`AmqpEventBusClient` (`src/amqp-client.ts`):** Kết nối RabbitMQ Topic Exchange **`atelier.events`** (`durable: true`), tự hạ cấp êm (offline no-op) với thời gian nghỉ `reconnectCooldownMs = 5000ms` khi broker chưa bật, lan truyền đầy đủ `messageId`, `correlationId`, W3C `traceparent`, và dọn sạch consumer tag/channel/connection khi `close()`.

### 4.2. Cơ Chế Transactional Outbox 3 Pha & Idempotent Consumer (`src/outbox.ts`)

Để bảo đảm **tính nguyên tử tuyệt đối** giữa ghi CSDL nghiệp vụ và phát sự kiện bất đồng bộ sang RabbitMQ (không xảy ra tình trạng ghi DB thành công nhưng mất sự kiện hoặc gửi sự kiện cho giao dịch đã rollback), 5 CSDL phát sự kiện (`catalog_db`, `inventory_db`, `order_db`, `payment_db`, `notify_db`) đều triển khai cặp bảng chuẩn từ `OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL`:

- **`outbox_events`:** Lưu sự kiện chờ phát (`id`, `event_id`, `event_name`, `event_type`, `routing_key`, `aggregate_type`, `aggregate_id`, `correlation_id`, `payload_jsonb`, `published`, `published_at`, `retry_count`, `next_retry_at`, `last_error`, `traceparent`, `dead_lettered_at`, `created_at`) cùng chỉ mục một phần **`idx_outbox_events_pending_relay ON (next_retry_at ASC, created_at ASC) WHERE published_at IS NULL AND dead_lettered_at IS NULL`**.
- **`processed_events`:** Lưu nhật ký chống xử lý trùng theo khóa chính tổ hợp **`PRIMARY KEY (consumer_group, event_id)`** (kèm khối `DO $$` tự động nâng cấp an toàn từ khóa chính đơn `event_id` cũ mà không mất dữ liệu), cho phép nhiều nhóm consumer độc lập xử lý cùng một sự kiện trong khi chặn tuyệt đối việc xử lý lặp lại trong cùng một nhóm.

```mermaid
flowchart LR
    subgraph PRODUCER["Dịch vụ Nguồn (1 Transaction SQL duy nhất)"]
        BIZ["1. Ghi trạng thái nghiệp vụ\n(Order / Stock / Payment)"]
        INS["2. insertOutboxEvent(tx)\nGhi bảng outbox_events"]
        BIZ --> INS
    end

    OUTBOX[("outbox_events\nidx_outbox_events_pending_relay")]

    subgraph RELAY["OutboxRelayRunner (Tách khóa DB khỏi I/O mạng)"]
        P1["Pha 1 · Short DB TX\nSELECT ... FOR UPDATE SKIP LOCKED\nBatch 25 · Cấp Lease 30s"]
        P2["Pha 2 · Out-of-TX I/O\nPublish RabbitMQ atelier.events\nmessageId + traceparent"]
        P3_OK["Pha 3a · Thành công\npublished = TRUE · published_at = NOW()"]
        P3_RETRY["Pha 3b · Lỗi tạm thời\n2s → 10s → 30s → 1 phút, rồi 5 phút/lần"]
        P3_DLQ["Pha 3c · Quá 288 lần thử (~1 ngày)\nĐẩy *.dlq · dead_lettered_at = NOW()"]
        P1 --> P2
        P2 -->|"OK"| P3_OK
        P2 -->|"Thử lại (1–287)"| P3_RETRY
        P2 -->|"Đạt 288 lần thử"| P3_DLQ
    end

    subgraph CONSUMER["Dịch vụ Đích (consumeEventIdempotently)"]
        CLAIM["tryClaimProcessedEvent(tx)\nINSERT ON CONFLICT DO NOTHING\nPK (consumer_group, event_id)"]
        EXEC["Thực thi handler(tx)\n(Lỗi = Rollback cả Claim & Nghiệp vụ)"]
        SKIP["Bỏ qua bản sao\nduplicate = true"]
        CLAIM -->|"Mới"| EXEC
        CLAIM -->|"Trùng"| SKIP
    end

    INS -->|"COMMIT nguyên tử"| OUTBOX
    OUTBOX --> P1
    P2 -->|"AMQP Topic"| CLAIM
```

**Thông số vận hành mặc định của `OutboxRelayRunner` (đã kiểm chứng qua 9 kịch bản trong `packages/db-client/src/outbox.spec.ts`):**
- `pollIntervalMs`: `1000ms` · `batchSize`: `25` dòng/lượt · `leaseDurationMs`: `30_000ms` (giải phóng khóa giao dịch SQL trước khi thực hiện I/O mạng AMQP — loại bỏ hoàn toàn deadlock trên cả `pg.Pool` lẫn mutex PGlite).
- `backoffScheduleMs` (`DEFAULT_OUTBOX_BACKOFF_MS`): `[2_000, 10_000, 30_000, 60_000, 300_000]` (**`2s → 10s → 30s → 1 phút`**, sau đó **5 phút** một lần). Dòng nào tới hạn trước được gửi trước, nên tin lỗi lâu không chặn tin mới.
- `maxRetries` (`DEFAULT_OUTBOX_MAX_RETRIES`): **`288`** lần (khoảng một ngày, để dịch vụ nhận khởi động lại vẫn không mất tin hoàn tiền); khi chạm ngưỡng tự định tuyến tới đúng 4 hàng đợi chết (DLQ) hiển thị trên `AiOpsHealthTab`:
  - `payment.*` → `payment.webhook.dlq`
  - `notify.*`, `notification.*`, `receipt.*`, `einvoice.*`, `review.*` → `notify.zns.dlq`
  - `tryon.*` → `tryon.jobs.dlq`
  - Các sự kiện Saga đơn hàng / tồn kho / RMA còn lại → `order.saga.dlq`

---

## 5. Quản Trị Migration, Bảo Mật Production & Xoay Vòng Mật Khẩu

### 5.1. Quản Trị SQL Provisioning & Migration

| Tệp / Thư mục | Mục tiêu CSDL | Tính chất & Cơ chế vận hành |
| :--- | :--- | :--- |
| `infra/sql/init-isolated-dbs.sql` *(252 dòng, LF)* | Toàn cụm 10 DB | Mount read-only vào `/docker-entrypoint-initdb.d/01-init-isolated-dbs.sql:ro`; tạo idempotent 10 role `svc_*`, 10 DB UTF8 (`\gexec`), `REVOKE PUBLIC`, cài `pgvector` và dựng sẵn bảng `rag_documents` kèm HNSW + FTS GIN |
| `infra/sql/migrations/002_rag_hnsw_versioning.sql` *(77 dòng)* | `rag_vector_db` | Kịch bản nâng cấp idempotent zero-downtime cho các volume `rag_vector_db` cũ (thêm 9 cột versioning/chunking, backfill các dòng `NULL`, dựng `idx_rag_documents_embedding_hnsw` `m=16, ef_construction=64` và `idx_rag_documents_fts_simple`) |
| `services/*/src/db/schema.sql` *(8 tệp)* & `apps/mcp-copilot/src/db/schema.sql` *(1 tệp)* | 9 CSDL TypeScript | 100% SQL thuần PostgreSQL 16/PGlite idempotent (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, khối `DO $$` cập nhật ràng buộc an toàn), tự động thực thi khi khởi động dịch vụ |
| `services/ai-tryon/alembic/` (`alembic.ini`, `env.py`, `versions/0001..0004`) | `tryon_db` | SQLAlchemy 2.0 Async + Alembic; `env.py` cưỡng chế kiểm tra `assert_tryon_database_isolation()`, tự chuyển giữa PostgreSQL (`to_async_postgres_url`) và SQLite WAL (`to_async_sqlite_url`) khi TCP không thông |

### 5.2. Chuỗi Migration Alembic Cho `tryon_db` (`0001` → `0004`)

| Thứ tự | Revision ID (`down_revision`) | Tệp migration | Thay đổi lược đồ & Tính tương thích kép (PG 16 + SQLite) |
| :-: | :--- | :--- | :--- |
| **1** | `0001_init_tryon_schema` *(None)* | `0001_init_tryon_schema.py` | Khởi tạo 6 bảng nền (`temp_user_images`, `tryon_sessions`, `tryon_jobs`, `tryon_results`, `saved_tryon_looks`, `tryon_demand_events`) và 4 chỉ mục cơ sở |
| **2** | `0002_phase5_demand_signals` *(← `0001`)* | `0002_phase5_demand_signals.py` | Dùng `op.batch_alter_table("tryon_demand_events")` bổ sung `sku_code String(64)` và `size_code String(16)` phục vụ phân tích nhu cầu thử đồ theo size |
| **3** | `0003_phase6_unpurged_index` *(← `0002`)* | `0003_phase6_unpurged_index.py` | Tạo chỉ mục lọc một phần `idx_temp_user_images_unpurged_expires (expires_at)` với `postgresql_where = "is_purged = false"` và `sqlite_where = "is_purged = 0"` tăng tốc vòng quét tự hủy ảnh 15 phút |
| **4** | `0004_sync_tryon_session_phase5_columns` *(← `0003`)* | `0004_sync_tryon_session_phase5_columns.py` | **Bổ sung Đợt 2:** Loại bỏ hoàn toàn độ lệch giữa `models.py` và chuỗi Alembic; kiểm tra tồn tại cột/chỉ mục qua `sa.inspect(op.get_bind())` *(an toàn cả chế độ offline `--sql`)* và `op.batch_alter_table("tryon_sessions")` thêm idempotent đủ **7 cột Phase-5**: `provider_display_badge` (`String(96)`), `error_code` (`String(64)`), `cache_key` (`String(128)` + chỉ mục `ix_tryon_sessions_cache_key`), `lighting_preset` (`String(32)`, default `'atelier'`), `expires_at` (`DateTime(tz)`), `is_purged` (`Boolean`, default `false`), `purged_at` (`DateTime(tz)`), kèm `downgrade()` sạch sẽ |

### 5.3. Cấu Hình Docker Dev/Prod, Cô Lập 10 Mật Khẩu Role & Xoay Vòng Bí Mật

| Hạng mục cấu hình | Môi trường Dev (`infra/docker-compose.yml`) | Môi trường Production (`infra/docker-compose.prod.yml`) |
| :--- | :--- | :--- |
| **Image & Giới hạn RAM `atelier-postgres`** | `pgvector/pgvector:pg16` · `mem_limit: 512m` *(tổng cụm hạ tầng `2432m < 3.00 GiB`)* | `pgvector/pgvector:pg16` · `mem_limit: 1024m` |
| **Tham số tối ưu PostgreSQL** | `shared_buffers=128MB`, `max_connections=150`, `work_mem=4MB`, `TZ=Asia/Ho_Chi_Minh` | `shared_buffers=256MB`, `max_connections=200`, `work_mem=8MB`, `TZ=Asia/Ho_Chi_Minh` |
| **Lưu trữ bền vững & Init SQL** | `../.project-data/volumes/atelier_pgdata` + mount `:ro` `init-isolated-dbs.sql` | `../.project-data/volumes/atelier_pgdata` + mount `:ro` `init-isolated-dbs.sql` |
| **Quản lý mật khẩu Superuser** | Biến mặc định local `POSTGRES_PASSWORD` (chỉ dùng cho dev) | **0 mật khẩu mặc định:** Bắt buộc qua Docker Secret `POSTGRES_PASSWORD_FILE: /run/secrets/postgres_password`, chỉ gắn duy nhất trên `atelier-postgres` (**0 container ứng dụng** được mount bí mật superuser) |
| **Cô lập mật khẩu 10 Role `svc_*`** | Khởi tạo ban đầu bằng mật khẩu dev cục bộ trong `init-isolated-dbs.sql` | **Bản vá Đợt 2:** Toàn bộ **12/12 kết nối `*_DATABASE_URL`** của 11 container dùng **10 biến mật khẩu riêng biệt** (`AUTH_DB_PASSWORD`, `CATALOG_DB_PASSWORD`, `MEDIA_DB_PASSWORD`, `INVENTORY_DB_PASSWORD`, `CART_DB_PASSWORD`, `ORDER_DB_PASSWORD`, `PAYMENT_DB_PASSWORD`, `NOTIFY_DB_PASSWORD`, `TRYON_DB_PASSWORD`, `RAG_DB_PASSWORD` với cú pháp fail-closed `${*_DB_PASSWORD:?...}`), **0 rò rỉ `${POSTGRES_PASSWORD}`** |
| **MinIO Privacy Lock (`atelier-minio-mc`)** | `atelier-public` (`download`), `atelier-garments` (`none`), `atelier-private-tryon` (`none` + fallback ILM `1d`) | Giữ nguyên khóa cứng `anonymous none` + ILM dự phòng `1d`, dùng `MINIO_ROOT_PASSWORD_FILE: /run/secrets/minio_secret_key` |

**Quy trình khởi tạo & xoay vòng mật khẩu Production (`infra/secrets/README.md`):**
1. **Cấp phát 7 tệp Docker Secrets** trên máy chủ triển khai (`umask 077`, `chmod 600`, không bao giờ commit vào Git — bị chặn bởi `.gitignore`, `.dockerignore` và `scripts/check-git-safety.mjs`): `postgres_password.txt`, `redis_password.txt`, `rabbitmq_password.txt`, `minio_secret_key.txt`, `internal_service_secret.txt`, `meilisearch_master_key.txt`, `jwt_private_key.pem`.
2. **Sinh 10 mật khẩu ngẫu nhiên độc lập** cho từng role `svc_*` vào tệp `.env.prod` (`AUTH_DB_PASSWORD` … `RAG_DB_PASSWORD`, dùng `openssl rand -hex 24` để tránh ký tự đặc biệt phá vỡ URI PostgreSQL).
3. **Đồng bộ & xoay vòng mật khẩu ngay sau lần khởi chạy đầu tiên (bootstrap)** trên container `atelier-postgres` bằng lệnh `psql` tham số hóa an toàn `format('ALTER ROLE %I WITH PASSWORD %L', :'role', :'pw') \gexec` (tránh lỗi thoát chuỗi SQL) cho toàn bộ 10 role `svc_*`:

```bash
# Ví dụ xoay vòng từng role an toàn theo infra/secrets/README.md:
docker exec -i atelier-postgres psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d postgres \
  -v role="svc_auth" -v pw="$AUTH_DB_PASSWORD" \
  -c "SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'role', :'pw') \gexec"
# Lặp lại tương tự cho đủ 10 role: svc_auth, svc_catalog, svc_media, svc_inventory,
# svc_cart, svc_order, svc_payment, svc_notify, svc_tryon, svc_rag.
```

---

## 6. Bảng Đối Chiếu Sản Phẩm Đợt 2 & Lệnh Kiểm Chứng

### 6.1. Danh Mục Sản Phẩm Bàn Giao Đợt 2 (Mã C — Trụ cột 2)

| STT | Hạng mục bàn giao | Đường dẫn thực tế trong kho mã nguồn | Vai trò & Tiêu chuẩn đáp ứng |
| :-: | :--- | :--- | :--- |
| **1** | Kịch bản khởi tạo 10 DB & 10 Role cô lập | `infra/sql/init-isolated-dbs.sql` | 10 DB UTF8, 10 role `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`, `REVOKE PUBLIC`, `pgvector`, bảng `rag_documents` HNSW+GIN |
| **2** | Migration nâng cấp Vector HNSW & Versioning | `infra/sql/migrations/002_rag_hnsw_versioning.sql` | Nâng cấp zero-downtime cho volume `rag_vector_db` cũ |
| **3** | Cấu hình Hạ tầng Docker Dev/Prod & Secrets | `infra/docker-compose.yml`, `infra/docker-compose.prod.yml`, `infra/secrets/README.md`, `infra/secrets/.gitkeep` | Gắn `init-isolated-dbs.sql`, tách riêng 10 biến `*_DB_PASSWORD` trên Production, hướng dẫn xoay vòng `ALTER ROLE`, khóa MinIO private tryon |
| **4** | Thư viện CSDL, Outbox & Idempotency dùng chung | `packages/db-client/{package.json,tsconfig.json,vitest.config.ts,src/{index,pg-client,outbox,outbox.spec,amqp-client,redis-client,env}.ts}` | `createIsolatedPgClient()` (PG16 + PGlite WASM + WAL auto-recovery), `OutboxRelayRunner` 3 pha (`FOR UPDATE SKIP LOCKED`, backoff `2s/10s/30s`, DLQ 5 lần), `consumeEventIdempotently()` |
| **5** | 8 Lược đồ SQL thuần cho 8 dịch vụ NestJS | `services/{auth-customer,catalog-lookbook,media-pipeline,inventory,cart-outfit,order-rma,payment-promo,notify-review}/src/db/schema.sql` | 130 bảng nghiệp vụ, 3 BI Materialized Views, 5 Triggers bất biến (`TAX_DOCUMENT_IMMUTABLE` & append-only loyalty) |
| **6** | Lược đồ Quản trị Chatbot Stage 9A | `apps/mcp-copilot/src/db/schema.sql` | 5 bảng Stage 9A (`chat_sessions`..`chat_feedback_annotations`) + 6 cột forensics trên `ai_telemetry_events`, đảm bảo `transactionalDbConnections = 0` |
| **7** | Chuỗi Migration Alembic cho `tryon_db` | `services/ai-tryon/{alembic.ini,alembic/env.py,alembic/script.py.mako,alembic/versions/0001..0004*.py}` | 6 bảng `tryon_db` + `alembic_version`, đồng bộ đủ 7 cột Phase-5 trên `tryon_sessions` qua `0004_sync_tryon_session_phase5_columns.py`, tương thích kép PG16 + SQLite |
| **8** | Bộ kiểm định tự động CSDL & Workspace Test | `scripts/verify-db-isolation.mjs`, `package.json` (`verify:db`), `vitest.workspace.ts` | Kiểm định tĩnh + thực thi thật 9 tệp DDL trên PGlite (chạy kép idempotency), kiểm tra chuỗi Alembic `0001..0004` & cô lập mật khẩu Prod |
| **9** | Tài liệu Đặc tả Kiến trúc CSDL & ERD Mã C | `docs/ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md` | Đặc tả chuẩn bảo vệ, kiểm kê chính xác 144 bảng / 3 MVs / 5 Triggers và **8 sơ đồ Mermaid** (2 `flowchart LR` + 6 `erDiagram`) hợp chuẩn |

### 6.2. Bộ Lệnh & 5 Tiêu Chí Kiểm Chứng Tự Động (`scripts/verify-db-isolation.mjs`)

Toàn bộ sản phẩm Đợt 2 được nghiệm thu trực tiếp bằng chuỗi lệnh kiểm chứng sau trên Windows PowerShell 5.1 (không yêu cầu bật Docker khi chạy kiểm định offline nhờ PGlite WASM):

| STT | Mục tiêu kiểm chứng | Lệnh thực thi | Tiêu chí đạt (Acceptance Gate) |
| :-: | :--- | :--- | :--- |
| **1** | **Kiểm định toàn diện 5 hạng mục CSDL cô lập (Offline PGlite + Static Audit)** | `pnpm verify:db` *(tức `node scripts/verify-db-isolation.mjs`)* | **5/5 CHECK PASS (`exit 0`):** **(1)** `init-isolated-dbs.sql` LF + 10 DB `\gexec` + 10 role `svc_*` tối thiểu quyền + 10 khóa `REVOKE PUBLIC` DB/schema + `pgvector` + 0 `CREATE DATABASE` trong `DO $$`; **(2)** `002_rag_hnsw_versioning.sql` chạy kép idempotent trên PGlite `pgvector` (4 index gồm HNSW + FTS GIN); **(3)** 9/9 tệp `schema.sql` (8 NestJS + `mcp-copilot`) chạy kép idempotent trên PGlite (khởi tạo **138 bảng** PostgreSQL); **(4)** chuỗi Alembic `0001 -> 0002 -> 0003 -> 0004` đủ 6 bảng `tryon_db` + 7 cột Phase-5 `tryon_sessions` + `ix_tryon_sessions_cache_key` + `sa.inspect()`; **(5)** `docker-compose.yml` & `docker-compose.prod.yml` hợp lệ YAML/LF, khóa `atelier-private-tryon`, `bff` 0 DB URL, 0 rò rỉ `POSTGRES_PASSWORD`/`postgres_password`, 12/12 kết nối Prod gắn 10 biến `*_DB_PASSWORD` & tài liệu `ALTER ROLE` trong `infra/secrets/README.md` |
| **2** | **Kiểm thử đơn vị `@atelier/db-client` (PGlite, Outbox 3 pha, Backoff/DLQ, Idempotency)** | `pnpm --filter @atelier/db-client test` *(và `pnpm exec vitest run`)* | Toàn bộ **7 kịch bản kiểm thử** trong `outbox.spec.ts` đạt **PASS** (tổng workspace: 10 tệp / 64 tests gồm `@atelier/contracts` 57 tests + `@atelier/db-client` 7 tests), không deadlock PGlite, không rò rỉ timer |
| **3** | **Kiểm tra kiểu tĩnh TypeScript & chuẩn mã ESLint** | `pnpm --filter @atelier/db-client typecheck` · `pnpm --filter @atelier/db-client lint` | **0 lỗi TypeScript**, **0 lỗi/cảnh báo ESLint** trên `packages/db-client`, `scripts/verify-db-isolation.mjs` và `vitest.workspace.ts` |
| **4** | **Kiểm tra an toàn kho Git & chống rò rỉ bí mật** | `node scripts/check-git-safety.mjs` *(tức `pnpm git:check-safe`)* | **PASS (0 vi phạm)**: 0 tệp `.env`, 0 `.local-pgdata`, 0 `.project-data`, 0 khóa `.pem`/`.key`, 0 tệp mật khẩu trong `infra/secrets/` bị theo dõi |

---

*Tài liệu đặc tả được đối chiếu trực tiếp với mã nguồn thực tế Đợt 2 của kho lưu trữ `TryVibe` (`infra/sql/*`, `infra/docker-compose*.yml`, `infra/secrets/README.md`, `packages/db-client/src/*`, 8 tệp `services/*/src/db/schema.sql`, `apps/mcp-copilot/src/db/schema.sql`, `services/ai-tryon/alembic/versions/0001..0004*`, và `scripts/verify-db-isolation.mjs`).*
