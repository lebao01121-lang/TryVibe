# Đặc Tả Mã F — Phần 2: Tích Hợp Thanh Toán Đa Cổng, Đổi Trả RMA, Thông Báo Email/Zalo ZNS & Giám Sát Observability (4 Dashboard Grafana)

| Hạng mục | Thông tin đối chiếu (BT04 · Nhóm 03) |
| --- | --- |
| **Mã công việc** | **F** — *Tích hợp các chức năng website bán hàng với gợi ý AI & thử đồ ảo (BFF :4000, Socket.io realtime, Redis SHA-256 cache, thanh toán & thông báo)* |
| **Đợt bàn giao** | **Đợt F2 (N18–N19)** — Tích hợp Thanh toán đa cổng, Đổi trả RMA, Thông báo Email/Zalo ZNS Sandbox & Hệ sinh thái Giám sát Observability (4 Dashboard Grafana) |
| **Phụ trách** | **TV2 (Lê Bảo — `2380600137`)** · Phối hợp: TV3 (Huỳnh Anh Tuấn — `2380602439`), TV1 (Quan Ngọc Như — `2380601592`) |
| **Thời gian / Ngân sách Mã F** | 4 ngày (`N17`–`N20`, Mốc `M4` ngày 20) · `11,40` triệu đồng (`10,80` tr nhân công + `0,60` tr CI/kiểm thử tải & sandbox Zalo ZNS) |
| **Kiến trúc mục tiêu** | TryVibe · Fashion Atelier **v9.0** — 2 cổng (`:3000`, `:3001`), BFF `:4000`, 10 DB cô lập, **Local AI 0₫**, Observability nội bộ (OTel + Prometheus + Tempo + Loki + Grafana `:3005`) |

---

## 1. Tổng Quan Tích Hợp Đợt F2

Tiếp nối **Đợt F1** (tích hợp Website bán hàng ↔ Gợi ý AI & Thử đồ ảo qua BFF `:4000`, Socket.io Realtime và Redis SHA-256 Cache), **Đợt F2** hoàn thiện mảnh ghép **vận hành giao dịch khép kín & khả năng quan sát toàn hệ thống** gồm 3 lớp:

1. **Tích hợp Thanh toán đa cổng & Đổi trả RMA khép kín qua BFF `:4000`:** Cổng Webhook công khai không cần CSRF nhưng bắt buộc kiểm chứng chữ ký **HMAC-SHA256**, bảo toàn `rawBody` gốc, chống xử lý trùng 100% qua bảng `processed_webhooks`, bảo vệ biên thanh toán trễ (`LATE_PAYMENT_NEEDS_REFUND` không bao giờ âm kho) và khép kín 2 chế độ đổi trả (`INSTANT_2WAY` & `STANDARD_QC`).
2. **Tích hợp Thông báo đa kênh Email (SMTP/Mailpit) & Zalo ZNS Sandbox qua RabbitMQ + DLQ:** Phát sự kiện bất đồng bộ qua Outbox/RabbitMQ sang `notify-review` (`:4008`), hỗ trợ chuẩn hóa số điện thoại Việt Nam `84xxxxxxxxx`, lưu cache Zalo OA Access Token trên Redis, tự thử lại 3 lần theo cấp số giãn cách (`400ms → 1200ms → 2400ms`) và đẩy thư lỗi sang hàng đợi chết **DLX/DLQ** để vận hành đối soát không mất thông báo.
3. **Hệ sinh thái Giám sát Observability tập trung (5 thành phần + 4 Dashboard Grafana):** Thu thập Metric (Prometheus), Distributed Trace (OpenTelemetry Collector → Tempo theo chuẩn W3C `traceparent`) và Structured Log đã che PII (Pino → Loki), tự động nạp sẵn **4 Dashboard Grafana (32 biểu đồ)** theo dõi HTTP SLO, chống oversell tồn kho, Local AI 0₫ và Outbox/RabbitMQ/DLQ.

