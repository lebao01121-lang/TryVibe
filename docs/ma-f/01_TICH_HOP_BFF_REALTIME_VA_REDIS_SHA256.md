# Đặc Tả Mã F — Phần 1: Tích Hợp Website Bán Hàng Với Gợi Ý AI & Thử Đồ Ảo Qua BFF `:4000`, Socket.io Realtime & Redis SHA-256 Cache

| Hạng mục | Thông tin đối chiếu (BT04 · Nhóm 03) |
| --- | --- |
| **Mã công việc** | **F** — *Tích hợp các chức năng website bán hàng với gợi ý AI & thử đồ ảo (BFF :4000, Socket.io realtime, Redis SHA-256 cache, thanh toán & thông báo)* |
| **Đợt bàn giao** | **Đợt F1 (N17–N18)** — Tích hợp luồng bán hàng ↔ Gợi ý AI & Thử đồ ảo qua BFF `:4000`, Socket.io Realtime & Redis SHA-256 Cache |
| **Phụ trách** | **TV2 (Lê Bảo — `2380600137`)** · Phối hợp: TV3 (Huỳnh Anh Tuấn — `2380602439`), TV1 (Quan Ngọc Như — `2380601592`) |
| **Thời gian / Ngân sách Mã F** | 4 ngày (`N17`–`N20`, Mốc `M4` ngày 20) · `11,40` triệu đồng (`10,80` tr nhân công + `0,60` tr CI/kiểm thử tải & sandbox Zalo ZNS) |
| **Kiến trúc mục tiêu** | TryVibe · Fashion Atelier **v9.0** — 2 cổng (`:3000`, `:3001`), BFF `:4000`, 10 DB cô lập, **Local AI 0₫** (Ollama + CatVTON, tự xóa ảnh sau 15 phút) |

---

## 1. Tổng Quan Tích Hợp Đợt F1

Sau khi hoàn tất kiến trúc nền tảng (**Mã C**) và lập trình toàn bộ 8 microservice bán hàng (**Mã D**), **Đợt F1 của Mã F** kết nối chặt chẽ hai cổng giao diện (`apps/storefront`, `apps/admin-portal`) với cụm dịch vụ gợi ý thông minh (`apps/mcp-copilot`, `packages/ai-harness`, `services/catalog-lookbook`) và cụm thử đồ ảo cục bộ (`services/ai-tryon`, `services/ai-tryon-worker`, `services/ai-tryon-video-worker`) thông qua **3 trục tích hợp lõi**:

1. **Điều phối tập trung qua BFF Gateway (`:4000`):** Mọi luồng Chatbot tư vấn, gợi ý phối đồ Mix & Match, tư vấn size, thử đồ ảo 2D/3D và tra cứu AI Ops đều đi qua `apps/bff` với xác thực RS256 JWKS, bảo vệ `X-Internal-Secret`, giới hạn tốc độ Redis và `traceparent` xuyên dịch vụ.
2. **Đẩy trạng thái thời gian thực qua Socket.io Realtime (`/realtime` & `/`):** Kết hợp `@socket.io/redis-adapter`, phòng khóa theo chủ sở hữu (`tryon:*`, `order:*`, `chat:*`, `admin:chat-queue`), bộ đệm phát lại **60 giây** (`atelier:ws:replay:*`) và cơ chế dự phòng HTTP Polling.
3. **Tối ưu GPU & Bảo vệ chi phí 0₫ bằng Redis SHA-256 Cache:** Lưu kết quả thử đồ theo khóa băm nội dung `tryon:v2:<sha256>` (`TTL = 900s`), trả ngay `CACHE_HIT` (`< 1.000 ms`, **0₫** và **không trừ hạn mức quota**) kết hợp khóa nguyên tử Lua (`ATELIER_LUA_QUOTA` / `ATELIER_LUA_QUOTA_REFUND`) và cơ chế tự xóa ảnh sau **15 phút** (`TRYON_RETENTION_SECONDS=900`).

