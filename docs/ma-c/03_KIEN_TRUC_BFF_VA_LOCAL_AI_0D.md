# ĐẶC TẢ KIẾN TRÚC BFF GATEWAY (:4000) & HẠ TẦNG LOCAL AI 0₫
## TryVibe · Fashion Atelier v9.0 (Mã C — Đợt 3 · Trụ cột 3)

| Hạng mục | Thông tin chi tiết |
| :--- | :--- |
| **Dự án** | TryVibe · Fashion Atelier v9.0 (`@atelier/*` Monorepo · Đồ án Nhóm 3 — Lớp 23DTHB2 · MAN104) |
| **Gói công việc** | **Mã C — Trụ cột 3: Kiến trúc BFF (`:4000`) & Local AI 0₫** |
| **Đợt bàn giao** | Đợt 3 (Wave 3 — Zero-Trust API Gateway, Socket.io Realtime Hub, 8-Layer AI Harness, CatVTON 4 GB Offline & Observability) |
| **Phụ trách chính** | **TV2 — Lê Bảo** (`2380600137`) |
| **Phối hợp thực hiện** | **TV1 — Quan Ngọc Như** (`2380601592`) & **TV3 — Huỳnh Anh Tuấn** (`2380602439`) |
| **Khung thời gian** | **N7 – N10** *(4 ngày làm việc liên tục, nằm trên đường tới hạn `A–B–C–D–F–G–H`)* |
| **Ngân sách phân bổ Mã C** | **11,20 triệu đồng** *(10,80 tr nhân công quy đổi `4/4/4` + 0,40 tr chi phí khác; **Phí Cloud AI API = 0,00 triệu đồng** theo Bảng B3)* |
| **Kiến trúc mục tiêu** | **2 Cổng tách biệt vật lý v9.0** (`:3000`, `:3001`) → Nginx TLS (`:80/:443`) → Zero-Trust BFF (`:4000`, **31 lớp Controller NestJS / 23 tệp**, 0 kết nối PostgreSQL) → **10 dịch vụ nội bộ** (`:4001..:4010`) + **Local AI 0₫** (Ollama `:11434`, CatVTON `:4019`, Video Worker `:4029`) |
| **Cổng kiểm chứng tự động** | `pnpm verify:arch` (`scripts/verify-bff-local-ai.mjs`), `pnpm exec vitest run` (6 workspaces), `pytest` (`services/ai-tryon`), `node scripts/check-git-safety.mjs` |

---

## Mục lục