```mermaid
flowchart LR
    subgraph External["Cổng Thanh Toán & Giao Vận Sandbox"]
        PGW["SePay / VietQR · VNPay\nMoMo · PayOS (HMAC-SHA256)"]
        SHIP["GHN · GHTK · ViettelPost · AhaMove"]
    end

    subgraph Core["Tầng BFF & Microservices Giao Dịch"]
        BFF["BFF Gateway (:4000)\nPublicWebhooks · Checkout · AdminPhase5"]
        PAY["payment-promo (:4007)\nHMAC · processed_webhooks · TT78 e-Invoice"]
        ORD["order-rma (:4006)\nOrder Saga · Late-Pay Guard · RMA"]
        MQ["RabbitMQ (:5672 / :15692)\nOutbox Exchange + DLX/DLQ"]
        NTF["notify-review (:4008)\nEmail SMTP/Mailpit · Zalo ZNS · DLQ"]
    end

    subgraph Obs["Hệ Sinh Thái Observability (infra/observability)"]
        OTEL["OTel Collector (:4317/:4318/:8889)"]
        PROM["Prometheus (:9090)\nScrape 11 dịch vụ + RabbitMQ"]
        TEMPO["Tempo (:3200)\nW3C traceparent"]
        LOKI["Loki (:3100)\nPino JSON Logs (Redacted PII)"]
        GRAF["Grafana (:3005)\n4 Dashboard Provisioned (32 panels)"]
    end

    PGW -->|"IPN / Webhook"| BFF
    SHIP -->|"Tracking Webhook"| BFF
    BFF --> PAY
    BFF --> ORD
    PAY --> MQ
    ORD --> MQ
    MQ --> NTF
    NTF -.->|"Socket.io /realtime"| BFF

    BFF --> OTEL
    PAY --> OTEL
    ORD --> OTEL
    NTF --> OTEL
    OTEL --> TEMPO
    OTEL --> LOKI
    PROM --> GRAF
    TEMPO --> GRAF
    LOKI --> GRAF
```

---

## 2. Tích Hợp Thanh Toán Đa Cổng, Webhook Idempotency & Đổi Trả RMA

| Luồng tích hợp | Thành phần & tệp nguồn | Cơ chế bảo vệ & kiểm chứng |
| --- | --- | --- |
| **Webhook / IPN Thanh toán & Vận chuyển** | [public-webhooks.controller.ts](../../apps/bff/src/webhooks/public-webhooks.controller.ts) → [payments.controller.ts](../../services/payment-promo/src/payments/payments.controller.ts) & [shipping.controller.ts](../../services/order-rma/src/controllers/shipping.controller.ts) | Chuyển tiếp nguyên vẹn `rawBody`, raw query string và toàn bộ header chữ ký (`x-sepay-signature`, `x-vnpay-signature`, `x-momo-signature`, `x-payos-signature`, `x-ghn-signature`, ...); sai chữ ký trả `401`. |
| **4 Adapter Thanh toán Sandbox** | [sepay.adapter.ts](../../services/payment-promo/src/payments/adapters/sepay.adapter.ts) · [vnpay.adapter.ts](../../services/payment-promo/src/payments/adapters/vnpay.adapter.ts) · [momo.adapter.ts](../../services/payment-promo/src/payments/adapters/momo.adapter.ts) · [payos.adapter.ts](../../services/payment-promo/src/payments/adapters/payos.adapter.ts) | Xác thực HMAC-SHA256, chống phát lại 100% qua `processed_webhooks` (5 IPN trùng liên tiếp chỉ cộng thanh toán 1 lần duy nhất) và cập nhật `flash_sold <= flash_quota` nguyên tử. |
| **Checkout Saga, Late-Payment & RMA** | [storefront-checkout.controller.ts](../../apps/bff/src/storefront/storefront-checkout.controller.ts) · [admin-phase5.controller.ts](../../apps/bff/src/admin/admin-phase5.controller.ts) · [order-rma.service.ts](../../services/order-rma/src/services/order-rma.service.ts) · [rma.controller.ts](../../services/order-rma/src/controllers/rma.controller.ts) | Chốt giá từ máy chủ, hỗ trợ `Idempotency-Key`, đơn đã `CANCELLED` nhận IPN trễ tự chuyển `LATE_PAYMENT_NEEDS_REFUND` (0 âm kho), hỗ trợ đủ 2 luồng RMA `INSTANT_2WAY` & `STANDARD_QC` kèm ảnh đóng gói và hoàn tiền phân bổ chính xác. |
| **Hóa đơn điện tử TT78 & Biên lai HMAC** | [einvoice.service.ts](../../services/payment-promo/src/einvoice/einvoice.service.ts) · [receipts.service.ts](../../services/payment-promo/src/receipts/receipts.service.ts) | Bất biến chứng từ thuế (`TAX_DOCUMENT_IMMUTABLE`), chữ ký mã hóa URL biên lai chống sửa đổi tham số (`tamper defense`), kiểm chứng đầy đủ trong bộ E2E Stage 9B. |