```mermaid
flowchart LR
    subgraph Portals["2 Cổng Giao Diện v9.0"]
        SF["Storefront (:3000)\nSào 3D · Phối đồ · Thử đồ AI · Chat"]
        AD["Admin Portal (:3001)\nAI Ops · Chatbot Queue · Lookbook"]
    end

    subgraph Edge["Tầng Điều Phối Biên & Realtime"]
        BFF["BFF Gateway (:4000)\n31 Controllers · RS256 · RBAC · Rate Limit"]
        WS["Socket.io Gateway (/realtime)\nRedis Adapter · 60s Replay Buffer"]
        RDS["Redis (:6379)\nSHA-256 Cache (900s) · Lua Quota · Replay"]
    end

    subgraph CommerceAI["Tích Hợp Bán Hàng ↔ Gợi Ý AI & Thử Đồ Ảo 0₫"]
        CAT["catalog-lookbook (:4002)\nSKU · Size · Lookbook · RAG"]
        CART["cart-outfit (:4005)\nCombo 5-10% · Saved Outfits"]
        MCP["mcp-copilot (:4010)\n8-Layer Harness · Ollama qwen3.5:4b (0₫)"]
        VTON["ai-tryon (:4009)\nSHA-256 · Auto-Purge 15p (900s)"]
        GPU["ai-tryon-worker (:4019) & video-worker (:4029)\nCatVTON Offline · Zero Cloud API"]
    end

    SF --> BFF
    AD --> BFF
    SF <--> WS
    AD <--> WS
    BFF <--> WS
    BFF <--> RDS
    BFF --> CAT
    BFF --> CART
    BFF --> MCP
    BFF --> VTON
    MCP --> BFF
    VTON <--> RDS
    VTON --> GPU
    VTON -.->|"Sự kiện tiến độ /realtime"| BFF
```

---

## 2. Tích Hợp BFF `:4000` Với Gợi Ý Thời Trang Thông Minh & Phối Đồ

| Tuyến tích hợp qua BFF (`:4000`) | Dịch vụ đích & tệp nguồn | Cơ chế bảo mật & tích hợp |
| --- | --- | --- |
| `POST /bff/v1/storefront/chat` & phiên hội thoại Stage 9A | [storefront-stage9a-chat.controller.ts](../../apps/bff/src/storefront/storefront-stage9a-chat.controller.ts) → [apps/mcp-copilot](../../apps/mcp-copilot/src/chatbot-routes.ts) (`:4010`) | Chặn Prompt Injection (`Layer 6`), ẩn `costPriceVnd` (`Layer 5`), truyền JWT gọi lại BFF (`transactionalDbConnections === 0`), Ollama `qwen3.5:4b` + `nomic-embed-text` (`costUsd: 0`). |
| `POST /bff/v1/storefront/tryon/*` (tải ảnh, tạo phiên, đa lớp Mix & Match) | [storefront-commerce-tryon.controller.ts](../../apps/bff/src/storefront/storefront-commerce-tryon.controller.ts) → [services/ai-tryon](../../services/ai-tryon/app/api/tryon_v1.py) (`:4009`) | Bắt buộc `privacyConsent=true` (`PrivacyConsentAndRoomAuthGuard`), khóa `LOCAL_AI_ONLY_MODE` (0 `@decartai` / `@fal-ai`), truyền `X-Cache-Key` SHA-256 và `X-Internal-Secret`. |
| `GET /bff/v1/storefront/products/:slug/reviews` & khuyến mãi | [storefront-bff.controller.ts](../../apps/bff/src/storefront/storefront-bff.controller.ts) → `catalog-lookbook` (`:4002`), `notify-review` (`:4008`), `payment-promo` (`:4007`) | Ghép dữ liệu đánh giá phân tích cảm xúc tiếng Việt từ `@atelier/ai-harness` (0₫), gợi ý size theo bảng đo và tự thêm bộ phối đồ (`cart-outfit :4005`) với chiết khấu Combo `5%` / `10%`. |
| `GET /api/v1/admin/ops/ai-health` & hàng đợi chat nhân viên | [admin-ops.controller.ts](../../apps/bff/src/admin/admin-ops.controller.ts) & [admin-stage9a-chatbot.controller.ts](../../apps/bff/src/admin/admin-stage9a-chatbot.controller.ts) | Yêu cầu `AdminPortalGuard` (RBAC + 2FA), tổng hợp phễu thử đồ AI, tỷ lệ cache hit, phản hồi Copilot và tiếp nhận chuyển giao chat realtime `admin:chat-queue`. |

---