1. [Tổng quan Kiến trúc Hệ thống TryVibe v9.0 (2 Cổng · BFF · Microservices · Local AI 0₫)](#1-tổng-quan-kiến-trúc-hệ-thống-tryvibe-v90-2-cổng--bff--microservices--local-ai-0₫)
2. [Kiến trúc Bảo mật & Thời gian thực tại BFF Gateway (`apps/bff :4000`) & Nginx](#2-kiến-trúc-bảo-mật--thời-gian-thực-tại-bff-gateway-appsbff-4000--nginx)
3. [Kiến trúc Local AI 0₫ (Chứng Minh Kỹ Thuật Chi Phí Cloud API = 0₫)](#3-kiến-trúc-local-ai-0₫-chứng-minh-kỹ-thuật-chi-phí-cloud-api--0₫)
4. [Cơ chế Cache Redis SHA-256 & Quy Trình Tự Xóa Ảnh Khách Hàng Sau 15 Phút (`TRYON_RETENTION_SECONDS=900`)](#4-cơ-chế-cache-redis-sha-256--quy-trình-tự-xóa-ảnh-khách-hàng-sau-15-phút-tryon_retention_seconds900)
5. [Giám sát, Truy vết & Mẫu Cấu hình An toàn (`packages/observability` & `.env.example`)](#5-giám-sát-truy-vết--mẫu-cấu-hình-an-toàn-packagesobservability--envexample)
6. [Bảng Đối Chiếu Sản Phẩm Bàn Giao Đợt 3 & Lệnh Kiểm Chứng](#6-bảng-đối-chiếu-sản-phẩm-bàn-giao-đợt-3--lệnh-kiểm-chứng)

---

## 1. Tổng quan Kiến trúc Hệ thống TryVibe v9.0 (2 Cổng · BFF · Microservices · Local AI 0₫)

Trong phiên bản **TryVibe · Fashion Atelier v9.0**, hệ thống hợp nhất vận hành thành **kiến trúc 2 cổng tách biệt vật lý** (`Storefront :3000` và `Admin Portal :3001`, loại bỏ hoàn toàn cổng phụ `partner-portal :3002` và vai trò đăng nhập `SUPPLIER`), đặt toàn bộ luồng truy cập sau **Nginx TLS Reverse Proxy (`:443`)** và **Zero-Trust BFF Gateway (`:4000`)**. Tầng nghiệp vụ được tách thành **10 dịch vụ nội bộ** (`:4001..:4010`) kết hợp **10 cơ sở dữ liệu PostgreSQL 16 cô lập** (Database-per-Service) và **cụm Local AI 0₫** chạy hoàn toàn trên phần cứng cục bộ (**Ollama `:11434`** + **CatVTON 4 GB VRAM Worker `:4019`** + **Video VTON Worker tùy chọn `:4029`**).

### 1.1. Bảng Bản Đồ Cổng Mạng Toàn Hệ Thống

| Nhóm tầng | Thành phần / Dịch vụ | Gói / Container | Cổng mạng | Giao thức | Kết nối DB trực tiếp | Vai trò kiến trúc cốt lõi |
| :--- | :--- | :--- | :---: | :---: | :---: | :--- |
| **Biên & TLS** | Nginx Reverse Proxy | `atelier-nginx` (`infra/nginx`) | `:80`, `:443` | HTTP→HTTPS (TLS 1.2/1.3, HTTP/2, WS) | **0** | Chấm dứt TLS 2 SAN (`localhost`, `admin.localhost`), gắn `X-Portal-Origin`, giới hạn upload `12m`, chuyển tiếp `/bff/`, `/api/`, `/socket.io/` → `:4000` |
| **Frontend (2 Cổng v9.0)** | Storefront (Khách hàng) | `@atelier/storefront` (`apps/storefront`) | `:3000` | HTTP / SSR / WebSocket | **0** | Giao diện Quiet Luxury, Sào đồ 3D, Outfit Studio, Phòng Thử đồ AI 15 phút, Chatbot Khách hàng |
| **Frontend (2 Cổng v9.0)** | Admin Portal (Điều hành) | `@atelier/admin-portal` (`apps/admin-portal`) | `:3001` | HTTP / SSR / WebSocket | **0** | 22 tab điều hành OMS/POS/Kho/Thu mua B2B/Hóa đơn/BI/RAG/AI Ops, bảo vệ 2FA & RBAC |
| **API Gateway & Hub** | Zero-Trust BFF & Socket.io Hub | `@atelier/bff` (`apps/bff`) | `:4000` | HTTP/1.1 + Socket.io (`/realtime`, `/`) | **0** | 31 lớp Controller, RS256 JWKS + thu hồi Redis `< 1ms`, CSRF kép, 13 bucket Rate Limit, 0 kết nối PostgreSQL |
| **8 Dịch vụ NestJS DDD** | Auth & Customer IAM | `@atelier/auth-customer` | `:4001` | HTTP nội bộ + AMQP | `auth_db` (`svc_auth`) | Tài khoản, RS256 JWKS, 2FA TOTP/OTP, RBAC, `audit_logs`, Loyalty |
| **8 Dịch vụ NestJS DDD** | Catalog & Lookbook | `@atelier/catalog-lookbook` | `:4002` | HTTP nội bộ + AMQP | `catalog_db` (`svc_catalog`) | Danh mục, sản phẩm/SKU, Brand Lines, Editorial, đồng bộ Meilisearch & RAG |
| **8 Dịch vụ NestJS DDD** | Media Pipeline | `@atelier/media-pipeline` | `:4003` | HTTP nội bộ + S3 | `media_db` (`svc_media`) | Kiểm chuẩn Magic Bytes, xử lý ảnh `3:4` (`768×1024` WebP), MinIO `atelier-public`/`atelier-garments` |
| **8 Dịch vụ NestJS DDD** | Inventory & B2B Procurement | `@atelier/inventory` | `:4004` | HTTP nội bộ + AMQP + Redis | `inventory_db` (`svc_inventory`) | Tồn kho đa điểm, giữ tồn Flash Sale `0%` oversell (Redis Lua + `SELECT FOR UPDATE`), PO/GRN/RTV |
| **8 Dịch vụ NestJS DDD** | Cart & Outfit Studio | `@atelier/cart-outfit` | `:4005` | HTTP nội bộ | `cart_db` (`svc_cart`) | Giỏ hàng, hợp nhất giỏ khách/thành viên, phối đồ 7 lớp & chiết khấu Combo |
| **8 Dịch vụ NestJS DDD** | Order & RMA QC | `@atelier/order-rma` | `:4006` | HTTP nội bộ + AMQP | `order_db` (`svc_order`) | Order Saga, giá chốt từ máy chủ, hoàn tiền ròng `netRefundableUnitVnd`, đổi size RMA 3 tiêu chí |
| **8 Dịch vụ NestJS DDD** | Payment, Tax & Promo | `@atelier/payment-promo` | `:4007` | HTTP nội bộ + AMQP | `payment_db` (`svc_payment`) | SePay VietQR, VNPay, MoMo, PayOS, Hóa đơn điện tử/Biên lai bất biến, Voucher/Flash Sale/UTM |
| **8 Dịch vụ NestJS DDD** | Notify & Review | `@atelier/notify-review` | `:4008` | HTTP nội bộ + AMQP + SMTP | `notify_db` (`svc_notify`) | Email SMTP/Mailpit, Zalo OA/ZNS + DLQ, Đánh giá kiểm chứng & Cảm xúc tiếng Việt qua Ollama |
| **AI Services** | AI Virtual Try-On Orchestrator | `services/ai-tryon` (FastAPI Python) | `:4009` | HTTP nội bộ + AMQP + S3 + Redis | `tryon_db` (`svc_tryon`) | Fail-closed `self_hosted`, 5 lá chắn Zero-Trust, SHA-256 Cache, Lua Dual-Quota, Auto-Purge 15 phút |
| **AI Services** | 8-Layer MCP AI Copilot | `@atelier/mcp-copilot` (`apps/mcp-copilot`) | `:4010` | HTTP nội bộ + MCP | **Chỉ `rag_vector_db`** (`svc_rag`) | Hybrid RAG 768d HNSW + 10 MCP Tools, **`transactionalDbConnections === 0`**, JWT Pass-Through qua BFF |
| **Local AI Workers (0₫)** | CatVTON 4 GB VRAM GPU Worker | `services/ai-tryon-worker` (FastAPI/PyTorch) | `:4019` | HTTP loopback (`X-TryOn-Worker-Secret`) | **0** | Suy luận CatVTON ngoại tuyến (`512×680 → 768×1024`, `dpmpp_karras`), SegFormer ONNX, auto-unload VRAM |
| **Local AI Workers (0₫)** | Video/WebRTC VTON Worker *(tùy chọn)* | `services/ai-tryon-video-worker` (FastAPI) | `:4029` | HTTP/WebRTC (`X-TryOn-Worker-Secret`) | **0** | Nút GPU 24 GB+ tùy chọn, giới hạn cứng 40s, zeroize RAM (0 lưu đĩa) |
| **Local AI Runtime (0₫)** | Ollama Local LLM & Vision | Host Ollama / `atelier-ollama` | `:11434` | HTTP loopback (`127.0.0.1:11434`) | **0** | Chạy `qwen3.5:4b` (Chat/Tool/Vision `keep_alive=0`) & `nomic-embed-text` (`768d`), **0₫ Cloud API** |
| **Hạ tầng Chia sẻ** | PostgreSQL 16 + `pgvector` | `atelier-postgres` (`512m` dev / `1024m` prod) | `:5432` | TCP/SQL (`REVOKE PUBLIC`) | 10 DB cô lập | Lưu trữ bền vững 10 CSDL cô lập, 10 role `svc_*`, chỉ mục vector HNSW `768d` |
| **Hạ tầng Chia sẻ** | Redis 7 Cache & Pub/Sub | `atelier-redis` (`256m`, AOF, LRU `192mb`) | `:6379` | RESP2/3 (`requirepass`) | — | Revocation JWT `< 1ms`, Rate Limit, Socket.io Adapter & Replay 60s, Try-On SHA-256 & Lua Quota, Semantic Cache 300s |
| **Hạ tầng Chia sẻ** | RabbitMQ 3.13 Broker & DLQ | `atelier-rabbitmq` (`512m`) | `:5672`, `:15672` | AMQP 0-9-1 + Mgmt HTTP | — | Outbox Event Bus (`atelier.events`), Try-On queue (`tryon.jobs`, retry `2s/10s/30s`, `atelier.tryon.dlq`) |
| **Hạ tầng Chia sẻ** | MinIO S3 Object Storage | `atelier-minio` (`384m`) | `:9000`, `:9001` | S3v4 Path-Style + Console | — | 3 bucket tách quyền: `atelier-public` (`download`), `atelier-garments` (`none`), `atelier-private-tryon` (`none` + ILM `1d`) |
| **Hạ tầng Chia sẻ** | Meilisearch v1.11 | `atelier-meilisearch` (`512m`) | `:7700` | HTTP (`MEILI_MASTER_KEY`) | — | Tìm kiếm tiếng Việt không dấu/đồng nghĩa `< 60ms` & nhánh từ khóa Hybrid RAG |
| **Hạ tầng Chia sẻ** | Mailpit Local SMTP | `atelier-mailpit` (`128m`) | `:1025`, `:8025` | SMTP + Web UI | — | Thu nhận cục bộ OTP 2FA, email xác nhận đơn hàng & cảnh báo vận hành trong dev/staging |

> **Kiểm soát ngân sách RAM cụm hạ tầng (`infra/docker-compose.yml`):** Tổng giới hạn bộ nhớ các container thường trực (`postgres 512m + redis 256m + meilisearch 512m + rabbitmq 512m + minio 384m + mailpit 128m + nginx 128m`) đạt **`2.432 MiB` (~2,38 GiB) trạng thái ổn định / `2.496 MiB` đỉnh (< 3,00 GiB)**, đảm bảo vận hành trơn tru trên máy trạm phát triển 16 GB RAM song song với Local AI (Ollama + CatVTON 4 GB VRAM).

### 1.2. Sơ Đồ Luồng Kiến Trúc Tổng Thể TryVibe v9.0

```mermaid
flowchart LR
    subgraph PORTALS["2 Cổng Giao Diện v9.0 (Next.js 15 · Zero Direct DB)"]
        SF["Storefront (:3000)\nKhách hàng · 3D Rack · VTON · Chat"]
        ADM["Admin Portal (:3001)\n22 Tab · RBAC + 2FA · Copilot"]
    end

    subgraph EDGE["Biên Mạng & Zero-Trust Gateway"]
        NGX["Nginx TLS (:80 / :443)\n2 SAN: localhost, admin.localhost\nX-Portal-Origin · max 12m"]
        BFF["Zero-Trust BFF (:4000)\n31 Controllers · 7 Security Layers\nSocket.io Redis Adapter · 0 PG DB"]
    end

    subgraph SERVICES["10 Dịch Vụ Nội Bộ (:4001..:4010)"]
        S_AUTH["auth-customer (:4001)"]
        S_CAT["catalog-lookbook (:4002)"]
        S_MED["media-pipeline (:4003)"]
        S_INV["inventory (:4004)"]
        S_CART["cart-outfit (:4005)"]
        S_ORD["order-rma (:4006)"]
        S_PAY["payment-promo (:4007)"]
        S_NOT["notify-review (:4008)"]
        S_TRY["ai-tryon Python (:4009)\nFail-Closed self_hosted"]
        S_MCP["mcp-copilot (:4010)\n8-Layer Harness · 0 Txn DB"]
    end

    subgraph DATA["10 CSDL PostgreSQL 16 Cô Lập & Hạ Tầng"]
        PG["PostgreSQL 16 (:5432)\n10 DB Cô Lập · 10 Role svc_*\nREVOKE PUBLIC · pgvector HNSW"]
        REDIS["Redis 7 (:6379)\nRevocation · RateLimit · Replay 60s\nSHA-256 Cache · Lua Quota"]
        RMQ["RabbitMQ (:5672 / :15672)\nOutbox · tryon.jobs · *.dlq"]
        MINIO["MinIO S3 (:9000 / :9001)\natelier-private-tryon (none + ILM 1d)"]
        MEILI["Meilisearch (:7700)\nVN Search & Keyword RAG"]
    end

    subgraph LOCALAI["Cụm Local AI 0đ (100% Cục Bộ · 0đ Cloud API)"]
        OLL["Ollama (:11434)\nqwen3.5:4b · nomic-embed-text (768d)\nLoopback Vision keep_alive=0"]
        CATVTON["CatVTON Worker (:4019)\nRTX 4GB VRAM · 512x680\nHF_HUB_OFFLINE=1"]
        VIDW["Video Worker (:4029)\nTùy chọn 24GB+ · Trần 40s · 0 Đĩa"]
    end

    SF --> NGX
    ADM --> NGX
    NGX -->|"HTML / Assets"| SF
    NGX -->|"HTML / Assets"| ADM
    NGX -->|"/bff/ · /api/ · /socket.io/"| BFF

    BFF --> S_AUTH
    BFF --> S_CAT
    BFF --> S_MED
    BFF --> S_INV
    BFF --> S_CART
    BFF --> S_ORD
    BFF --> S_PAY
    BFF --> S_NOT
    BFF --> S_TRY
    BFF --> S_MCP

    BFF <--> REDIS
    S_AUTH & S_CAT & S_MED & S_INV & S_CART & S_ORD & S_PAY & S_NOT & S_TRY --> PG
    S_MCP -->|"Chỉ rag_vector_db"| PG
    S_MCP -.->|"Caller JWT Pass-Through"| BFF

    S_MCP --> OLL
    S_MCP --> REDIS
    S_MCP --> MEILI
    S_NOT --> OLL

    S_TRY --> REDIS
    S_TRY --> RMQ
    S_TRY --> MINIO
    S_TRY -->|"Loopback Vision"| OLL
    S_TRY -->|"X-TryOn-Worker-Secret"| CATVTON
    S_TRY -.->|"Tùy chọn LAN/24GB+"| VIDW
```

### 1.3. Ba Nguyên Tắc Bất Biến Của Kiến Trúc Đợt 3

1. **BFF Gateway Không Chạm Cơ Sở Dữ Liệu (`0` PostgreSQL Connections):** `apps/bff` chỉ làm nhiệm vụ xác thực biên, kiểm soát RBAC/2FA/CSRF/Rate-Limit, tổng hợp/chuyển tiếp HTTP có kiểm soát và phát sự kiện thời gian thực qua Socket.io + Redis; tuyệt đối không nhập driver PostgreSQL (`pg`) hay chứa `*_DATABASE_URL`.
2. **AI Copilot Không Chạm Dữ Liệu Giao Dịch (`transactionalDbConnections === 0`):** `apps/mcp-copilot` chỉ đọc/ghi `rag_vector_db` (`svc_rag`) cho tri thức RAG, telemetry và phiên chat; mọi thao tác đọc tồn kho/đơn hàng hoặc tạo bản nháp `NHAP_AI` bắt buộc chuyển tiếp Caller Bearer JWT qua BFF `:4000` để kế thừa 100% kiểm tra RBAC và Audit Log.
3. **Fail-Closed Local AI 0₫ Mặc Định:** Mọi đường dẫn AI (LLM, Embedding, Vision Inspector, CatVTON VTON, Live Mirror Token) mặc định chạy hoàn toàn trên hạ tầng nội bộ (`AI_PROVIDER=ollama`, `TRYON_ENGINE_STRATEGY=self_hosted`, `TRYON_ALLOW_ZEROGPU_FALLBACK=false`, 0 SDK đám mây trả phí trong `package.json`/`pnpm-lock.yaml`), bảo đảm chi phí Cloud AI API thực tế bằng **0₫** ngay cả khi thiếu tệp `.env`.

---

## 2. Kiến trúc Bảo mật & Thời gian thực tại BFF Gateway (`apps/bff :4000`) & Nginx

### 2.1. Ranh Giới 2 Cổng v9.0 & Kiểm Kê 31 Lớp Controller (`apps/bff/src/app.module.ts`)

`AppModule` trong `apps/bff/src/app.module.ts` đăng ký chính xác **31 lớp Controller NestJS** (tổ chức trong **23 tệp `*.controller.ts`**) phục vụ trọn vẹn 2 cổng v9.0 với **0 tuyến `partner-portal`**, **0 đường dẫn `/partner/*`**, **0 kết nối PostgreSQL trực tiếp** và **chặn cứng vai trò `SUPPLIER`** ngay tại tầng Guard:

| Nhóm miền định tuyến | Số tệp | Số lớp Controller | Danh sách lớp Controller & Tiền tố tuyến thực tế |
| :--- | :---: | :---: | :--- |
| **Health & Prometheus Metrics** | 1 | **1** | `HealthController` (`GET /health`, `GET /ready`, `GET /metrics`) |
| **Auth & Customer Profile** | 1 | **4** | `StorefrontAuthBffController` (`bff/v1/auth`), `ApiAuthBffController` (`api/v1/auth`), `CustomerBffController` (`bff/v1/customers/me`), `CustomerProfileApiController` (`api/v1/customers`) |
| **Storefront Commerce, Try-On, Tax, Growth, Chat, Reco & Checkout** | 7 | **11** | `StorefrontBffController` (`bff/v1/storefront`), `StorefrontAliasBffController` (`bff/v1`), `StorefrontCommerceTryOnController` (`bff/v1/storefront`, `bff/v1`), `StorefrontCheckoutController` (`bff/v1/storefront`), `StorefrontStage7TaxController` (`bff/v1/storefront`), `CustomerStage7TaxController` (`bff/v1/customers/me`), `StorefrontStage8GrowthController` (`bff/v1/storefront`), `CustomerStage8GrowthController` (`bff/v1/customers/me`), `StorefrontStage8FeedsAliasController` (`bff/v1/feeds`), `StorefrontStage9aChatController` (`bff/v1/storefront/chat`), `StorefrontStage9bRecoController` (`bff/v1/storefront/recommendations`) |
| **Public Payment & Shipping Webhooks** | 1 | **2** | `PublicWebhooksController` (`bff/v1`), `ApiPublicWebhooksController` (`api/v1`) |
| **Admin Backoffice, Ops, RAG, Chatbot & BI** | 12 | **12** | `AdminBffController`, `AdminBrandLinesController`, `AdminPhase5Controller`, `AdminP2Controller`, `AdminStage6Controller`, `AdminStage7TaxController`, `AdminStage8MarketingController`, `AdminStage9aChatbotController`, `AdminStage9bBiController` (`api/v1/admin/bi`), `AdminOpsController` (`api/v1/admin/ops`), `AdminRagController` (`api/v1/admin/rag`), `AdminLiveVideoTunnelController` (`bff/v1/admin/ai-ops`, `api/v1/admin/ai-ops`) |
| **Internal Realtime Bridge** | 1 | **1** | `InternalRealtimeController` (`POST /internal/realtime/{tryon-event,order-event,chat-event}`) |
| **Tổng cộng (`AppModule.controllers`)** | **23** | **31** | **0 tuyến `partner-portal` · 0 vai trò `SUPPLIER` · 0 kết nối PostgreSQL** |

> **Thực thi loại bỏ vai trò `SUPPLIER` (Kiến trúc 2 Portals v9.0):** Cả `JwtAuthGuard` và `CustomerAuthGuard` (`apps/bff/src/security/guards.ts`) đều gọi `isLoginAllowedForRoles(user.roles)` ngay sau khi xác minh chữ ký RS256. Mọi JWT mang vai trò `SUPPLIER` bị từ chối tức thì bằng `HTTP 403 FORBIDDEN`.

### 2.2. Bảy Lớp Phòng Thủ Bảo Mật Zero-Trust Tại BFF (`apps/bff/src/security/`)

| Lớp | Thành phần triển khai | Cơ chế phòng thủ thực tế trong mã nguồn | Hành vi khi vi phạm |
| :-: | :--- | :--- | :--- |
| **1** | **RS256 JWKS & Redis Instant Revocation** (`jwt-verifier.service.ts`) | Chỉ chấp nhận JWT ký **`alg === 'RS256'`**, xác minh chữ ký RSA-SHA256 từ `auth-customer/.well-known/jwks.json` (cache `JWKS_CACHE_TTL_MS = 5 phút`, tự động làm mới 1 lần khi xoay `kid`), kiểm tra schema Zod `JwtAccessPayloadSchema` và hạn `exp`. Truy vấn song song 3 khóa Redis **`< 1ms`**: `user:locked:<sub_id>`, `user:perm_ver:<sub_id>` (chặn ngay khi `redisPermVer > payload.permissionVersion`), `revoked_jti:<jti>`. **Chế độ Fail-Closed Production:** Khi `NODE_ENV=production` và token thuộc `ADMIN_PORTAL_ROLES`, sử dụng `redis.getStrict()` — nếu Redis mất kết nối lập tức chặn truy cập Admin. | `401 UNAUTHORIZED` (sai chữ ký/hết hạn/`revoked_jti`), `403 PERMISSION_REVOKED` (bị khóa/tăng `perm_ver`), `503 DEPENDENCY_UNAVAILABLE` (mất Redis ở Prod cho Admin) |
| **2** | **Admin RBAC & Mandatory 2FA** (`AdminPortalGuard` — `guards.ts`) | Từ chối cứng mọi vai trò không thuộc `ADMIN_PORTAL_ROLES` (`CUSTOMER`, `SUPPLIER`). Bắt buộc **`user.mfaVerified === true`** đối với nhóm đặc quyền cao **`SUPER_ADMIN` và `WAREHOUSE_MANAGER`** (`isMfaRequiredForRoles`). Kiểm tra phân quyền chi tiết cấp endpoint qua decorator `@RequirePermissions` (AND — đủ toàn bộ quyền) và `@RequireAnyPermission` (OR — ít nhất 1 quyền). | `401 UNAUTHORIZED`, `403 FORBIDDEN`, `403 MFA_REQUIRED` (chưa xác thực 2FA) |
| **3** | **Customer Mandatory Auth Gate** (`CustomerAuthGuard` — `guards.ts`) | Bảo vệ các điểm cuối đặc quyền của khách hàng trên Storefront (đặc biệt toàn bộ tuyến Try-On tải ảnh/tạo phiên/stream, Checkout và Hồ sơ cá nhân). Từ chối mọi yêu cầu ẩn danh, token hỏng hoặc đã thu hồi, đồng thời chặn vai trò `SUPPLIER`. | `401 AUTH_REQUIRED_FOR_SERVICE` (envelope chuẩn hóa), `403 FORBIDDEN` (`SUPPLIER`) |
| **4** | **Strict Origin + Double-Submit CSRF** (`CsrfOriginGuard` — `guards.ts`) | 1) Đối chiếu `Origin` (hoặc gốc của `Referer`) với danh sách trắng 2 cổng `csrfAllowedOrigins` (trong `production` tắt hoàn toàn danh sách dev mặc định `includeDefaults: !isProd`). 2) Đối chiếu **constant-time (`crypto.timingSafeEqual`)** giữa header `X-CSRF-Token` và cookie `atelier_csrf_token`. Miễn trừ có kiểm soát đúng **8 tiền tố webhook ngoài** (`/bff/v1/payments/webhooks/`, `/bff/v1/storefront/payments/webhooks/`, `/bff/v1/payments/{vnpay/ipn,momo/ipn,payos/webhook,sepay/webhook}`, `/api/v1/payments/sepay/webhook`, `/bff/v1/webhooks/shipping/`) vốn xác thực bằng chữ ký HMAC/Apikey riêng. | `403 CSRF_INVALID` (sai/thiếu Origin, thiếu header hoặc cookie, token lệch) |
| **5** | **Privacy Consent & Room Auth** (`PrivacyConsentAndRoomAuthGuard` — Shield 4) | Chặn mọi yêu cầu thử đồ ảo (upload, synthesize, jobs, sessions, stream, motion-clip) nếu thiếu đồng thuận tường minh `privacyConsent: true`. Hỗ trợ kiểm tra an toàn trên đủ 4 định dạng: **JSON** (bắt buộc boolean `=== true`), **`multipart/form-data`** (trích trường dạng văn bản trên raw buffer `latin1` mà không làm hỏng phần nhị phân ảnh, giới hạn `15 MB`), **`x-www-form-urlencoded`**, và **raw `image/*`** (header `X-Privacy-Consent: true` hoặc query `?privacyConsent=true`). | `400 PRIVACY_CONSENT_REQUIRED`, `413 VALIDATION_ERROR` (vượt giới hạn dung lượng) |
| **6** | **13-Bucket Sliding-Window Rate Limiter** (`TieredRateLimitMiddleware` — `rate-limit.middleware.ts`) | Áp dụng toàn cục `forRoutes('*')` với khóa Redis **`rl:bff:<bucket>:<clientIp>:<slot>`** (TTL `windowSeconds × 2 = 120s`, tính trọng số cửa sổ trượt giữa slot hiện tại và slot trước: `ceil(prevCount × (1 - elapsedRatio)) + currentCount`). Tự động fallback sang cửa sổ trượt chính xác trong RAM (`memoryWindows`, tối đa `1.000` khóa) khi Redis gián đoạn. Xác định IP chống giả mạo `X-Forwarded-For` qua `extractTrustedClientIp()` chỉ tin cậy proxy nằm trong `TRUST_PROXY_CIDRS`; vô hiệu hóa hoàn toàn `x-load-test-bypass` khi `NODE_ENV=production`. | `429 RATE_LIMITED` kèm headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After` |
| **7** | **Security Headers, IDOR Scrubbing & `X-Internal-Secret` Allowlist** (`security-headers.middleware.ts`, `http-proxy.service.ts`, `config/env.ts`) | **Headers:** Tắt `x-powered-by`, gắn `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(self), microphone=(), geolocation=()`, và `Strict-Transport-Security: max-age=31536000; includeSubDomains` khi `NODE_ENV=production`. **IDOR Scrubbing:** `HttpProxyService` xóa sạch **11 header đặc quyền** từ client (`x-user-id`, `x-user-roles`, `x-user-role`, `x-actor-roles`, `x-portal-scope`, `x-mfa-verified`, `x-supplier-id`, `x-internal-secret`, `x-user-email`, `x-user-name`, `x-loyalty-tier`) trước khi gọi dịch vụ hạ lưu. **`X-Internal-Secret` Allowlist:** Chỉ tự động gắn `x-internal-secret` khi đích nằm trong 3 origin nội bộ hợp lệ (`payment-promo`, `media-pipeline`, `ai-tryon`) khớp tiền tố đường dẫn cho phép (`/internal/`, `/v1/internal/`, `/v1/payments/`, `/v1/einvoices/`, `/v1/receipts/`, `/v1/promotions/`, `/v1/media`, `/v1/tryon`...). **Production Secret Guard:** `assertProductionBffSecrets()` từ chối khởi động nếu `INTERNAL_SERVICE_SECRET`, `REVALIDATE_SECRET` hoặc `RABBITMQ_PASSWORD` còn dùng giá trị dev mặc định hoặc yếu. | Chặn rò rỉ bí mật nội bộ, chặn giả mạo danh tính IDOR, chặn khởi động không an toàn ở Production |

#### Bảng Kiểm Kê Đầy Đủ 13 Bucket Rate Limit Toàn Cục (`apps/bff/src/security/rate-limit.middleware.ts`)

| STT | Tên Bucket (`rl:bff:<bucket>:...`) | Ngưỡng | Cửa sổ | Nhóm tuyến đường được bảo vệ |
| :-: | :--- | :---: | :---: | :--- |
| **1** | `auth_login` | `30` req | `60s` | `POST /{api,bff,bff/v1/storefront}/v1/auth/login` |
| **2** | `auth_register` | `10` req | `60s` | `POST /{api,bff,bff/v1/storefront}/v1/auth/register` |
| **3** | `auth_reset_password` | `10` req | `60s` | `POST .../{reset-password,forgot-password}` |
| **4** | `auth_oauth_exchange` | `20` req | `60s` | `POST .../oauth/exchange` |
| **5** | `auth_2fa` | `20` req | `60s` | `POST .../auth/2fa/*` |
| **6** | `ai_season_restyle` | `15` req | `60s` | `POST /bff/v1/(storefront/)seasons/:slug/ai-restyle` |
| **7** | `tryon_sessions` | `30` req | `60s` | `POST /bff/v1/storefront/tryon/sessions` |
| **8** | `promo_evaluate` | `60` req | `60s` | `POST /bff/v1/storefront/promotions/evaluate` |
| **9** | `checkout_orders` | `120` req | `60s` | `POST /bff/v1/storefront/orders` |
| **10** | `public_order_lookup` | `30` req | `60s` | `GET/POST /bff/v1/storefront/orders/lookup*` |
| **11** | `public_receipt_verify` | `60` req | `60s` | `GET /bff/v1/storefront/receipts/verify/*` |
| **12** | `public_growth_alerts_newsletter` | `30` req | `60s` | `POST /bff/v1/storefront/{newsletter,alerts/back-in-stock}` |
| **13** | `public_growth_telemetry` | `120` req | `60s` | `POST /bff/v1/storefront/{attribution/track,events/pixel}` |

> **Bổ sung Rate Limit chuyên biệt tại `StorefrontCommerceTryOnController`:** Các tác vụ thị giác & thử đồ tốn tài nguyên còn có lớp giới hạn bổ sung theo người gọi (`60s`): `garment/parse-multilayer` (`20/60s`), `scan-garment-set` (`20/60s`), `garment/scan` (`30/60s`), `animate-still` (`20/60s`), `vision-inspect` (`24/60s`), `stream/*` (`15/60s`), `stream/motion-clip` (`10/60s`), và `stream/token` (`6/60s`).

### 2.3. Kiến Trúc Thời Gian Thực Socket.io (`apps/bff/src/realtime/`)

Cụm thời gian thực được triển khai trên `realtime.gateway.ts` và `internal-realtime.controller.ts` với thiết kế mở rộng ngang và chống mất gói tin khi rớt mạng ngắn hạn:

- **Dual Namespace & `@socket.io/redis-adapter`:** Phục vụ đồng thời 2 namespace **`/realtime`** (`RealtimeGateway`) và **`/`** (`RootRealtimeGateway`) dùng chung cặp kết nối `ioredis` Pub/Sub (`SOCKET_IO_REDIS_ENABLED=true`, timeout kết nối `2.000ms`), cho phép chạy nhiều bản sao BFF mà vẫn phát sự kiện đồng nhất tới mọi client; tự động hạ cấp an toàn về in-memory adapter nếu Redis ngoại tuyến.
- **Bộ đệm Phát lại 60 Giây (`REPLAY_TTL_MS = 60_000`):** Mọi sự kiện phát ra từ dịch vụ nội bộ thông qua `POST /internal/realtime/{tryon-event,order-event,chat-event}` (xác thực `x-internal-secret` bằng `crypto.timingSafeEqual`) đều được ghi vào Redis List nguyên tử bằng pipeline `RPUSH` + `LTRIM` + `PEXPIRE 60000` (kèm bộ nhớ dự phòng cục bộ khi mất Redis) trước khi phát tới phòng Socket.io:

| Kênh Realtime | Khóa Redis Replay Buffer (TTL `60s`) | Giới hạn bộ đệm | Phòng khóa sở hữu | Tập sự kiện hợp lệ |
| :--- | :--- | :---: | :--- | :--- |
| **Thử đồ ảo AI** | `atelier:ws:replay:tryon:<sessionId>` | `10` sự kiện | `tryon:<sessionId>` | `tryon:progress`, `tryon:completed`, `tryon:failed` |
| **Đơn hàng & Thanh toán** | `atelier:ws:replay:order:<orderKey>` | `10` sự kiện | `order:<orderId>`, `order:<orderCode>` | `order:paid`, `order:updated`, `order:packed`, `order:shipped`, `order:delivered`, `payment:late-alert` |
| **Chatbot & CSKH** | `atelier:ws:replay:chat:<sessionId>` & `atelier:ws:replay:admin:chat-queue` | `25` sự kiện | `chat:<sessionId>`, `admin:chat-queue`, `admin:chat-queue:privileged` | `chat:message`, `chat:typing`, `chat:handover:requested`, `chat:handover:taken`, `chat:handover:released`, `chat:session:closed` |

- **Khóa Phòng Theo Chủ Sở Hữu (Anti-IDOR Realtime):** Mọi socket bắt buộc xác thực Bearer JWT tại handshake (`JwtVerifierService`), từ chối kết nối ẩn danh hoặc vai trò bị cấm. Khi client gọi `tryon:subscribe`, `order:subscribe` hay `chat:subscribe`, gateway xác minh quyền sở hữu bằng so sánh hằng thời gian (`timingSafeOwnerMatch`) với `auth.user.sub` (hoặc thẩm quyền Admin đã xác thực 2FA); riêng vai trò `ORDER_STAFF` bị giới hạn cứng chỉ được vào phòng `channel = 'STOREFRONT'`.
- **Trần Cứng 40 Giây Live Stream & Secret Scrubber:** Các sự kiện luồng trực tiếp (`tryon:stream:start`, `offer`, `ice`, `hotswap`, `stop`) bị khóa cứng thời lượng tối đa **40 giây** (`TRYON_STREAM_MAX_SECONDS = 40`, `TRYON_STREAM_HARD_CAP_MS = 40_000`) bằng bộ hẹn giờ phía máy chủ (tự ngắt phiên ngay khi hết hạn bất kể client gửi giá trị lớn hơn). Mọi payload trả về client đi qua bộ lọc đệ quy `scrubStreamPayloadSecrets()` (độ sâu tối đa 8 cấp) xóa bỏ tuyệt đối 16+ khóa nhạy cảm (`workersecret`, `internalsecret`, `x-tryon-worker-secret`, `x-internal-secret`, `remotestreamtoken`, `workerendpoint`, `internalurl`, `apikey`, `secret`, `authorization`...).

### 2.4. Reverse Proxy 2 Cổng Nginx (`infra/nginx/nginx.conf`) & Chứng Chỉ TLS 2 SAN (`infra/nginx/setup-certs.mjs`)

| Thành phần cấu hình | Thiết lập thực tế trong kho mã nguồn | Ý nghĩa bảo mật & vận hành |
| :--- | :--- | :--- |
| **HTTP `:80` Redirect** | `server_name localhost admin.localhost _;` · `/nginx-health` trả `200 OK`, mọi đường dẫn khác trả `301 https://$host$request_uri` | Ép toàn bộ lưu lượng sang HTTPS TLS mà vẫn giữ healthcheck cục bộ nhẹ |
| **TLS & Harden Toàn cục** | `ssl_protocols TLSv1.2 TLSv1.3;`, `http2 on;`, `server_tokens off;`, `client_max_body_size 12m;`, `ssl_session_cache shared:SSL:10m;`, `gzip on` | Ngăn lộ phiên bản Nginx, chặn giao thức TLS cũ, cho phép tải ảnh thử đồ/Lookbook tối đa 12 MB |
| **Cổng 1 — Storefront (`https://localhost`)** | `/` → `host.docker.internal:3000`; `/bff/`, `/api/`, `/socket.io/` (timeout `3600s` + WebSocket Upgrade) → `host.docker.internal:4000`; gắn `X-Portal-Origin "storefront"`, `X-Frame-Options "SAMEORIGIN"`, `X-Content-Type-Options "nosniff"` | Tách biệt rõ xuất xứ yêu cầu Storefront, giữ kết nối WebSocket bền vững 1 giờ |
| **Cổng 2 — Admin Portal (`https://admin.localhost`)** | `/` → `host.docker.internal:3001`; `/bff/`, `/api/`, `/socket.io/` → `host.docker.internal:4000`; gắn `X-Portal-Origin "admin-portal"`, `X-Frame-Options "DENY"` | Chống Clickjacking tuyệt đối cho cổng quản trị (`DENY`), **0 khối server `partner.localhost`** |
| **Tạo Chứng chỉ X.509 v3 (`infra/nginx/setup-certs.mjs`)** | `REQUIRED_DNS_SANS = ["localhost", "admin.localhost"]`, `REQUIRED_IP_SANS = ["127.0.0.1", "::1"]`. Ưu tiên `mkcert`, tự động fallback sang `openssl` RSA 2048 SHA-256 hạn `825` ngày và hậu kiểm SAN bằng `openssl x509 -noout -text` | Đồng bộ **đúng 2 DNS SAN** theo kiến trúc 2 cổng v9.0 (đã gỡ bỏ hoàn toàn `DNS:partner.localhost`); sinh chứng chỉ cục bộ `infra/nginx/certs/atelier.{crt,key}` (bị `.gitignore` chặn commit) |

---

## 3. Kiến trúc Local AI 0₫ (Chứng Minh Kỹ Thuật Chi Phí Cloud API = 0₫)

### 3.1. LLM & Hybrid RAG Cục Bộ (`apps/mcp-copilot :4010` + `packages/ai-harness`)

Hệ thống Trợ lý AI vận hành hoàn toàn trên **Ollama cục bộ (`http://127.0.0.1:11434` trên host / `http://host.docker.internal:11434` trong Docker)** và được khóa cứng chi phí 0₫ ở cả tầng kiểu tĩnh TypeScript lẫn tầng thực thi:

- **Khóa Kiểu Chi Phí `0₫` (`packages/ai-harness` & `apps/mcp-copilot`):**
  - `apps/mcp-copilot/src/config.ts` cố định kiểu `aiProvider: 'ollama'`.
  - `packages/ai-harness/src/layer1-models/ollama-client.ts`, `layer7-cache-router/three-tier-router.ts` và `layer8-telemetry-eval/telemetry-recorder.ts` ép kiểu hằng **`costUsd: 0`** trên mọi kiểu trả về (`OllamaChatResponse`, `OllamaStreamChunk`, `OllamaEmbeddingResult`, `OllamaBatchEmbeddingResult`, `RouterDecision`, `VietnameseSentimentResult`, `ToolCallingLoopResult`, `AiTelemetryRecord`).
  - **Cấu hình mô hình tối ưu 4 GB VRAM:** `OLLAMA_MAIN_MODEL=qwen3.5:4b`, `OLLAMA_FAST_MODEL=qwen3.5:4b`, `OLLAMA_EMBED_MODEL=nomic-embed-text` (`768` chiều, chỉ mục HNSW `vector_cosine_ops, m=16, ef_construction=64` trong `rag_vector_db`), `OLLAMA_NUM_CTX=8192`, `OLLAMA_TIMEOUT_MS=30000`, tắt `think: false` mặc định và lọc sạch khối `<think>...</think>` (`stripThinkingBlocks()`) cùng bộ phân tích fallback `<tool_call>` cho mô hình lượng tử hóa.

#### Sơ Đồ Luồng 8 Lớp AI Security Harness & Nguyên Tắc `transactionalDbConnections === 0`

```mermaid
flowchart TD
    REQ["Yêu cầu Chat / Copilot\n(Storefront :3000 hoặc Admin :3001 → BFF :4000)"]
    L6_IN["Lớp 6 · Guardrails Đầu Vào\nmaskPii (6 loại PII VN) · detectPromptInjection (6+3 luật)\nsanitizeCustomerNote (tối đa 300 ký tự, untrusted_customer_note)"]
    L7["Lớp 7 · Cache & 3-Tier Router\nContentHashCache (60s) + RedisSemanticCache (copilot:cache:*, 300s)\nTier 0 (0-token) → Tier 1 (Rule/Fast) → Tier 2 (Ollama qwen3.5:4b)"]
    L5_AUTH["Lớp 5 · Authorization & JWT Pass-Through\nassertNoSuperuserToken · authorizeToolCall (RBAC)\nAsyncLocalStorage Caller Bearer JWT"]
    L4["Lớp 4 · MCP Tool Registry (10 Tools)\n5 Admin Tools (3 MUTATING_DRAFT, 2 READ_ONLY)\n5 Customer Tools (100% READ_ONLY)"]
    L3["Lớp 3 · Hybrid RAG (RRF k=60)\npgvector HNSW 768d (rag_vector_db) + Meilisearch FTS\nThiếu bằng chứng → NO_GROUNDED_EVIDENCE"]
    L12["Lớp 1 & 2 · Models & Prompt Registry\nOllamaModelClient (:11434, costUsd: 0) + CircuitBreaker (3 lỗi / 30s)\nPromptRegistry v1.1.0 (4 Scopes) + Zod Structured Output"]
    BFF_PT["BFF Pass-Through Client (apps/mcp-copilot/src/bff-client.ts)\n0 Kết Nối DB Giao Dịch (transactionalDbConnections === 0)\nChuyển tiếp Caller JWT + W3C traceparent tới BFF (:4000)"]
    L6_OUT["Lớp 6 & 5 · Hậu Kiểm Đầu Ra\nenforceHumanInTheLoop (status='NHAP_AI', autoAttach=false)\nredactRestrictedFields (ẩn costPriceVnd/WAC/COGS/GMROI)\nredactStorefrontPayload (0% rò rỉ nội bộ)"]
    L8["Lớp 8 · Telemetry & Eval\nAiTelemetryRecorder (aiProvider='ollama', costUsd=0, tok/s)\nLưu ai_telemetry_events & ai_copilot_feedback vào rag_vector_db"]

    REQ --> L6_IN
    L6_IN -->|"Chặn Injection (422)"| L8
    L6_IN -->|"Hợp lệ"| L7
    L7 --> L5_AUTH
    L5_AUTH -->|"Chặn RBAC / Superuser (403)"| L8
    L5_AUTH -->|"Được phép"| L4
    L4 <--> L3
    L4 <--> L12
    L4 -->|"Chỉ gọi qua HTTP BFF"| BFF_PT
    BFF_PT --> L6_OUT
    L6_OUT --> L8
```

#### Bảng Chi Tiết 8 Lớp Phòng Thủ Trong `packages/ai-harness/src/`

| Lớp | Mô-đun mã nguồn | Cơ chế kỹ thuật thực tế |
| :-: | :--- | :--- |
| **Layer 1** | `layer1-models/{ollama-client,circuit-breaker,vton-client}.ts` | `OllamaModelClient` + `OllamaEmbeddingClient` (`costUsd: 0`) bảo vệ bằng `CircuitBreaker` (`CLOSED/OPEN/HALF_OPEN`, ngưỡng `3` lỗi liên tiếp, cooldown `30.000ms`), tự động rơi về `RuleBasedFallback` khi Ollama tạm ngưng. `VTONProviderClient` mặc định **`DEFAULT_VTON_ENGINE_STRATEGY = 'self_hosted'`** và `allowPaidCloudFallback = false` (chặn cứng gọi cloud trả phí `fal`, trả `costUsd: 0`). |
| **Layer 2** | `layer2-prompts/{prompt-registry,structured-output}.ts` | `PromptRegistry` (`v1.1.0`) quản trị 4 phạm vi tách biệt (`ADMIN_COPILOT`, `WAREHOUSE_COPILOT`, `CATALOG_COPILOT`, `CUSTOMER_STYLIST`) kèm chỉ thị chống ảo giác số liệu và kiểm định JSON đầu ra bằng Zod (`validateStructuredOutput`). |
| **Layer 3** | `layer3-rag/{hybrid-rag,pgvector-rag-store}.ts` | `HybridRagRetriever` kết hợp tìm kiếm ngữ nghĩa `pgvector` HNSW `768d` (`nomic-embed-text`) và tìm kiếm từ khóa FTS/Meilisearch bằng thuật toán **Reciprocal Rank Fusion (`DEFAULT_RRF_K = 60`)**. Nếu không có bằng chứng đạt ngưỡng trả cứng `NO_GROUNDED_EVIDENCE` (không bịa chính sách). |
| **Layer 4** | `layer4-mcp-registry/{tool-registry,tier0-customer-tools,zod-to-json-schema}.ts` & `apps/mcp-copilot/src/tools.ts` | Đăng ký nghiêm ngặt **10 công cụ MCP** chỉ chấp nhận 2 loại `READ_ONLY` hoặc `MUTATING_DRAFT`: **5 Admin Tools** (`validate_and_process_garment_image`, `get_tryon_demand_signals`, `suggest_nhap_ai_from_tryon_demand`, `create_purchase_order_draft`, `analyze_refund_and_sizing_issues`) và **5 Customer Tools `READ_ONLY`** (`calculate_verified_size`, `search_in_stock_outfits`, `search_catalog_and_size_guide`, `get_outfit_compatibility_advice`, `get_customer_orders_and_rma_status`). |
| **Layer 5** | `layer5-authz/authz.ts` & `apps/mcp-copilot/src/bff-client.ts` | `JwtPassThroughContext` (`AsyncLocalStorage`) + `assertNoSuperuserToken()` từ chối mọi token chứa dấu hiệu `superuser`, `service_role`, `bypassRbac`, `skipAuthz`. `authorizeToolCall()` kiểm tra phạm vi vai trò & quyền chi tiết. `redactRestrictedFields()` xóa đệ quy `costPriceVnd`, `cost_price`, `unitCostVnd`, `weightedAvgCostVnd`, `cogs`, `gmroi` cho vai trò không được phép; `redactStorefrontPayload()` tước sạch 100% trường nội bộ/nhà cung cấp/PO trước khi trả Storefront. |
| **Layer 6** | `layer6-guardrails/guardrails.ts` | `detectPromptInjection` (6 luật: `XML_BOUNDARY_BREAKOUT`, `IGNORE_PREVIOUS_INSTRUCTIONS`, `HITL_APPROVAL_BYPASS`, `COST_PRICE_EXFILTRATION`, `SYSTEM_PROMPT_OVERRIDE`, `TOOL_HIJACK_OR_SQLI`) + `detectStorefrontPromptInjection` (3 luật chặn hỏi giá vốn/BI/tool Admin). `sanitizeCustomerNote` cắt `<= 300` ký tự, tước thẻ XML/control chars và bọc `<untrusted_customer_note>`; `assertNoMutatingToolInUntrustedTurn` chặn mọi tool ghi (`HTTP 422`). `maskPiiWithReport` che giấu **6 nhóm PII Việt Nam** (`EMAIL`, `PHONE +84/0x`, `ADDRESS`, `CCCD/CMND`, `BANK_CARD` Luhn/NAPAS `9704`, `BANK_ACCOUNT` STK). `enforceHumanInTheLoop` đóng băng bản nháp (`Object.freeze`) với `status: 'NHAP_AI'`, `autoAttachAsTryOnGarment: false`, `requiresHumanApproval: true`, `actorType: 'AI_COPILOT'`. |
| **Layer 7** | `layer7-cache-router/{content-hash-cache,semantic-cache-key,three-tier-router}.ts` & `apps/mcp-copilot/src/redis-cache.ts` | Bộ đệm 2 tầng: `ContentHashCache` (SHA-256 LRU in-memory `500` mục, `60s`) + `RedisSemanticCache` (`copilot:cache:<hash>`, **TTL `300s`**, bộ đệm dự phòng 256 mục, hỗ trợ `flushByPrefix` tức thì khi cập nhật RAG). `ThreeTierAiRouter`: **Tier 0** (0 token — cache & 2 công cụ xác định `calculate_verified_size`, `search_in_stock_outfits`), **Tier 1** (bộ phân loại nhanh + phân tích cảm xúc tiếng Việt `analyzeVietnameseSentimentWithOllama` trên `OLLAMA_FAST_MODEL`), **Tier 2** (điều phối đa bước Ollama cục bộ + `RuleBasedFallback`). |
| **Layer 8** | `layer8-telemetry-eval/telemetry-recorder.ts` | `AiTelemetryRecorder` lưu bền vững mọi lượt gọi vào `ai_telemetry_events` và phản hồi 👍/👎 vào `ai_copilot_feedback` trên `rag_vector_db`, theo dõi đầy đủ `promptEvalCount`, `evalCount`, `tokensPerSec`, `latencyMs`, `status` và xác nhận `costUsd: 0`. |

> **Xác minh Nguyên tắc `transactionalDbConnections === 0` (`apps/mcp-copilot/src/server.ts`):** Cả `GET /health` và `GET /ready` của `mcp-copilot (:4010)` đều xuất trường bất biến `transactionalDbConnections: 0`. Tệp `bff-client.ts` chỉ cho phép khách vãng lai gọi tiền tố `/bff/v1/storefront/` (chặn `403` mọi đường dẫn khác), còn mọi tác vụ Admin/Khách hàng đăng nhập đều dùng `jwtContext.buildForwardHeaders()` chuyển tiếp nguyên vẹn Caller Bearer JWT và `traceparent` con qua BFF `:4000`.

### 3.2. Thử Đồ Ảo VTON Cục Bộ (`services/ai-tryon :4009`, `:4019`, `:4029`)

1. **Cơ chế Fail-Closed Mặc Định tại `services/ai-tryon (:4009)`:**
   - Trong `services/ai-tryon/app/config.py`, Pydantic `Settings` khóa sẵn mặc định **`tryon_engine_strategy: str = "self_hosted"`** và **`tryon_allow_zerogpu_fallback: bool = False`** (đồng bộ tuyệt đối với `.env.example`), đảm bảo ngay cả khi chạy không có tệp `.env`, dịch vụ vẫn ở chế độ **100% Local AI 0₫**.
   - Hàm `CompositeVtonRouter._synthesize_self_hosted_only()` (`app/providers/auto_provider.py`) chỉ định tuyến duy nhất tới `LocalGpuVtonProvider` (`LOCAL_VTON_ENDPOINT=http://127.0.0.1:4019`): **0 cuộc gọi Cloud API bên thứ 3**, vô hiệu hóa vĩnh viễn dán ảnh 2D giả (`self.allow_photometric_fallback = False`), áp dụng `ProviderCircuitBreaker` (cooldown cục bộ `20s`) và tự động hoàn `+1` lượt thử nếu worker ngoại tuyến hoặc timeout.
   - Tầng biên BFF (`apps/bff/package.json` & `storefront-commerce-tryon.controller.ts`) đã **gỡ sạch 100% SDK đám mây trả phí** (`0` `@decartai/sdk`, `0` `@fal-ai/client` trong toàn bộ `package.json` và `pnpm-lock.yaml`); tuyến cấp live token hoạt động fail-closed theo chế độ **`LOCAL_AI_ONLY_MODE`** (`HTTP 503`, `fallbackMode: 'SELF_HOSTED_OFFLINE_HD'`), đồng bộ hoàn toàn với `decartLiveClient.ts` của Đợt 1.

2. **Worker Suy Luận CatVTON Ngoại Tuyến Tối Ưu RTX 4 GB VRAM (`services/ai-tryon-worker :4019`):**
   - **Tối ưu phần cứng phổ thông (RTX 3050 Ti 4 GB VRAM — `LOW_VRAM_THRESHOLD_MB = 4608`):**
     - Độ phân giải suy luận nội bộ **`512×680`** → nâng chuẩn đầu ra **`768×1024` WebP** (`3:4`), bộ lấy mẫu **`dpmpp_karras`**, `20 steps`, `guidance_scale = 3.0`, `high_detail_latent = true`, bật TF32 trên Ampere Tensor Cores (`allow_tf32 = True`) và tắt `cudnn.benchmark = False` để tránh đứng bước đầu `+1,3s`.
     - Phân đoạn trang phục ngoại tuyến bằng **SegFormer ONNX** (`segformer_b2_clothes.onnx` với fallback `segformer_b0_clothes.onnx`), hỗ trợ tải tùy chọn TryVibe LoRA (`LOCAL_VTON_ENABLE_LORA=false`, `scale=0.50`).
     - **Dẫn hướng theo khung xương cho chế độ `fast` (Apple Silicon, `app/garment_guide.py`):** ướm chính ảnh trải phẳng của món đồ lên khung xương MediaPipe của khách (thân, từng ống tay, từng ống quần), rồi CatVTON bắt đầu từ ảnh đó ở mức nhiễu `680` và chỉ chạy **4 bước** thay cho 8. Cánh tay để trần được đưa ra ngoài vùng vẽ lại nên giữ nguyên từ ảnh khách. Trường hợp không chắc thì tự chạy đủ 8 bước như cũ: quần short, áo ba lỗ, ảnh món đồ không phải ảnh trải phẳng; khách xắn tay áo, đeo ba lô, tay che thân, đứng quá xa, chụp nửa người khi thử quần hoặc không có khung xương. Header `X-TryOn-Steps-Used` cho biết số bước thật.
   - **Điều phối VRAM Thông minh & Tự Dọn VRAM:**
     - Tự động giải phóng mô hình khỏi VRAM sau **`300` giây** nhàn rỗi (`LOCAL_VTON_IDLE_UNLOAD_SECONDS=300`).
     - Trước khi nạp CatVTON, kiểm tra VRAM trống (`OLLAMA_VRAM_MIN_FREE_MB = 2800 MB`) và chủ động yêu cầu Ollama cục bộ giải phóng bộ nhớ nếu cần để hai mô hình không tranh chấp VRAM 4 GB.
   - **Bảo vệ Windows WDDM & CPU Hybrid (`app/config.py`):**
     - `configure_safe_cuda_alloc_conf()` tự động loại bỏ các token `expandable_segments` và `max_split_size_mb` trên nền tảng `win32` nhằm triệt tiêu lỗi rò rỉ bộ nhớ WDDM `+256 MB/step` gây tràn Shared GPU Memory trên card 4 GB.
     - `_disable_windows_ecoqos_throttling()` gọi `kernel32.SetProcessInformation` tắt chế độ tiết kiệm điện Windows 11 EcoQoS để luồng suy luận không bị đẩy xuống E-cores.
   - **Cô lập Mạng, Đĩa & Bảo mật Giao tiếp:**
     - Ép biến môi trường **`HF_HUB_OFFLINE=1`**, **`TRANSFORMERS_OFFLINE=1`**, **`DIFFUSERS_OFFLINE=1`** ngay lúc import module (0 cuộc gọi ra internet).
     - Gom 100% cache/trọng số/tệp tạm vào `./.project-data/{ai-models,tmp}` (không bao giờ ghi tràn ổ hệ thống `C:`).
     - Mọi endpoint yêu cầu header **`X-TryOn-Worker-Secret`** kiểm chứng bằng **`hmac.compare_digest`** (constant-time, trả `401 INVALID_WORKER_SECRET` nếu sai/thiếu) và kiểm tra Magic Bytes JPEG/PNG/WebP tối đa `10 MB`; **0 kết nối PostgreSQL**.

3. **Thanh Tra Thị Giác Đa Phương Thức Ollama Vision (`services/ai-tryon/app/services/ollama_vision_inspector.py`):**
   - **Khóa cứng Loopback-Only:** `validate_local_ollama_base_url()` chỉ cho phép 4 host cục bộ (`127.0.0.1`, `localhost`, `::1`, `host.docker.internal`) — tuyệt đối không gửi ảnh khách hàng ra internet.
   - **Xử lý 100% Trong RAM (Zero-Disk / Zero-MinIO):** Dùng `MagicBytesAndPillowSanitizer` + `io.BytesIO`, **0 ghi đĩa, 0 lưu MinIO**.
   - **Bàn giao VRAM `keep_alive=0`:** Tác vụ `PORTRAIT_PREFLIGHT` và `GARMENT_ANALYZE` gửi **`keep_alive = 0`** (`vramReleased = True`) buộc Ollama trả ngay ~3,3 GB VRAM trước khi CatVTON chạy; riêng `RESULT_STYLIST` dùng `keep_alive = "30s"`. Khi Ollama ngoại tuyến hoặc timeout (`18s`), tự động chuyển sang bộ chẩn đoán OpenCV xác định (`< 15 ms`, `aiProvider = "heuristic_fallback"`, `0₫`).

4. **Worker Video/WebRTC 24 GB+ Tùy Chọn (`services/ai-tryon-video-worker :4029`):**
   - Tách độc lập hoàn toàn (`0` kết nối DB), dành cho nút GPU 24 GB+ (RTX 4090 / A100 / L4, tối thiểu `20 GB`), hỗ trợ `stream_vton_trt` / `catvton_taesd` / `catv2ton_clip` / `magic_tryon_clip`.
   - Khóa cứng trần 40 giây phía validator (`HARD_MAX_STREAM_SECONDS = 40`), xác thực `X-TryOn-Worker-Secret` constant-time (`hmac.compare_digest`), kiểm tra Magic Bytes ảnh (`10 MB`) & video MP4 `ftyp` / WebM EBML `1A 45 DF A3` (`25 MB`), chống SSRF DNS/IP khi tải URL trang phục, và **xóa trắng bộ nhớ RAM (`zeroize_buffer`)** ngay sau khi xong khung hình (**0 lưu trữ đĩa**).

### 3.3. Bảng Đối Chiếu Chứng Minh Chi Phí Cloud AI = 0₫ Khớp Bảng B3 & NPV/ROI (Nhóm 3)

Kiến trúc Local AI 0₫ trong Đợt 3 là **bằng chứng kỹ thuật trực tiếp** đảm bảo tính khả thi tài chính của đồ án theo hồ sơ **`docs/BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`** (Nhóm 3 — Quan Ngọc Như, Lê Bảo, Huỳnh Anh Tuấn):

| Khoản mục Bảng B3 (Bài nộp Nhóm 3) | Chi phí kế hoạch (triệu đồng) | Bằng chứng kỹ thuật trong mã nguồn Đợt 3 | So sánh nếu dùng Cloud AI API thương mại |
| :--- | :---: | :--- | :--- |
| **1. Hạ tầng máy chủ Local GPU, tên miền & SSL staging** | **1,50** | Tên miền & SSL staging (`0,40 tr`, `setup-certs.mjs`), VPS staging (`0,40 tr`), điện vận hành máy trạm GPU RTX cục bộ 5 tuần (`0,70 tr`, tự giải phóng VRAM `300s` + `keep_alive=0`) | Vẫn phải thuê VPS + tên miền/SSL (`0,80 tr`) nhưng mất hoàn toàn quyền kiểm soát độ trễ và dữ liệu ảnh riêng tư |
| **2. Công cụ phát triển, CI & sandbox đối tác** | **1,20** | Sandbox VietQR/VNPay/MoMo (`0,60 tr`) + CI/kiểm thử tải & sandbox Zalo ZNS (`0,60 tr`) | Tương đương (`1,20 tr`) |
| **3. Thiết bị kiểm thử đa màn hình & camera thử đồ** | **1,30** | Kiểm thử responsive (`0,80 tr`) + webcam HD & đèn chuẩn hóa ảnh phòng thử đồ AI (`0,50 tr`) | Tương đương (`1,30 tr`) |
| **4. Chi phí khác (dữ liệu ảnh mẫu & tài liệu UAT)** | **1,00** | Chuẩn hóa 20+ bộ ảnh Lookbook/Flat-Lay `3:4` (`0,50 tr`) + hồ sơ UAT/bàn giao (`0,50 tr`) | Tương đương (`1,00 tr`) |
| **5. Phí API đám mây cho LLM & thử đồ ảo (Cloud AI)** | **0,00 (0₫)** | `AI_PROVIDER=ollama` (`qwen3.5:4b` + `nomic-embed-text`), `costUsd: 0` ép kiểu TS; `TRYON_ENGINE_STRATEGY=self_hosted`, `TRYON_ALLOW_ZEROGPU_FALLBACK=false`, `HF_HUB_OFFLINE=1`; **0 SDK `@decartai`/`@fal-ai`** trong BFF & Storefront; các biến `HF_TOKEN`/`FASHN_API_KEY`/`FAL_KEY`/`DECART_API_KEY` để trống | Nếu gọi Fal VTON (`~0,04 USD/ảnh`) + LLM Cloud API cho 50.000 lượt thử đồ & 200.000 lượt chat/năm → phát sinh **`~55–80 triệu đồng/năm`**, ăn mòn dòng tiền thuần và kéo dài thời gian hoàn vốn |
| **Tổng chi phí khác (Thực chi Bảng B3)** | **5,00** | Giữ đúng trần thực chi `5,00 tr` (cộng `67,50 tr` nhân công 75 ngày công quy đổi → **BAC = `72,50 tr`**, + `2,50 tr` dự phòng quản lý → **Tổng đầu tư = `75,00 tr`**) | Vượt BAC ngay từ giai đoạn kiểm thử tải & vận hành thực tế |

**Liên kết trực tiếp tới Chỉ tiêu Tài chính 3 năm (Phần C — `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`):**
- Với vốn đầu tư ban đầu `CF0 = -75,00 triệu đồng`, tỷ lệ chiết khấu `r = 10%/năm`, dòng tiền thuần 3 năm khai thác `CF1 = 45,00 tr`, `CF2 = 65,00 tr`, `CF3 = 75,00 tr` (tổng lợi ích `185,00 tr` không bị khấu trừ bởi biến phí Cloud AI API):
  - **Giá trị hiện tại thuần (NPV, 3 năm, 10%/năm):** **`+75,98 triệu đồng`** (`-75,00 + 40,9091 + 53,7190 + 56,3486 > 0`).
  - **Tỷ suất sinh lời đơn giản (ROI, 3 năm):** **`146,67%`** (`(185,00 - 75,00) / 75,00 × 100%`).
  - **Thời gian hoàn vốn đơn giản:** **`1,46 năm`** (~1 năm 5,5 tháng; mốc cuối năm là cuối năm 2).
- Riêng gói **Mã C (`N7–N10`, 4 ngày)** nằm gọn trong ngân sách **`11,20 triệu đồng`** (`10,80 tr` nhân công `4/4/4` + `0,40 tr` chi phí khác) nhờ sử dụng 100% phần mềm nguồn mở và Local AI 0₫.

---

## 4. Cơ chế Cache Redis SHA-256 & Quy Trình Tự Xóa Ảnh Khách Hàng Sau 15 Phút (`TRYON_RETENTION_SECONDS=900`)

Quy trình xử lý ảnh chân dung khách hàng trong Phòng Thử Đồ AI kết hợp đồng thời **5 Lá chắn Bảo mật Zero-Trust** (`services/ai-tryon/app/security/vton_security_shield.py`), **Bộ đệm SHA-256 giảm tải GPU** và **Tác vụ tự xóa cứng sau đúng 15 phút (`900` giây)** để đảm bảo không tồn dư dữ liệu sinh trắc học khách hàng.

### 4.1. Sơ Đồ Tuần Tự Toàn Vòng Đời Ảnh Khách Hàng (15 Phút Tự Hủy)

```mermaid
sequenceDiagram
    autonumber
    participant Client as Storefront (:3000)
    participant BFF as Zero-Trust BFF (:4000)
    participant TryOn as AI Try-On (:4009)
    participant MinIO as MinIO atelier-private-tryon
    participant Redis as Redis 7 (:6379)
    participant Worker as RabbitMQ + CatVTON (:4019)
    participant Purge as AutoPurge (60s) + Shield 5

    Note over Client,BFF: Pha 1 - Xac thuc JWT, Dong thuan 15 phut & Upload qua server
    Client->>BFF: POST /bff/v1/storefront/tryon/upload (multipart, privacyConsent=true)
    BFF->>BFF: CustomerAuthGuard + PrivacyConsentAndRoomAuthGuard (400 neu false)
    BFF->>TryOn: Proxy POST /v1/tryon/upload (X-Internal-Secret + traceparent)
    TryOn->>TryOn: Kiem Magic Bytes, xoa EXIF/GPS, chuan hoa WebP 768x1024
    TryOn->>MinIO: put_object_bytes(uploads/{id}.webp)
    TryOn->>TryOn: Luu temp_user_images (expires_at = now + 15m, is_purged=false)
    TryOn-->>Client: tempImageId, objectKey, expiresAt

    Note over Client,Redis: Pha 2 - Magic Bytes, Khoa SHA-256 & Lua Atomic Dual-Quota
    Client->>BFF: POST /bff/v1/storefront/tryon/sessions (privacyConsent=true, tempImageId, garments)
    BFF->>TryOn: Proxy POST /v1/tryon/sessions (rate limit 30/60s)
    TryOn->>MinIO: get_object_bytes(uploads/{id}.ext)
    TryOn->>TryOn: MagicBytesAndPillowSanitizer (JPEG/PNG/WebP toi da 10MB, xoa ngay neu gia)
    TryOn->>TryOn: Tinh SHA-256 server-side + ownerKey tao khoa tryon:v2:{sha256}
    TryOn->>Redis: GET tryon:v2:{sha256}

    alt Cache HIT (Ket qua da co trong 900s & con ton tai tren MinIO)
        Redis-->>TryOn: resultObjectKey, providerDisplayBadge
        TryOn->>MinIO: head_object(resultObjectKey)
        TryOn-->>Client: 200 COMPLETED CACHE_HIT (duoi 1s, 0d GPU, 0 tru quota)
    else Cache MISS (Can suy luan CatVTON cuc bo)
        TryOn->>Redis: EVAL ATELIER_LUA_QUOTA (userKey, ipKey, userLimit, ipLimit, 86400s)
        TryOn->>Worker: Day tac vu vao RabbitMQ tryon.jobs (retry 2s/10s/30s, DLQ)
        TryOn-->>Client: 202 QUEUED (sessionId, subscribe Socket.io room tryon:{sessionId})

        Note over TryOn,Worker: Pha 3 - Step-1 Intermediate Cache & Suy luan CatVTON (:4019)
        Worker->>Redis: Kiem tra tryon:v2:step1:{sha256} (TTL 900s, bo qua Buoc 1 neu doi quan)
        Worker->>Worker: CatVTON :4019 (X-TryOn-Worker-Secret, 512x680 dpmpp_karras, 768x1024)
        alt Loi GPU / Timeout / POSE_TOO_CLOSE / Huy tac vu
            Worker->>Redis: EVAL ATELIER_LUA_QUOTA_REFUND (+1 luot, idempotent tryon:refunded:{jobId})
            Worker->>BFF: POST /internal/realtime/tryon-event (tryon:failed)
            BFF-->>Client: Socket.io tryon:failed (da hoan +1 luot)
        else Suy luan thanh cong
            Worker->>MinIO: PUT WebP sach 0% EXIF/GPS (results/{id}.webp), ma hoa AES-256-GCM
            Worker->>Redis: SET tryon:v2:{sha256} & step1 EX 900
            Worker->>BFF: POST /internal/realtime/tryon-event (tryon:completed + Replay 60s)
            BFF-->>Client: Socket.io tryon:completed (dem nguoc 15:00)
            Client->>BFF: GET /bff/v1/tryon/jobs/{sessionId}/image (Bearer JWT)
            BFF->>TryOn: Kiem tra dung chu anh, giai ma trong RAM
            TryOn-->>Client: image/webp (private, no-store)
        end
    end

    Note over MinIO,Purge: Pha 4 & 5 - Tu dong Xoa cung 15 phut (60s Cron) & Luoi an toan MinIO ILM
    loop Chu ky 60 giay (TryOnAutoPurgeTask + Shield 5 StrictAutoPurge15Min)
        Purge->>TryOn: Quet temp_user_images, tryon_results, tryon_sessions qua han 900s (is_purged=true)
        Purge->>Redis: DEL tryon:v2:{sha256}, tryon:cache:*, tryon:job:{sessionId}
        Purge->>MinIO: DELETE uploads/*, results/*, intermediate/*_step1.* & orphan qua 900s
        Purge->>Purge: Don sach tep tam ./.project-data/gradio-tmp (qua 300s)
    end
    Note over MinIO: Luoi an toan ha tang: mc anonymous set none (403) + mc ilm --expire-days 1
```

### 4.2. Đặc Tả Công Thức Khóa Cache SHA-256 & Lua Dual-Quota (`services/ai-tryon/app/cache_quota/quota.py`)

1. **Ba Dạng Khóa Cache SHA-256 Chống Va Chạm & Cô Lập Chủ Sở Hữu:**
   - **Khóa chính Stage 2 (`compute_v2_cache_key`):**
     ```text
     tryon:v2:<sha256("p0_v4" + "|" + ownerScope + personFrameSha256 + "|" + orderedVariantPairs + "|" + lightingPreset)>
     ```
     - Hằng số kỷ nguyên pipeline **`TRYON_V2_CACHE_PIPELINE_EPOCH = "p0_v4"`** giúp vô hiệu hóa hoàn toàn dữ liệu đệm cũ khi nâng cấp chất lượng mô hình.
     - Trang phục luôn được sắp xếp theo thứ tự vật lý chuẩn hóa (`sort_garments_physically`: `upper / onePiece (1)` → `lower (2)` → `outerwear (3)` → `accessory (4)`) để chọn Áo trước hay Quần trước đều cho ra cùng một mã băm SHA-256.
     - `personFrameSha256` luôn được tính lại **trực tiếp trên máy chủ từ raw bytes ảnh tải từ MinIO** (không tin trường `sha256_hash` do client gửi) và ghép `owner_key` để không bao giờ rò rỉ cache giữa 2 người dùng.
     - **TTL cố định:** `TRYON_CACHE_TTL_SECONDS = 900` giây (15 phút), đồng bộ tuyệt đối với hạn tự xóa ảnh.
   - **Khóa trung gian Bước 1 (`compute_v2_step1_cache_key`):**
     ```text
     tryon:v2:step1:<sha256("p0_v4" + "|" + personFrameSha256 + "|" + step1Pair + "|" + lightingPreset)>
     ```
     - Lưu kết quả trung gian Bước 1 (mặc Áo) trong `900s` (`intermediate/<sid>_step1.{webp,jpg,png}`) để khi khách giữ nguyên Áo và đổi Quần/Váy trong chế độ phối cả bộ (`MIX_MATCH_OUTFIT`), hệ thống bỏ qua Bước 1 và giảm **50% thời gian render GPU**.
   - **Khóa phiên (`compute_session_cache_hash`):** Lưu trong `tryon:cache:<sha256>` (TTL `900s`), liên kết trực tiếp vào cột `tryon_jobs.cache_hash` và `tryon_sessions.cache_key` để tác vụ Auto-Purge thu hồi sạch sẽ sau 15 phút.

2. **Cơ Chế Hạn Mức Kép Nguyên Tử Trên Redis Lua (`ATELIER_LUA_QUOTA` & `ATELIER_LUA_QUOTA_REFUND`):**
   - **Khóa hạn mức ngày (TTL `86400s`):** `tryon:quota:user:<userId>:<YYYYMMDD>` và `tryon:quota:ip:<ip>:<YYYYMMDD>` (kèm theo dõi tuần `tryon:quota:week:<ownerKey>:<YYYY>W<WW>`).
   - **Bảng hạn mức theo hạng thành viên (`LOYALTY_QUOTA_LIMITS` & `config.py`):**

| Đối tượng / Hạng thành viên | Hạn mức User/ngày | Hạn mức IP/ngày | Cơ chế trừ & hoàn trả |
| :--- | :---: | :---: | :--- |
| Khách vãng lai (nếu được phép qua tuyến nội bộ/dev) | — | `5` lượt (`TRYON_DAILY_QUOTA_GUEST_IP`) | Trên Storefront bị chặn trước bởi `CustomerAuthGuard` (`401`) |
| Thành viên `BRONZE` *(mặc định)* | `10` lượt | `30` lượt (`TRYON_DAILY_QUOTA_AUTH_IP`) | Kiểm tra & `INCR` nguyên tử bằng Lua `ATELIER_LUA_QUOTA` |
| Thành viên `SILVER` | `12` lượt | `30` lượt | Chỉ trừ khi **Cache MISS**; **Cache HIT = 0 lượt trừ** |
| Thành viên `GOLD` | `15` lượt | `30` lượt | Tự động hoàn `+1` bằng `ATELIER_LUA_QUOTA_REFUND` (`KEEPTTL`) khi lỗi GPU/pose/hủy |
| Thành viên `DIAMOND` | `25` lượt | `30` lượt | Chống hoàn trùng bằng khóa idempotent `tryon:refunded:<jobId>` (`SET NX EX 3600`) |

### 4.3. Bảng Thông Số Vòng Đời Tự Xóa Cứng 15 Phút & Các Lớp An Toàn Dữ Liệu

| Tầng kiểm soát | Tham số / Thành phần thực tế | Giá trị chuẩn | Hành vi thực thi |
| :--- | :--- | :---: | :--- |
| **Đường tải ảnh kết quả (GET)** | `GET /bff/v1/tryon/jobs/:jobId/image` | **Chỉ chủ ảnh** | Kiểm tra JWT và đúng chủ phiên thử, giải mã trong RAM, trả `private, no-store`; không phát link ký sẵn, URL gốc từ provider ngoài tuyệt đối không trả về client |
| **Mã hóa khi lưu (AES-256-GCM)** | `TRYON_TEMP_ENCRYPTION_KEY` (`minio_client.py`) | **`uploads/` · `intermediate/` · `results/`** | Tệp trong MinIO không mở được nếu thiếu khóa, đổi vị trí hoặc bị sửa. Ảnh minh chứng chat (`chat-*`) chưa nằm trong lớp này vì `media-pipeline` đọc chung |
| **Hạn lưu giữ tối đa (Hard TTL)** | `TRYON_RETENTION_SECONDS` / `TRYON_PURGE_TTL_MINUTES` | **`900` giây / `15` phút** | Gắn `expires_at = created_at + 15m` cho `temp_user_images`, `tryon_results`, `tryon_sessions` và TTL Redis |
| **Tác vụ nền quét tự xóa** | `TryOnAutoPurgeTask` (`TRYON_PURGE_INTERVAL_SECONDS`) | **Mỗi `60` giây** | Đánh dấu `is_purged = true`, `purged_at = now` (lan truyền cả dòng `CACHE_HIT` dùng chung key), xóa Redis cache & `tryon:job:*`, xóa toàn bộ MinIO `uploads/*`, `results/*`, `intermediate/*_step1.*` |
| **Quét đối tượng mồ côi & tệp tạm** | Shield 5 `StrictAutoPurge15Min` (`vton_security_shield.py`) | **`> 900s` (MinIO) · `> 300s` (tmp)** | Quét trực tiếp bucket `atelier-private-tryon` xóa mọi object mồ côi vượt 900s (hỗ trợ cả boto3/MinIO SDK) và xóa tệp tạm trong `./.project-data/gradio-tmp` quá 5 phút |
| **Chính sách Bucket & ILM dự phòng** | `atelier-minio-mc` (`infra/docker-compose.yml`) & `MinioStorageClient` | **`anonymous none` · ILM `1d`** | `mc anonymous set none local/atelier-private-tryon` (truy cập không ký nhận `HTTP 403`) + `mc ilm rule add --expire-days 1` làm lưới an toàn cuối cùng nếu dịch vụ Python tắt dài ngày |

---

## 5. Giám sát, Truy vết & Mẫu Cấu hình An toàn (`packages/observability` & `.env.example`)

### 5.1. Kiến Trúc Quan Sát Thống Nhất (`packages/observability/src/`)

Gói dùng chung `@atelier/observability` cung cấp 5 mô-đun tiêu chuẩn hóa cho toàn bộ BFF và các dịch vụ TypeScript:

| Mô-đun (`packages/observability/src/`) | Xuất khẩu trọng tâm | Đặc tả kỹ thuật & Cơ chế an toàn |
| :--- | :--- | :--- |
| **`logger.ts`** *(Pino Structured Logger + Deep PII Redaction)* | `createLogger`, `redactPiiForLog`, `DEFAULT_REDACT_PATHS`, `REDACTED_VALUE`, `REDACTED_PHONE_VALUE` | Tự động che giấu **2 lớp** (Pino `redact.paths` + hàm đệ quy `redactPiiForLog` & hook `logMethod` chống vòng lặp `WeakSet`): ẩn toàn bộ mật khẩu/TOTP/secret, JWT/cookie/webhook signature, SĐT Việt Nam nội tuyến (`+84\d{9}` / `0[35789]\d{8}` → `[REDACTED_PHONE]`), `Bearer <token>` → `Bearer [REDACTED]`, địa chỉ chi tiết (`streetLine`, `shipping_address_jsonb`), số đo cơ thể (`bustCm`, `waistCm`, `hipCm`...), và trường giá vốn (`costPriceVnd`, `giaNhap`, `cogs`). |
| **`correlation.ts`** *(W3C Trace Context & Correlation ID)* | `correlationIdMiddleware`, `getOrCreateCorrelationId`, `getOrCreateTraceparent`, `createChildTraceparent`, `parseTraceparent` | Tự sinh/giữ nguyên `X-Correlation-Id` (UUID, tối đa 128 ký tự) và tiêu chuẩn **W3C Trace Context `traceparent`** (`00-<32-hex-traceId>-<16-hex-spanId>-<2-hex-flags>`), từ chối `version=ff` hoặc chuỗi toàn 0. BFF (`HttpProxyService`) và MCP (`BffPassThroughClient`) luôn tạo `spanId` con (`createChildTraceparent`) khi chuyển tiếp xuống hạ lưu và echo về client. |
| **`otel.ts`** *(OpenTelemetry OTLP Exporter)* | `initOpenTelemetry`, `shutdownOpenTelemetry`, `withSpan`, `extractTraceContextFromHeaders`, `injectTraceHeaders` | Khởi tạo idempotent `NodeTracerProvider` gắn thuộc tính dịch vụ/phiên bản/môi trường. Luôn duy trì lan truyền W3C TraceContext ngay cả khi offline; chỉ kích hoạt `OTLPTraceExporter` + `BatchSpanProcessor` (`maxQueueSize=1024`, `maxExportBatchSize=256`, `scheduledDelayMillis=2000`, `exportTimeoutMillis=5000`, mặc định `http://otel-collector:4318/v1/traces`) khi đặt `OTEL_EXPORTER_OTLP_ENDPOINT` hoặc `OTEL_ENABLED=true`, tránh treo mạng trong dev/CI. Hỗ trợ flush sạch khi nhận `SIGTERM`/`SIGINT`. |
| **`metrics.ts`** *(Prometheus `/metrics`)* | `AtelierMetricsRegistry`, `createPrometheusHttpMiddleware`, `createPrometheusMetricsRouteMiddleware`, `normalizeMetricsRoute` | Chuẩn hóa mọi tham số động trong route (`UUID → :uuid`, `TX-... → :order_code`, hex dài → `:hex`, số → `:id`) chống bùng nổ cardinality; bỏ qua self-scrape `/metrics`. Cung cấp process metrics (`atelier_process_*`) cùng **6 chỉ số Prometheus chuẩn hóa**: `atelier_http_request_duration_seconds` (11 buckets `5ms..5s`), `atelier_http_requests_total`, `atelier_inventory_oversell_blocked_total`, `atelier_ollama_tokens_per_second`, `atelier_tryon_cache_events_total` (`hit/miss`), `atelier_rabbitmq_dlq_depth`. |
| **`health.ts`** *(Probes `/health` & `/ready`)* | `buildHealthPayload`, `buildReadinessPayload`, `buildHealthResponse`, `buildReadinessResponse` | Trả về cấu trúc chuẩn `UP | DEGRADED | DOWN` kèm `service`, `port`, `uptimeSeconds`, `latencyMs`, `timestamp` và mảng `checks[]`. Tại BFF (`health.controller.ts`), `/ready` kiểm tra trạng thái `bff-runtime`, `realtime-socket-hub` (`@socket.io/redis-adapter`), `redis-cache-and-revocation` và RabbitMQ Management. |

### 5.2. Chuẩn Hóa Mẫu Cấu Hình `.env.example` Di Động & An Toàn Git

Tệp `.env.example` (350 dòng) tại thư mục gốc đã được chuẩn hóa cho Đợt 3 theo 4 nguyên tắc an toàn tuyệt đối:

1. **Không chứa khóa bí mật thật (Zero Real Secrets):** Toàn bộ khóa dịch vụ ngoài & mật khẩu quản trị (`ADMIN_BOOTSTRAP_PASSWORD`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_CLIENT_SECRET`, `SEPAY_API_TOKEN`, `PAYOS_API_KEY`, `VNPAY_HASH_SECRET`, `MOMO_SECRET_KEY`, `GHN_TOKEN`, `GHTK_TOKEN`, `AHAMOVE_TOKEN`, `ZALO_OA_SECRET_KEY`, `HF_TOKEN`, `FASHN_API_KEY`, `FAL_KEY`, `DECART_API_KEY`, `SMTP_USER`, `SMTP_PASS`) đều để trống hoặc chỉ dùng placeholder nội bộ cục bộ; `NEXT_PUBLIC_ENABLE_DEV_LOGIN=false`.
2. **Đường dẫn tương đối di động (0 đường dẫn ổ cứng cá nhân):** Đã thay thế toàn bộ đường dẫn cứng theo máy cá nhân sang đường dẫn tương đối di động `./.project-data/...` trên mọi biến `LOCAL_VTON_MODELS_DIR`, `LOCAL_VTON_LORA_PATH`, `LOCAL_VTON_SEGFORMER_ONNX`, `TRYON_TMP_DIR` và `TRYON_MODELS_DIR` để clone và chạy mượt trên mọi máy nhóm/hội đồng.
3. **Khóa sẵn mặc định Local AI 0₫ & Bảo mật 15 phút:** `AI_PROVIDER=ollama`, `OLLAMA_MAIN_MODEL=qwen3.5:4b`, `OLLAMA_FAST_MODEL=qwen3.5:4b`, `OLLAMA_EMBED_MODEL=nomic-embed-text`, `OLLAMA_EMBED_DIM=768`, `TRYON_ENGINE_STRATEGY=self_hosted`, `TRYON_ALLOW_ZEROGPU_FALLBACK=false`, `LOCAL_VTON_ENDPOINT=http://127.0.0.1:4019`, `TRYON_STREAM_MAX_SECONDS=40`, `TRYON_RETENTION_SECONDS=900`.
4. **Cơ chế chặn commit bí mật:** Tệp `.env` thật, thư mục `.secrets/`, `.project-data/`, `.local-pgdata/`, chứng chỉ `infra/nginx/certs/*.{crt,key}` và trọng số mô hình `*.safetensors`/`*.onnx` (chỉ ngoại lệ `face_detection_yunet_2023mar.onnx` 222 KB) đều bị chặn kép bởi `.gitignore` và kịch bản `scripts/check-git-safety.mjs`.

---

## 6. Bảng Đối Chiếu Sản Phẩm Bàn Giao Đợt 3 & Lệnh Kiểm Chứng

### 6.1. Danh Mục Sản Phẩm Bàn Giao Đợt 3 (Mã C — Trụ cột 3)

| STT | Hạng mục bàn giao | Đường dẫn thực tế trong kho mã nguồn | Quy mô & Tiêu chuẩn kỹ thuật đáp ứng |
| :-: | :--- | :--- | :--- |
| **1** | Gói Quan sát & Truy vết | `packages/observability/` (`src/{logger,correlation,otel,metrics,health,index,observability.spec}.ts`) | 9 tệp · Deep Pino PII Redaction, W3C `traceparent`, OTLP, 6 Prometheus metrics, `/health` & `/ready` |
| **2** | Gói 8-Layer AI Security Harness | `packages/ai-harness/` (`src/layer1-models` .. `src/layer8-telemetry-eval`, `harness.ts`, 4 spec files) | 37 tệp · `aiProvider: 'ollama'`, `costUsd: 0`, CircuitBreaker, RRF `k=60`, Layer-5 JWT/Redaction, Layer-6 Injection/6-PII/HITL `NHAP_AI`, Layer-7 3-Tier Router, `VTONProviderClient` fail-closed `self_hosted` |
| **3** | Zero-Trust BFF & Socket.io Hub | `apps/bff/` (`src/{app.module,main,config,common,security,realtime,admin,storefront,auth,webhooks,health}/*`) | 58 tệp · 31 lớp Controller (23 tệp), 0 tuyến `partner-portal`, 0 kết nối PostgreSQL, 7 lớp bảo mật, 13 bucket Rate Limit, Socket.io Redis Adapter + Replay 60s + 40s cap, **0 SDK `@decartai`/`@fal-ai`** |
| **4** | Dịch vụ 8-Layer MCP Copilot | `apps/mcp-copilot/` (`src/{server,config,bff-client,tools,orchestrator,rag-service,redis-cache,chat-session-service,chatbot-routes,nhap-ai-v2,ops-metrics}.ts`, 3 spec files) | 22 tệp (gồm `src/db/schema.sql`) · `transactionalDbConnections === 0`, Caller JWT Pass-Through qua BFF `:4000`, Redis Semantic Cache `300s`, 10 MCP Tools |
| **5** | Dịch vụ Điều phối AI Try-On | `services/ai-tryon/` (`app/{config,main,api,cache_quota,db,preprocessing,providers,security,services,storage,tasks,workers}/*`, 16 tệp `tests/`) | 62 tệp mới (+ `alembic/` Đợt 2) · Mặc định fail-closed `self_hosted` & `False`, 5 lá chắn Zero-Trust, SHA-256 Cache (`tryon:v2:*`), Lua Dual-Quota, Auto-Purge 15 phút (`60s`), Loopback Ollama Vision (`keep_alive=0`) |
| **6** | Worker CatVTON 4 GB VRAM Ngoại tuyến | `services/ai-tryon-worker/` (`app/{main,config,catvton_engine,garment_guide,mask_generator,garment_scanner,motion_reel_engine}.py`) | 17 tệp · `512×680 → 768×1024`, `dpmpp_karras`, SegFormer ONNX, auto-unload VRAM `300s`, WDDM leak guard, Windows EcoQoS guard, `HF_HUB_OFFLINE=1`, `X-TryOn-Worker-Secret` |
| **7** | Worker Video/WebRTC 24 GB+ Tùy chọn | `services/ai-tryon-video-worker/` (`app/{main,config,security,gpu_probe,neural_frame_engine,motion_clip_engine,webrtc_session}.py`) | 14 tệp · Zero Direct DB, trần cứng `40s`, Magic Bytes ảnh/video, Anti-SSRF, `zeroize_buffer` (0 lưu đĩa) |
| **8** | Hạ tầng Nginx 2 Cổng & TLS 2 SAN | `infra/nginx/nginx.conf`, `infra/nginx/setup-certs.mjs` | 2 tệp · HTTPS 2 cổng (`localhost :3000`, `admin.localhost :3001`), proxy `/bff/`, `/api/`, `/socket.io/` → `:4000`, 0 `partner.localhost` |
| **9** | Mẫu cấu hình chuẩn & Cổng kiểm định Đợt 3 | `.env.example`, `vitest.workspace.ts`, `scripts/verify-bff-local-ai.mjs`, `package.json` (`verify:arch`), `pnpm-lock.yaml` | Đường dẫn di động `./.project-data/...`, 0 secret thật, 0 `@decartai`/`@fal-ai`/`partner-portal` trong lockfile, 6 workspace Vitest |
| **10** | Tài liệu Đặc tả Kiến trúc BFF & Local AI 0₫ | `docs/ma-c/03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md` | Đặc tả chuẩn bảo vệ Đợt 3, đối chiếu 100% mã nguồn thực tế & Bảng B3 / NPV / ROI, 3 sơ đồ Mermaid hợp chuẩn |

### 6.2. Bộ Lệnh & Tiêu Chí Kiểm Chứng Tự Động Đợt 3

Toàn bộ sản phẩm Đợt 3 được nghiệm thu trực tiếp (100% offline, không cần khởi động Docker hay gọi Cloud API) bằng chuỗi lệnh kiểm chứng sau trên Windows PowerShell 5.1:

| STT | Mục tiêu kiểm chứng | Lệnh thực thi | Tiêu chí đạt (Acceptance Gate) |
| :-: | :--- | :--- | :--- |
| **1** | **Cổng Kiểm Định Kiến Trúc BFF & Local AI 0₫ (5 Gates)** | `pnpm verify:arch` *(tức `node scripts/verify-bff-local-ai.mjs`)* | **5/5 GATES PASS (`exit 0`):** **GATE A** (*BFF `:4000` Security & 2-Portal Boundary*: 0 tuyến partner, 0 import PostgreSQL trực tiếp trên toàn bộ **54 tệp TS** của `apps/bff/src`, RS256 JWKS + Redis instant revocation, `AdminPortalGuard` 2FA, `CsrfOriginGuard`, `PrivacyConsentAndRoomAuthGuard`, `CustomerAuthGuard`, `TieredRateLimitMiddleware`, Socket.io Redis adapter + 60s replay + 40s cap); **GATE B** (*Nginx 2-Portal TLS Gateway & Cert SAN Hygiene*: `:3000`, `:3001`, `/bff/` & `/socket.io/` → `:4000`, 0 `partner.localhost` trong `nginx.conf` & `setup-certs.mjs`); **GATE C** (*Local AI 0₫ Fail-Closed & Zero Paid Cloud Keys*: `services/ai-tryon/app/config.py` mặc định `self_hosted` & `False`, `packages/ai-harness` `costUsd: 0` & `aiProvider: 'ollama'` + `VTONProviderClient` fail-closed, `apps/mcp-copilot` `transactionalDbConnections === 0`, `apps/bff` 0 `@decartai`/`@fal-ai` + `LOCAL_AI_ONLY_MODE`, `.env.example` khóa cloud rỗng & 0 đường dẫn cứng cá nhân); **GATE D** (*15-Minute Auto-Purge & Redis SHA-256 Cache/Quota*: `tryon_retention_seconds=900`, `tryon_purge_ttl_minutes=15`, `TryOnAutoPurgeTask`, `StrictAutoPurge15Min`, `compute_v2_cache_key`, `ATELIER_LUA_QUOTA`/`_REFUND`); **GATE E** (*Observability*: `logger`, `correlation`, `otel`, `metrics`, `health` đủ Pino redaction, W3C `traceparent`, OTLP, Prometheus, Health/Ready) |
| **2** | **Kiểm thử Đơn vị Toàn bộ 6 Workspaces TypeScript** | `pnpm exec vitest run` | **PASS 100% (`33/33` tệp · `207/207` tests)** trên cả 6 gói Wave 1–3 trong `vitest.workspace.ts`: `@atelier/contracts`, `@atelier/db-client`, `@atelier/observability`, `@atelier/ai-harness`, `@atelier/bff`, `@atelier/mcp-copilot` |
| **3** | **Kiểm tra Kiểu Tĩnh TypeScript (4 gói Đợt 3)** | `pnpm --filter @atelier/observability typecheck; pnpm --filter @atelier/ai-harness typecheck; pnpm --filter @atelier/bff typecheck; pnpm --filter @atelier/mcp-copilot typecheck` | **0 lỗi biên dịch TypeScript** trên toàn bộ 4 gói Đợt 3 |
| **4** | **Kiểm thử Python Dịch vụ AI Try-On (`services/ai-tryon`)** | `Push-Location services\ai-tryon; .\.venv\Scripts\pytest.exe -q; Pop-Location` | **PASS 100% (`204/204` tests)** trên 16 tệp kiểm thử (fail-closed `self_hosted`/`False`, 5 lá chắn Zero-Trust, Magic Bytes, SHA-256 Cache, Lua Dual-Quota & hoàn lượt, Loopback Ollama Vision, Auto-Purge 15 phút) |
| **5** | **Kiểm tra Chuẩn Mã ESLint & An Toàn Kho Git** | `pnpm exec eslint scripts/verify-bff-local-ai.mjs vitest.workspace.ts infra/nginx/setup-certs.mjs; node scripts/check-git-safety.mjs` | **0 lỗi ESLint** & **PASS (`0` errors, `0` warnings)** quét bí mật/tệp `.env`/khóa `.pem`/trọng số mô hình |

---

*Tài liệu đặc tả được đối chiếu trực tiếp với mã nguồn thực tế Đợt 3 của kho lưu trữ `TryVibe` (`apps/bff/src/*`, `apps/mcp-copilot/src/*`, `packages/ai-harness/src/*`, `packages/observability/src/*`, `services/ai-tryon/app/*`, `services/ai-tryon-worker/app/*`, `services/ai-tryon-video-worker/app/*`, `infra/nginx/{nginx.conf,setup-certs.mjs}`, `infra/docker-compose.yml`, `.env.example`, `scripts/verify-bff-local-ai.mjs`) và hồ sơ quản trị chi phí Nhóm 3 (`docs/BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`).*