---

## 3. Tích Hợp Thông Báo Email (Mailpit/SMTP) & Zalo ZNS Sandbox Qua RabbitMQ DLQ

- **Chuẩn hóa số điện thoại & chế độ Sandbox an toàn:** [zalo-zns.client.ts](../../services/notify-review/src/notifications/zalo-zns.client.ts) tự động chuẩn hóa số điện thoại Việt Nam (`0901234567` / `+84 901 234 567` → `84901234567`), lưu Zalo OA token trên Redis (`zalo:oa:access_token`, TTL `82.800s`), mặc định chạy `LOCAL_SANDBOX_DRYRUN` khi chưa nạp credential production (0 chi phí phát sinh ngoài ý muốn).
- **Cơ chế Retry & Hàng đợi chết (DLX/DLQ):** [notification.service.ts](../../services/notify-review/src/notifications/notification.service.ts) và [notify-dlq.service.ts](../../services/notify-review/src/notifications/notify-dlq.service.ts) thử lại tối đa **3 lần** với độ trễ giãn cách `[400, 1200, 2400]` ms; mọi thông báo thất bại sau 3 lần được chuyển vào RabbitMQ DLQ để Admin theo dõi và phát lại (replay), không làm treo giao dịch thanh toán chính.
- **Email giao dịch & bảo mật:** Gửi email xác nhận đơn hàng, mã OTP 2FA/quên mật khẩu, ảnh đóng gói đơn hàng, thông báo PO nhập hàng và biên lai điện tử qua SMTP/Mailpit (`:1025` / UI `:8025`) với cơ chế chống gửi trùng (`idempotency`).

```mermaid
sequenceDiagram
    participant PGW as Cổng Thanh Toán (SePay/VNPay/MoMo/PayOS)
    participant BFF as BFF Gateway (:4000)
    participant PAY as payment-promo (:4007)
    participant ORD as order-rma (:4006)
    participant MQ as RabbitMQ + DLX/DLQ
    participant NTF as notify-review (:4008)

    PGW->>BFF: POST /bff/v1/webhooks/:provider (rawBody + HMAC)
    BFF->>PAY: Chuyển tiếp rawBody + chữ ký + traceparent
    PAY->>PAY: Kiểm tra HMAC-SHA256 & bảng processed_webhooks
    alt Chữ ký sai hoặc IPN trùng
        PAY-->>BFF: 401 Unauthorized (sai HMAC) / 200 Idempotent No-Op (trùng)
    else Thanh toán hợp lệ lần đầu
        PAY->>ORD: Cập nhật trạng thái PAID (hoặc LATE_PAYMENT_NEEDS_REFUND)
        ORD->>MQ: Phát sự kiện order.paid / rma.updated qua Outbox
        MQ->>NTF: Tiêu thụ sự kiện kèm correlationId
        par Đa kênh thông báo + Realtime
            NTF->>NTF: Gửi Email SMTP/Mailpit (xác nhận đơn / biên lai)
            NTF->>NTF: Gửi Zalo ZNS (chuẩn 84xxx, retry 3x: 400/1200/2400ms)
            NTF->>BFF: POST /internal/realtime/emit (phòng order:<orderCode>)
        end
        Note over MQ,NTF: Nếu ZNS/SMTP lỗi sau 3 lần thử -> định tuyến vào RabbitMQ DLQ
    end
```

---

## 4. Hạ Tầng Giám Sát Observability & 4 Dashboard Grafana