## 3. Tích Hợp Socket.io Realtime & Redis SHA-256 Cache

### 3.1. Cơ chế Socket.io Realtime (`apps/bff/src/realtime/`)
- **Adapter phân tán & Replay 60 giây:** [realtime.gateway.ts](../../apps/bff/src/realtime/realtime.gateway.ts) vận hành trên `/realtime` và `/` với `@socket.io/redis-adapter`; mọi sự kiện quan trọng được ghi đệm vào Redis (`atelier:ws:replay:{tryon,order,chat}:*`, TTL `60s`) giúp client tự bù sự kiện khi rớt mạng tạm thời.
- **Cô lập phòng theo chủ sở hữu:** [guards.ts](../../apps/bff/src/security/guards.ts) xác thực token và khóa quyền tham gia phòng `tryon:<sessionId>`, `order:<orderCode>`, `chat:<sessionId>` đúng chủ sở hữu; [internal-realtime.controller.ts](../../apps/bff/src/realtime/internal-realtime.controller.ts) chỉ nhận phát sự kiện từ dịch vụ nội bộ kèm `X-Internal-Secret`.
- **An toàn luồng video GPU & dự phòng:** Áp giới hạn cứng `TRYON_STREAM_MAX_SECONDS=40` giây, bộ lọc xóa secret đầu ra và cấu hình hạ tầng container GPU tách biệt tại [docker-compose.video-gpu.yml](../../infra/docker/docker-compose.video-gpu.yml) (`tmpfs` RAM-only, không ghi khung hình ra đĩa, non-root `no-new-privileges:true`).

### 3.2. Cơ chế Redis SHA-256 Cache & Tự Xóa Ảnh 15 Phút
- **Khóa băm nội dung SHA-256:** [quota.py](../../services/ai-tryon/app/cache_quota/quota.py) tính khóa `tryon:v2:<sha256(epoch|owner|personFrameSha256|orderedVariantPairs|lighting)>` và khóa trung gian bước 1 `tryon:v2:step1:<sha256>` với thời gian sống `TTL = 900s` (15 phút).
- **Trúng cache `CACHE_HIT` (`< 1.000 ms`, 0₫, 0 trừ quota):** Khi khách thử lại cùng tổ hợp trang phục & ánh sáng trong cửa sổ 15 phút, hệ thống trả ngay kết quả từ cache mà không đẩy vào hàng đợi GPU và không trừ hạn mức lượt thử.
- **Hạn mức nguyên tử Lua & tự hoàn quota:** Kịch bản `ATELIER_LUA_QUOTA` trừ hạn mức nguyên tử và `ATELIER_LUA_QUOTA_REFUND` tự hoàn `+1` lượt nếu tác vụ GPU thất bại; [auto_purge.py](../../services/ai-tryon/app/tasks/auto_purge.py) quét mỗi `60s` để xóa cứng bản ghi `tryon_db`, đối tượng MinIO `atelier-private-tryon` và khóa cache quá 15 phút.

```mermaid
sequenceDiagram
    actor KH as Khách hàng (Storefront :3000)
    participant BFF as BFF Gateway + Socket.io (:4000)
    participant RDS as Redis Cache & Quota (:6379)
    participant VTON as AI Try-On API (:4009)
    participant GPU as CatVTON Worker (:4019)

    KH->>BFF: POST /bff/v1/storefront/tryon/sessions (privacyConsent=true)
    BFF->>VTON: Proxy kèm X-Internal-Secret + traceparent
    VTON->>RDS: Kiểm tra khóa SHA-256 tryon:v2:<hash>
    alt Trúng cache (CACHE_HIT < 1000ms)
        RDS-->>VTON: Trả kết quả cached (TTL <= 900s, 0 trừ quota)
        VTON-->>BFF: Trả kết quả ngay + phát sự kiện /realtime
        BFF-->>KH: Hiển thị ảnh thử đồ tức thì (0₫)
    else Trượt cache (CACHE_MISS)
        VTON->>RDS: Chạy ATELIER_LUA_QUOTA (trừ hạn mức nguyên tử)
        VTON->>GPU: Gửi khung hình & áo (X-TryOn-Worker-Secret, Local 0₫)
        GPU-->>VTON: Trả ảnh kết quả & giải phóng VRAM
        VTON->>RDS: Lưu cache tryon:v2:<hash> (TTL = 900s)
        VTON->>BFF: POST /internal/realtime/emit (tiến độ -> hoàn tất)
        BFF-->>KH: Socket.io push (kèm 60s Replay Buffer / HTTP Polling)
    end
    Note over RDS,VTON: Sau đúng 15 phút (900s), TryOnAutoPurgeTask xóa cứng DB + MinIO + Cache
```