Hồ sơ [docker-compose.observability.yml](../../infra/observability/docker-compose.observability.yml) triển khai trọn bộ ngăn xếp quan sát tập trung trên mạng nội bộ `atelier_net` (chỉ mở duy nhất cổng Grafana `${GRAFANA_BIND_PORT:-3005}`, khóa cứng yêu cầu `GRAFANA_ADMIN_PASSWORD` không dùng mật khẩu mặc định, tắt ẩn danh và tắt tự đăng ký):

| Thành phần | Tệp cấu hình | Cổng & vai trò trong hệ thống |
| --- | --- | --- |
| **OpenTelemetry Collector `0.114.0`** | [otel-collector-config.yaml](../../infra/observability/otel-collector-config.yaml) | Nội bộ `:4317` (gRPC), `:4318` (HTTP), `:8889` (Prom Exporter) — tiếp nhận trace/log/metric từ `@atelier/observability` và đẩy sang Tempo/Loki/Prometheus. |
| **Prometheus `v2.55.1`** | [prometheus.yml](../../infra/observability/prometheus.yml) | Nội bộ `:9090` (lưu giữ 15 ngày / 2 GB) — scrape chu kỳ `15s` toàn bộ **11 dịch vụ backend** (`bff :4000`, 8 microservice `:4001`–`:4008`, `ai-tryon-api :4009`, `mcp-copilot :4010`), `atelier-rabbitmq:15692` và `otel-collector:8889`. |
| **Grafana Tempo `2.6.1`** | [tempo.yaml](../../infra/observability/tempo.yaml) | Nội bộ `:3200` / `:4317` — lưu trữ distributed traces theo W3C `traceparent` xuyên từ Storefront/Admin → BFF → Microservices → AI. |
| **Grafana Loki `3.2.1`** | [loki-config.yaml](../../infra/observability/loki-config.yaml) | Nội bộ `:3100` — lưu log JSON có cấu trúc từ Pino (`@atelier/observability`) đã ẩn toàn bộ PII/token/mật khẩu. |
| **Grafana `11.3.0`** | [datasources.yml](../../infra/observability/grafana/provisioning/datasources/datasources.yml) · [dashboards.yml](../../infra/observability/grafana/provisioning/dashboards/dashboards.yml) | Xuất cổng host `:3005` (`TZ=Asia/Ho_Chi_Minh`), tự động nạp 3 nguồn dữ liệu (Prometheus, Tempo, Loki) kèm liên kết trace-to-logs và **4 Dashboard chuẩn hóa (32 biểu đồ)**. |

### Chi tiết 4 Dashboard Grafana tự động nạp (`infra/observability/grafana/dashboards/`)

| STT | Tệp Dashboard | UID & Tiêu đề | Số Panel | Chỉ số vận hành trọng tâm |
| --- | --- | --- | :---: | --- |
| **1** | [01-bff-http-slo.json](../../infra/observability/grafana/dashboards/01-bff-http-slo.json) | `atelier-01-bff-http-slo` — *01 — TryVibe BFF & Microservices HTTP SLO* | **8** | Lưu lượng RPS, độ trễ `p50/p95/p99`, tỷ lệ lỗi `4xx/5xx`, ngân sách SLO theo từng tuyến BFF & 11 dịch vụ backend. |
| **2** | [02-inventory-commerce-oversell.json](../../infra/observability/grafana/dashboards/02-inventory-commerce-oversell.json) | `atelier-02-inventory-commerce-oversell` — *02 — TryVibe Inventory Anti-Oversell & Commerce* | **8** | Giữ tồn kho Flash Sale (Redis Lua + PG `FOR UPDATE`), cảnh báo oversell (`= 0`), tỷ lệ thanh toán thành công/trùng IPN và xử lý đơn/RMA. |
| **3** | [03-local-ai-ollama-vton.json](../../infra/observability/grafana/dashboards/03-local-ai-ollama-vton.json) | `atelier-03-local-ai-ollama-vton` — *03 — TryVibe Local AI (Ollama LLM & Self-Hosted VTON)* | **8** | Độ trễ Ollama `qwen3.5:4b` & CatVTON cục bộ, tỷ lệ trúng **Redis SHA-256 Cache**, độ sâu hàng đợi GPU, tiến độ tự xóa ảnh 15 phút & xác nhận chi phí Cloud = `0₫`. |
| **4** | [04-outbox-rabbitmq-dlq.json](../../infra/observability/grafana/dashboards/04-outbox-rabbitmq-dlq.json) | `atelier-04-outbox-rabbitmq-dlq` — *04 — TryVibe Outbox Relay, RabbitMQ & DLQ* | **8** | Tốc độ phát/nhận thông điệp RabbitMQ, độ trễ Outbox Relay, số tin nhắn tồn trong hàng đợi **DLQ** (`notify-review` Email/Zalo ZNS) và tỷ lệ retry. |