---

## 4. Danh Mục Sản Phẩm Bàn Giao Đợt F1 & Lệnh Kiểm Chứng

| Tệp bàn giao Đợt F1 | Vai trò trong kiểm chứng tích hợp Mã F |
| --- | --- |
| [scripts/verify-p1-integration.mjs](../../scripts/verify-p1-integration.mjs) | Kiểm chứng 5 luồng tích hợp đầu–cuối live: Storefront Chatbot RAG + chống Prompt Injection, OTP quên mật khẩu Mailpit, Server VTON `:4009` SHA-256 `CACHE_HIT` (`0` trừ quota), Review Sentiment NLP + Promotions + tự hủy đơn, và xuất phản hồi Copilot không lộ PII. |
| [scripts/verify-phase4.mjs](../../scripts/verify-phase4.mjs) | Kiểm chứng 8 kịch bản tích hợp trọng tâm: Flash Sale 50-request đồng thời (`0%` oversell), deadlock 20-request ngược thứ tự, Outfit Studio Combo (`5%`/`10%`) + gộp giỏ, cách ly `tryon_db` & bucket riêng `403`, **2-Step `MIX_MATCH_OUTFIT` qua Socket.io + HTTP Polling**, **Redis SHA-256 `< 1000ms` & hoàn quota `+1`**, tự xóa cứng 15 phút và cô lập 2 cổng. |
| [scripts/verify-self-hosted-vton.mjs](../../scripts/verify-self-hosted-vton.mjs) | Bộ kiểm chứng 5 cổng tự động cho VTON tự vận hành 0₫ (đã chuẩn hóa di động 100%, gỡ đường dẫn cứng ổ `D:`): Zero 3rd-party default, Zero-PII guard, 4GB VRAM Worker contract, 5 Zero-Trust Shields và Typecheck. |
| [scripts/verify-tryon-3d.mjs](../../scripts/verify-tryon-3d.mjs) | Kiểm chứng giao diện tích hợp Phòng thử đồ 3D/AR live trên Storefront `:3000` + BFF `:4000` (3 chế độ 3D/Ảnh/Camera, WebGL + GPU guard `data-camera-active`, tối đa 3 Saved Looks, chọn size & thêm giỏ hàng, kiểm tra Mobile `390×844`; đã chuẩn hóa đường dẫn output di động). |
| [infra/docker/docker-compose.video-gpu.yml](../../infra/docker/docker-compose.video-gpu.yml) | Hồ sơ Docker Compose tích hợp GPU Worker `:4029` (yêu cầu `REMOTE_STREAM_VTON_SECRET`, `tmpfs` RAM-only 512 MB không lưu ảnh/video trên đĩa, giới hạn `40s`). |
| [docs/ma-f/01_TICH_HOP_BFF_REALTIME_VA_REDIS_SHA256.md](01_TICH_HOP_BFF_REALTIME_VA_REDIS_SHA256.md) | Tài liệu đặc tả kỹ thuật Đợt F1 (tệp hiện tại). |

### Bộ lệnh kiểm chứng nhanh
```powershell
# Kiểm tra an toàn Git và 4 cổng hồi quy offline
node scripts/check-git-safety.mjs
node scripts/verify-ui-atelier.mjs
pnpm verify:db
pnpm verify:arch
pnpm verify:ma-d

# Kiểm tra cú pháp bộ kịch bản tích hợp Đợt F1
node --check scripts/verify-p1-integration.mjs
node --check scripts/verify-phase4.mjs
node --check scripts/verify-self-hosted-vton.mjs
node --check scripts/verify-tryon-3d.mjs

# (Khi đã chạy toàn hệ thống bằng .\run.ps1) Chạy kiểm chứng tích hợp live
node scripts/verify-p1-integration.mjs
node scripts/verify-phase4.mjs
node scripts/verify-tryon-3d.mjs
```