---

## 5. Danh Mục Sản Phẩm Bàn Giao Đợt F2 & Bộ Lệnh Kiểm Chứng

| Nhóm tệp bàn giao Đợt F2 | Số tệp | Vai trò trong nghiệm thu Mã F |
| --- | :---: | --- |
| [scripts/verify-phase5.mjs](../../scripts/verify-phase5.mjs) | 1 | Bộ kiểm chứng 9 kịch bản chấp nhận Phase 5 đã chuẩn hóa **2 cổng v9.0** (`:3000`, `:3001`, xác nhận `/api/v1/partner/* = 404`): Checkout Saga, 5× Webhook Idempotency + HMAC `401`, Late-Payment Guard, 2 chế độ RMA + ảnh đóng gói + hoàn tiền phân bổ, B2B PO → Admin Confirm → Partial/Defect GRN, Admin MCP Copilot Human-in-the-Loop, RBAC + Prompt Injection, AI Lookbook và Build/Typecheck/AI Eval 100%. |
| [scripts/verify-stage9b-e2e.mjs](../../scripts/verify-stage9b-e2e.mjs) & [e2e/stage9b-full-platform.mjs](../../e2e/stage9b-full-platform.mjs) | 2 | Bộ kiểm thử E2E Playwright Chromium thật phủ **13 hành trình** trên 2 cổng v9.0 (`6` Storefront + `7` Admin Portal + cổng bảo vệ `V9-2P` `/api/v1/partner/overview = 404`), hỗ trợ `--syntax-check`, `--dry-run` (offline) và `--live` (kèm chụp màn hình tại `<repo>/.project-data/tmp/stage9b-qa/`). |
| `infra/observability/` (Compose, OTel, Prometheus, Tempo, Loki, Provisioning & **4 Dashboard Grafana**) | 11 | Trọn bộ hạ tầng giám sát tập trung sẵn sàng production, chỉ lộ Grafana `:3005`, không mật khẩu cứng, tự động nạp 3 datasource và 4 dashboard (32 panels). |
| [docs/ma-f/02_TICH_HOP_THANH_TOAN_THONG_BAO_VA_GIAM_SAT.md](02_TICH_HOP_THANH_TOAN_THONG_BAO_VA_GIAM_SAT.md) | 1 | Tài liệu đặc tả kỹ thuật Đợt F2 (tệp hiện tại). |

### Bộ lệnh kiểm chứng nhanh
```powershell
# 1. Kiểm chứng cú pháp, dry-run E2E 2 cổng v9.0 & ESLint offline
node --check scripts/verify-phase5.mjs
node --check scripts/verify-stage9b-e2e.mjs
node --check e2e/stage9b-full-platform.mjs
node scripts/verify-stage9b-e2e.mjs --dry-run
pnpm exec eslint scripts/verify-phase5.mjs scripts/verify-stage9b-e2e.mjs e2e/stage9b-full-platform.mjs

# 2. Kiểm chứng an toàn Git & 4 cổng hồi quy offline
node scripts/check-git-safety.mjs
node scripts/verify-ui-atelier.mjs
pnpm verify:db
pnpm verify:arch
pnpm verify:ma-d

# 3. (Tùy chọn khi chạy production/Docker) Khởi động stack Observability + 4 Dashboard Grafana (:3005)
docker compose --env-file .env.prod -f infra/docker-compose.prod.yml -f infra/observability/docker-compose.observability.yml --profile observability up -d
```
