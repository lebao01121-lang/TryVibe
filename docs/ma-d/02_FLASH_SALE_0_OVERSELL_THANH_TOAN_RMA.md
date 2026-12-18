# ĐẶC TẢ KỸ THUẬT GIỮ TỒN KHO FLASH SALE 0% OVERSELL, THANH TOÁN ĐA CỔNG SANDBOX, ĐƠN HÀNG OMS/POS & ĐỔI TRẢ RMA
## TryVibe · Fashion Atelier v9.0 (Mã D — Phần 2 · Đợt D3)

| Hạng mục | Thông tin chi tiết |
| :--- | :--- |
| **Dự án** | TryVibe · Fashion Atelier v9.0 (`@atelier/*` Monorepo · Đồ án Nhóm 3 — Lớp 23DTHB2 · MAN104) |
| **Gói công việc** | **Mã D — Phần 2 (Đợt D3): Giữ Tồn Kho Flash Sale 0% Oversell, Thanh Toán Đa Cổng Sandbox, Đơn Hàng OMS/POS & Đổi Trả RMA** |
| **Phụ trách chính** | **TV2 — Lê Bảo** (`2380600137`) |
| **Phối hợp thực hiện** | **TV1 — Quan Ngọc Như** (`2380601592`) & **TV3 — Huỳnh Anh Tuấn** (`2380602439`) |
| **Khung thời gian thực hiện** | **N13 – N16** *(4 ngày trọng tâm trong khung Mã D `N11–N16`; giải quyết trực tiếp 2 điểm nghẽn mục **B7.3** & **B8.1** trong BT04)* |
| **Ngân sách phân bổ Mã D** | **11,20 triệu đồng** *(theo [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc); Phí Cloud AI API = **`0,00 triệu đồng`**)* |
| **Phạm vi Đợt D3** | **3 dịch vụ lõi** (`order-rma :4006` · `order_db` 14 bảng + 1 MV, `payment-promo :4007` · `payment_db` 27 bảng + 4 triggers, `notify-review :4008` · `notify_db` 12 bảng — **126 tệp** khôi phục sạch, giữ nguyên 100% 3 `schema.sql` Mã C) phối hợp với `inventory :4004` (Đợt D2) & [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs) |
| **Tài liệu liên kết** | [Mã D — Phần 1 (Đợt D1)](./01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md) · [Tổng kết Mã C](../ma-c/README.md) · [Kiến trúc 10 CSDL Cô lập](../ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md) |

---

## Mục lục

1. [Tổng quan & Giải quyết Điểm Nghẽn BT04 (B7.3 & B8.1)](#1-tổng-quan--giải-quyết-điểm-nghẽn-bt04-b73--b81)
2. [Kiến Trúc Giữ Tồn Kho Flash Sale 0% Oversell & 0% Deadlock (`inventory :4004` + `payment-promo :4007`)](#2-kiến-trúc-giữ-tồn-kho-flash-sale-0-oversell--0-deadlock-inventory-4004--payment-promo-4007)
3. [Thanh Toán Đa Cổng Việt Nam, Xác Thực Webhook Sandbox & Hóa Đơn Điện Tử Bất Biến (`payment-promo :4007`)](#3-thanh-toán-đa-cổng-việt-nam-xác-thực-webhook-sandbox--hóa-đơn-điện-tử-bất-biến-payment-promo-4007)
4. [Đơn Hàng OMS/POS, Vận Chuyển 4 Hãng, Đổi Trả RMA & Thông Báo Đa Kênh (`order-rma :4006` + `notify-review :4008`)](#4-đơn-hàng-omspos-vận-chuyển-4-hãng-đổi-trả-rma--thông-báo-đa-kênh-order-rma-4006--notify-review-4008)
5. [Kiểm Chứng & Sản Phẩm Bàn Giao Đợt D3](#5-kiểm-chứng--sản-phẩm-bàn-giao-đợt-d3)

---

## 1. Tổng quan & Giải quyết Điểm Nghẽn BT04 (B7.3 & B8.1)

### 1.1. Bối cảnh Kế thừa Mã C & 2 Điểm Nghẽn Tiến Độ trong BT04

Trong hồ sơ quản trị chi phí và tiến độ [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) (đối chiếu nhánh `1.3 Phát triển và tích hợp` của [WBS_nhóm_3.csv](../BT/BT_Buoi1/WBS_nhóm_3.csv)), giai đoạn **N13–N16** của **Mã D** ghi nhận **2 điểm nghẽn kỹ thuật rủi ro cao tại mục B7.3** đòi hỏi biện pháp xử lý dứt điểm tại **mục B8.1** để giữ vững đường găng tiến độ mà không làm vượt ngân sách `11,20 triệu đồng` và giữ phí Cloud AI ở mức `0,00 triệu đồng`.

Đợt D3 tiếp nối trực tiếp nền tảng Đợt D1 ([01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md](./01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md)) và Đợt D2 (`inventory :4004`, `cart-outfit :4005`), hoàn thiện toàn bộ chuỗi nghiệp vụ hậu giỏ hàng trên 3 dịch vụ NestJS DDD độc lập (`order-rma :4006`, `payment-promo :4007`, `notify-review :4008`), giữ nguyên 100% lược đồ 3 cơ sở dữ liệu cô lập đã chốt ở [Mã C](../ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md) (`order_db`: 14 bảng + 1 MV, `payment_db`: 27 bảng + 4 triggers bất biến, `notify_db`: 12 bảng) và bổ sung đầy đủ vào [vitest.workspace.ts](../../vitest.workspace.ts) (14/14 workspace TypeScript).

### 1.2. Ma Trận Đối Chiếu Điểm Nghẽn BT04 (B7.3 / B8.1) & Giải Pháp Đã Triển Khai

| Điểm nghẽn BT04 (Mục B7.3) | Biện pháp xử lý (Mục B8.1) & Kiến trúc triển khai Đợt D2–D3 | Tệp nguồn thực thi & Bằng chứng kiểm chứng |
| :--- | :--- | :--- |
| **Điểm nghẽn 1:** Xung đột giao dịch khóa giữ tồn kho đồng thời trong khung giờ **Flash Sale** (nguy cơ bán âm kho *oversell* và khóa chết *deadlock* `40P01` khi nhiều giỏ hàng cùng đặt chéo SKU). | **Phòng thủ 4 bước ở Đợt D2 (`inventory :4004`) + Khóa suất cứng Flash Sale ở Đợt D3 (`payment-promo :4007`):** (1) Gộp trùng & sắp xếp tăng dần `skuId` (`compareUuidAsc` + `ORDER BY warehouse_id ASC FOR UPDATE`) loại bỏ 100% chu trình khóa AB/BA; (2) Lớp 1 **Redis Lua nguyên tử** (`-- ATELIER_LUA_RESERVE`); (3) Lớp 2 **PostgreSQL ACID** (`SELECT ... FOR UPDATE` + `available_qty >= qty`); (4) Tự động rollback Redis (`atomicRelease` + `resyncRedisCountersFromDb`) khi PG lỗi; kết hợp giới hạn cứng `flash_sold <= flash_quota` & `per_user_limit`. | [inventory.service.ts](../../services/inventory/src/services/inventory.service.ts), [redis.service.ts](../../services/inventory/src/infra/redis.service.ts), [campaigns-flash-sale.service.ts](../../services/payment-promo/src/marketing/campaigns-flash-sale.service.ts), [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs) (`100` req / `15` tồn → đúng `15` HTTP `201`, `85` HTTP `409`, `0%` oversell, `0` deadlock). |
| **Điểm nghẽn 2:** Lỗi **giao chạm (handshake) webhook sandbox VietQR / VNPay** (khác chuẩn chữ ký giữa cổng, callback gửi lặp gây tính tiền 2 lần, thanh toán trễ sau khi hết hạn giữ tồn 15 phút, lệ thuộc môi trường sandbox ngoài). | **Chuẩn hóa 5 kênh thanh toán chế độ kép `SANDBOX_LOCAL`/`LIVE` tại `payment-promo :4007`:** Tách adapter thực tế (`SePay/VietQR`, `VNPay`, `MoMo`, `PayOS`, `COD`), xác thực hằng thời gian `timingSafeEqual` (HMAC-SHA256 / VNPay v2.1.0 HMAC-SHA512 / SePay `Apikey`), chống trùng nguyên tử `PK (provider, provider_event_id)` trên `processed_webhooks`, xử lý thanh toán trễ `LATE_PAYMENT_NEEDS_REFUND` và cung cấp 2 tuyến giả lập sandbox cục bộ (`dev-simulate-webhook`, `sepay/simulate`). | [payments.controller.ts](../../services/payment-promo/src/payments/payments.controller.ts), [payments.service.ts](../../services/payment-promo/src/payments/payments.service.ts), [sepay.adapter.ts](../../services/payment-promo/src/payments/adapters/sepay.adapter.ts), [vnpay.adapter.ts](../../services/payment-promo/src/payments/adapters/vnpay.adapter.ts), [payment-helpers.ts](../../services/payment-promo/src/payments/payment-helpers.ts) (`0` double-charge, `401 PAYMENT_SIGNATURE_INVALID` khi chữ ký sai). |

---

## 2. Kiến Trúc Giữ Tồn Kho Flash Sale 0% Oversell & 0% Deadlock (`inventory :4004` + `payment-promo :4007`)

### 2.1. Bốn Bước Phòng Thủ Giữ Tồn Kho Nguyên Tử (`inventory :4004`)

Tuyến giữ chỗ `POST /v1/inventory/reservations` ([inventory.controller.ts](../../services/inventory/src/controllers/inventory.controller.ts) → `InventoryService.reserveStock()` trong [inventory.service.ts](../../services/inventory/src/services/inventory.service.ts)) áp dụng kiến trúc phòng thủ theo chiều sâu 4 bước kết hợp giữa Redis 7 và PostgreSQL 16:

1. **Bước 1 — Kiểm tra Idempotency & Sắp xếp tăng dần `skuId` (0% Deadlock):**
   - Kiểm tra nhanh `idempotency_key` trên bảng `stock_reservations` trước khi chạm Redis và kiểm tra lại bên trong giao dịch PostgreSQL (xử lý gọn cả xung đột `23505` nếu 2 yêu cầu giống hệt nhau đua song song).
   - Chuẩn hóa UUID hợp lệ, gộp các dòng trùng `skuId` (`mergedMap`) và sắp xếp tất định tăng dần theo từ điển bằng `compareUuidAsc(a, b)`. Trong PostgreSQL, từng SKU tiếp tục khóa dòng kho theo thứ tự cố định `ORDER BY warehouse_id ASC FOR UPDATE`, đảm bảo mọi giao dịch luôn lấy khóa theo cùng một trật tự toàn cục và loại trừ tuyệt đối lỗi deadlock `40P01`.
2. **Bước 2 — Lớp 1: Cổng Chặn Tải Redis Lua Nguyên Tử (`InventoryRedisService`):**
   - Thực thi kịch bản nguyên tử mang dấu nhận diện `-- ATELIER_LUA_RESERVE` trong [redis.service.ts](../../services/inventory/src/infra/redis.service.ts) trên bộ khóa `inv:avail:<skuId>` (tương thích 100% giữa Redis 7 Docker và Local Dev Harness).
   - Kịch bản duyệt kiểm tra toàn bộ danh sách `KEYS` trước: nếu thiếu khóa trả `['MISS', key]` để dịch vụ nạp nóng bằng `warmSkuCountersIfAbsent()` (`SET ... NX`) rồi gọi lại 1 lần; nếu bất kỳ SKU nào không đủ số lượng trả `['INSUFFICIENT', ...]` kèm danh sách `insufficientSkus` và từ chối ngay **`HTTP 409 INSUFFICIENT_STOCK`** mà không chạm PostgreSQL; chỉ khi 100% SKU đạt điều kiện mới thực hiện vòng `DECRBY` đồng loạt và trả `['OK']`. Khi Redis ngoại tuyến (`UNAVAILABLE`), luồng tự hạ cấp an toàn sang Lớp 2 PostgreSQL ACID.
3. **Bước 3 — Lớp 2: Giao Dịch PostgreSQL ACID (`SELECT ... FOR UPDATE` + Điều Kiện Bảo Vệ Tồn):**
   - Trong một giao dịch ACID duy nhất trên `inventory_db`, dịch vụ khóa các dòng `stock_levels` của kho đang hoạt động (`is_active = TRUE`), ưu tiên phân bổ tại `preferredWarehouseCode` → kho có tồn cao nhất → `priority ASC` (ưu tiên xuất trọn 1 kho, chỉ tách đa kho khi 1 kho không đủ).
   - Thực thi cập nhật bảo vệ kép: `UPDATE stock_levels SET available_qty = available_qty - $1, reserved_qty = reserved_qty + $1, version = version + 1 WHERE sku_id = $2 AND warehouse_id = $3 AND available_qty >= $1 RETURNING available_qty, reserved_qty, version`.
   - Trong cùng giao dịch, chèn bản ghi `stock_reservations` (`status = 'ACTIVE'`, `expires_at = NOW() + ttlSeconds`, mặc định `900s` = 15 phút), `stock_reservation_items`, ghi sổ cái bất biến `inventory_ledger` (`reason = 'RESERVE'`, kèm giá vốn `wac_after_vnd`) và đẩy sự kiện `inventory.stock.reserved` + `inventory.availability.changed` (khi tồn chạm `safety_threshold`) vào `outbox_events`.
4. **Bước 4 — Tự Động Rollback Redis, Đồng Bộ Ngược DB & Quét Hết Hạn:**
   - Nếu giao dịch PostgreSQL thất bại (`InsufficientStockAbortError` hoặc lỗi hệ thống) trong khi Redis đã trừ (`redisDecremented = true`), nhánh `catch` lập tức gọi `redis.atomicRelease(sortedItems)` (kịch bản Lua `-- ATELIER_LUA_RELEASE` thực hiện `INCRBY` khi khóa tồn tại) và tiếp theo gọi **`resyncRedisCountersFromDb(skuIds)`** đọc tổng `available_qty` chuẩn từ `inventory_db` ghi đè lại Redis để loại bỏ mọi sai lệch bộ đếm. Nếu giao dịch phát hiện `isReplay = true` sau khi Redis đã trừ, dịch vụ cũng gọi `atomicRelease()` trả lại ngay bộ đếm.
   - Tiến trình nền `runExpireSweep()` (và tuyến `POST /v1/inventory/internal/run-expire`) định kỳ giải phóng các phiếu `ACTIVE` quá `expires_at`, hoàn lại `available_qty` và gọi `atomicRelease` + `resyncRedisCountersFromDb`. Các tuyến `POST /v1/inventory/reservations/:referenceId/commit` và `/release` hoàn tất vòng đời giữ tồn khi thanh toán thành công hoặc hủy đơn.

### 2.2. Kiểm Soát Suất Cứng Flash Sale, Margin Guard, Kill-Switch & Gia Hạn (`payment-promo :4007`)

Song song với khóa tồn kho vật lý tại `:4004`, mô-đun Flash Sale tại [campaigns-flash-sale.controller.ts](../../services/payment-promo/src/marketing/campaigns-flash-sale.controller.ts) và [campaigns-flash-sale.service.ts](../../services/payment-promo/src/marketing/campaigns-flash-sale.service.ts) bảo vệ suất giá ưu đãi trên `payment_db`:

- **Chặn suất 2 lớp (`POST /v1/flash-sales/reserve` & `/release`):**
  - *Lớp 1 Redis Lua ([payment-redis.service.ts](../../services/payment-promo/src/cache/payment-redis.service.ts)):* `FLASH_SALE_RESERVE_LUA` kiểm tra và tăng nguyên tử đồng thời 2 khóa `flashsale:<id>:sku:<skuId>:sold` và `flashsale:<id>:sku:<skuId>:user:<userId>` (trả `QUOTA_EXHAUSTED` hoặc `USER_LIMIT_EXCEEDED`); `FLASH_SALE_RELEASE_LUA` hoàn suất giữ nguyên TTL (`KEEPTTL`) khi đơn hủy hoặc PG rollback.
  - *Lớp 2 PostgreSQL `payment_db` ([schema.sql](../../services/payment-promo/src/db/schema.sql)):* Khóa `flash_sale_items` theo thứ tự tăng dần `id ASC FOR UPDATE` (chống deadlock AB/BA khi `reserveFlashSale` và `releaseFlashSale` chạy song song), kiểm tra cửa sổ thời gian (`FLASH_SALE_ENDED` / `FLASH_SALE_NOT_STARTED`), kiểm tra trần mua mỗi khách `per_user_limit` (`FLASH_SALE_USER_LIMIT`), và tăng suất bằng điều kiện nguyên tử `UPDATE flash_sale_items SET flash_sold = flash_sold + $2 WHERE id = $1::uuid AND flash_sold + $2 <= flash_quota` kết hợp ràng buộc cứng ở tầng lược đồ `CHECK (flash_sold >= 0 AND flash_sold <= flash_quota)`. Khi hết suất (`FLASH_SALE_EXHAUSTED`), hệ thống tự trả `regularPriceVnd` để khách vẫn có thể mua theo giá bán thường mà không vỡ luồng checkout.
- **Bảo vệ biên lợi nhuận (`margin-guard.util.ts`):** Trước khi tạo/sửa Flash Sale, [margin-guard.util.ts](../../services/payment-promo/src/marketing/margin-guard.util.ts) đối chiếu giá vốn SKU nội bộ và chặn cứng bằng `MARGIN_GUARD_BLOCKED` nếu giá Flash Sale làm biên lợi nhuận rơi dưới `min_margin_guard_pct`.
- **Nút dừng khẩn cấp 1 chạm & Gia hạn lan truyền ([marketing-internal.controller.ts](../../services/payment-promo/src/marketing/marketing-internal.controller.ts)):**
  - `POST /internal/marketing/campaigns/:id/kill-switch` (`killSwitchCampaign`): Trong 1 giao dịch kết thúc ngay chiến dịch (`ENDED`), hết hạn mọi `hero_stage_slots` loại `CAMPAIGN_TAKEOVER`, kết thúc toàn bộ `flash_sale_events`, tạm dừng `promotions` (`PAUSED`), tắt `promo_banners`, xóa sạch bộ đếm Redis (`clearFlashSaleCounters`, `clearPromotionCaches`) và gọi callback hết hạn bài Editorial sang `catalog-lookbook`.
  - `POST /internal/marketing/campaigns/:id/extend` (`extendCampaign`): Gia hạn `ends_at` theo `newEndsAt`, `extendHours` hoặc `extendDays` và lan truyền đồng bộ (`cascade`) tới Hero Slots, Flash Sales, Promotions và Promo Banners kèm cờ tái kích hoạt (`reactivate`).

### 2.3. Kịch Bản Kiểm Tải Stress Test 100 Yêu Cầu Đồng Thời (`scripts/stress-flash-sale.mjs`)

Kịch bản [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs) (`pnpm test:flash-sale`, hỗ trợ chạy độc lập hoặc gắn vào cụm dịch vụ đang bật) kiểm chứng tự động chuẩn **0% Oversell & 0% Deadlock**:
- Đặt tồn kho SKU mục tiêu chính xác `availableQty = 15, reservedQty = 0` (`--stock=15`, `--concurrency=100`) qua `POST /v1/inventory/internal/test-set-stock` (xác thực `x-internal-secret`).
- Bắn đồng loạt **100** yêu cầu `POST /v1/inventory/reservations` qua `Promise.all` (mỗi yêu cầu có `idempotencyKey` riêng, `qty = 1`, `ttlSeconds = 900`).
- **7 điều kiện khẳng định cứng (`assert.equal`):** `succeeded201 === 15`, `conflicts409 === 85`, `serverErrors5xx === 0`, `deadlocks === 0` (quét không có `deadlock|40P01`), `oversellCount === 0` (`0%`), tồn cuối `finalAvailableQty === 0` và `finalReservedQty === 15`; đồng thời xuất bảng độ trễ `min / p50 / p95 / p99 / max (ms)` và tự động giải phóng các phiếu test, khôi phục tồn kho ban đầu.

### 2.4. Sơ Đồ Tuần Tự Luồng Giữ Tồn Kho 2 Lớp & Rollback Khi Xung Đột

```mermaid
sequenceDiagram
    autonumber
    participant Client as Storefront / Order-RMA (:4006)
    participant INV as InventoryService (:4004)
    participant REDIS as Redis 7 Lua Gate
    participant PG as PostgreSQL (inventory_db)
    participant FS as Payment-Promo Flash Sale (:4007)

    Client->>INV: POST /v1/inventory/reservations (idempotencyKey, items, ttl=900s)
    Note over INV: Buoc 1: Kiem tra idempotency_key, gop trung va sap xep tang dan skuId (0% Deadlock)
    INV->>REDIS: EVAL -- ATELIER_LUA_RESERVE (KEYS=inv:avail:skuId, ARGV=qty)

    alt Redis MISS (chua nap bo dem)
        REDIS-->>INV: {status: MISS}
        INV->>PG: fetchDbAvailableTotals(skuIds)
        INV->>REDIS: SET NX inv:avail:skuId va goi lai -- ATELIER_LUA_RESERVE
    end

    alt Redis bao khong du ton (INSUFFICIENT)
        REDIS-->>INV: {status: INSUFFICIENT, insufficientSkus}
        INV-->>Client: HTTP 409 INSUFFICIENT_STOCK (chan tai tuc thi)
    else Redis cho phep (OK - da DECRBY nguyen tu)
        REDIS-->>INV: {status: OK}
        INV->>PG: BEGIN TX + SELECT stock_levels ORDER BY warehouse_id ASC FOR UPDATE
        alt Du ton kho thuc te (available_qty >= qty)
            INV->>PG: UPDATE stock_levels (available_qty - qty, reserved_qty + qty, version + 1)
            INV->>PG: INSERT stock_reservations, inventory_ledger (RESERVE), outbox_events + COMMIT
            INV-->>Client: HTTP 201 ACTIVE (reservationId, expiresAt)
            Client->>FS: POST /v1/flash-sales/reserve (FLASH_SALE_RESERVE_LUA + flash_sold <= flash_quota)
            FS-->>Client: HTTP 200 (flashPriceVnd, remainingQuota)
        else PG thieu ton / xung dot giao dich (InsufficientStockAbortError)
            PG-->>INV: ROLLBACK TX
            INV->>REDIS: atomicRelease (-- ATELIER_LUA_RELEASE INCRBY)
            INV->>PG: fetchDbAvailableTotals(skuIds)
            INV->>REDIS: resyncRedisCountersFromDb -> SET inv:avail:skuId
            INV-->>Client: HTTP 409 INSUFFICIENT_STOCK (0% Oversell, 0% lech dem)
        end
    end
```

---

## 3. Thanh Toán Đa Cổng Việt Nam, Xác Thực Webhook Sandbox & Hóa Đơn Điện Tử Bất Biến (`payment-promo :4007`)

### 3.1. Kiến Trúc 5 Kênh Thanh Toán Thực Tế, Cơ Chế Ký & Biểu Phí MDR

Dịch vụ `@atelier/payment-promo` (`:4007`, `payment_db` — 27 bảng, 4 triggers) hiện thực hóa 5 kênh thanh toán trực tuyến/thu hộ (cùng 2 kênh tại quầy POS `CASH` & `POS_CARD`) hoạt động chế độ kép **`SANDBOX_LOCAL` / `LIVE`** tại [payments.controller.ts](../../services/payment-promo/src/payments/payments.controller.ts) và [payments.service.ts](../../services/payment-promo/src/payments/payments.service.ts):

| Kênh thanh toán & Adapter | Tuyến Webhook / IPN / Quản trị thực tế | Chuẩn sinh giao dịch & Xác thực chữ ký (`timingSafeEqual`) | Phí MDR (`computeGatewayFeeVnd`) |
| :--- | :--- | :--- | :---: |
| **`VIETQR` / SePay** ([sepay.adapter.ts](../../services/payment-promo/src/payments/adapters/sepay.adapter.ts), [payment-helpers.ts](../../services/payment-promo/src/payments/payment-helpers.ts)) | `POST /v1/payments/sepay/webhook`, `GET /v1/payments/sepay/status/:orderCode`, `POST /v1/payments/sepay/sync`, `GET /v1/payments/sepay/config`, `POST /v1/payments/sepay/simulate` | QR chuẩn **`ISO_IEC_18004_EMVCO_NAPAS247`** + kiểm chuẩn CRC16-CCITT (`0xFFFF`) + ảnh động `qr.sepay.vn/img`, nội dung `TRYVIBE <COMPACT_ORDER_CODE>`; xác thực **`Authorization: Apikey <key>`** (`verifySePayApiKey` hằng thời gian); tự động trích xuất mã đơn từ `code`/`content`/`description`. | **`0₫`** |
| **`PayOS`** (VietQR dự phòng · [payos.adapter.ts](../../services/payment-promo/src/payments/adapters/payos.adapter.ts)) | `POST /v1/payments/payos/webhook`, alias `POST /v1/payments/webhooks/payos` | Ký yêu cầu tạo link v2 và xác thực webhook bằng **HMAC-SHA256** sau khi tuần tự hóa object `data` theo thứ tự chữ cái (`verifyPayOsWebhookSignature`). | **`0₫`** |
| **`VNPay`** ([vnpay.adapter.ts](../../services/payment-promo/src/payments/adapters/vnpay.adapter.ts)) | `GET/POST /v1/payments/vnpay/ipn` (trả `RspCode`/`Message`), `GET /v1/payments/return`, alias `/v1/payments/webhooks/vnpay` | Chuẩn VNPay **v2.1.0**: `vnp_Amount = amountVnd * 100`, mốc giờ UTC+7 (`yyyyMMddHHmmss`), sắp xếp khóa `vnp_*` (`%20` → `+`) ký **HMAC-SHA512** (`verifyVnpaySignature`); hoàn tiền API `command=refund` (`02` toàn phần / `03` một phần). | **`1,1% + 1.650₫`** |
| **`MoMo`** ([momo.adapter.ts](../../services/payment-promo/src/payments/adapters/momo.adapter.ts)) | `POST /v1/payments/momo/ipn`, alias `POST /v1/payments/webhooks/momo` | Chuẩn MoMo **v2** (`requestType = captureWallet`); xác thực IPN/Return bằng **HMAC-SHA256** theo chuỗi khóa chữ cái `buildMomoIpnRawSignature` (`verifyMomoIpnSignature`). | **`1,5%`** |
| **`COD`** *(+ POS `CASH` / `POS_CARD`)* | Khởi tạo qua `POST /v1/payments/intents` (`x-internal-secret`), quyết toán qua sự kiện `order.cod_collected` | Không thu tiền trước; ghi nhận giao dịch chờ đối soát bảng kê hãng vận chuyển, tự động sinh biên lai `COD_COLLECTED` khi hoàn tất thu hộ. | `COD`: **`1,0%`** · `CASH`: `0₫` · `POS_CARD`: `1,2%` |

### 3.2. Xác Thực Webhook Sandbox, Chống Trùng Lặp (`processed_webhooks`) & Hoàn Tiền RMA

- **Tuyến Webhook chuẩn hóa & Giả lập Sandbox cục bộ:** Tuyến `POST /v1/webhooks/payments/:provider` và `POST /v1/payments/webhooks/:provider` tự định tuyến định dạng gốc từng cổng hoặc xác thực **HMAC-SHA256** trên `rawBody` qua header `x-webhook-signature` / `x-hub-signature-256` (`verifyHmacSha256Signature` dùng `crypto.timingSafeEqual`). Mọi webhook sai/thiếu chữ ký đều bị ghi nhật ký kiểm toán vào `processed_webhooks` (`signature_valid = FALSE`, `status = 'SIGNATURE_INVALID'`) và trả cứng **`HTTP 401 PAYMENT_SIGNATURE_INVALID`**. Tuyến **`POST /v1/payments/dev-simulate-webhook`** (hỗ trợ `simulateLate: true`) và **`POST /v1/payments/sepay/simulate`** giúp kiểm thử đầu–cuối 100% ngoại tuyến không bị nghẽn bởi sandbox bên thứ ba.
- **Chống trùng lặp nguyên tử & Khóa dòng giao dịch (`settleVerifiedProviderCallback`):** Trong 1 giao dịch ACID trên `payment_db`:
  1. Thực thi `INSERT INTO processed_webhooks (...) VALUES (...) ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING provider_event_id`. Nếu trả về 0 dòng, hệ thống trả ngay `HTTP 200` với `deduplicated: true` — **0% tính tiền trùng**.
  2. Khóa dòng thu tiền `SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE`, chỉ cho phép cập nhật khi `status = 'PENDING'` (`WHERE id = $1 AND status = 'PENDING'`) để tránh callback trễ/đua nhau ghi đè trạng thái đã chốt (`SUCCEEDED`/`LATE_SUCCEEDED`/`REFUNDED`), đồng thời tính `gateway_fee_vnd` và `net_settled_vnd`.
  3. Gọi `POST /internal/events/payment-succeeded` sang `order-rma` và phát sự kiện Outbox. Nếu đơn đã quá hạn giữ tồn 15 phút hoặc đã hủy (`orderStatus = 'LATE_PAYMENT_NEEDS_REFUND'`), giao dịch được ghi nhận **`LATE_SUCCEEDED`** kèm khuyến nghị `AUTO_REFUND_REVIEW` để hoàn tiền an toàn cho khách.
- **Hoàn tiền RMA & Hủy đơn đã thanh toán (`POST /v1/payments/refunds`):** Hỗ trợ hoàn tiền toàn phần/một phần qua lệnh nội bộ hoặc tiêu thụ sự kiện idempotent (`rma.refund_approved`, `order.cancelled_paid`, `order.item_cancelled_paid`), tạo bản ghi `tx_type = 'REFUND'` bảo vệ bằng `idempotency_key`, đối chiếu số dư hoàn tối đa `netRefundableVnd`, gọi adapter hoàn tiền tương ứng và tự động kích hoạt phát hành **Phiếu xác nhận hoàn tiền** (`REFUND_VOUCHER`) + **Hóa đơn điều chỉnh giảm** (`ADJUSTMENT_DECREASE`). Các tuyến quản trị `GET /v1/payments/transactions`, `/webhooks`, `/ops/metrics` và `/reports/pnl-waterfall` phục vụ tab [PaymentLedgerTab.tsx](../../apps/admin-portal/src/components/tabs/PaymentLedgerTab.tsx) với phân trang đầy đủ.

### 3.3. Cấp Số Liên Tục Không Đứt Quãng & 4 Trigger Bất Biến `TAX_DOCUMENT_IMMUTABLE`

- **Biên lai điện tử chống giả mạo ([receipts.controller.ts](../../services/payment-promo/src/receipts/receipts.controller.ts), [receipts.service.ts](../../services/payment-promo/src/receipts/receipts.service.ts)):**
  - Cấp số liên tục theo năm bằng khóa dòng `SELECT current_seq FROM receipt_sequences WHERE year = $1::int FOR UPDATE` → `UPDATE receipt_sequences SET current_seq = current_seq + 1` sinh mã **`BL-YYYY-NNNNNN`** cho 3 loại biên lai (`PAYMENT`, `COD_COLLECTED`, `REFUND_VOUCHER`).
  - Ký chuỗi chuẩn `TRYVIBE_RECEIPT_V1|id|receiptNumber|orderId|orderCode|receiptType|amountVnd|paymentMethod|paidAtIso` bằng **HMAC-SHA256** tạo `public_verify_token` (`<receiptId>.<hmac>`), cho phép khách tra cứu công khai qua `GET /v1/receipts/verify/:token` và tải PDF có mã QR (`/verify/:token/pdf`) với toàn bộ PII đã che ẩn (`maskPersonName`, `maskPhone`, `maskEmail`, `maskAddress`).
- **Hóa đơn điện tử chuẩn NĐ 123/2020/NĐ-CP & TT 78/2021/TT-BTC ([einvoice.controller.ts](../../services/payment-promo/src/einvoice/einvoice.controller.ts), [einvoice.service.ts](../../services/payment-promo/src/einvoice/einvoice.service.ts)):**
  - **Cơ chế 2 pha bảo toàn dải số (`executeAtomicNumberedIssue`):** Toàn bộ kiểm tra MST Việt Nam (`validateVietnamTaxCode`), tính thuế GTGT **0₫ sai số** ([vat-calculator.util.ts](../../services/payment-promo/src/einvoice/vat-calculator.util.ts) — thuế suất `0/5/8/10%`, phân bổ chiết khấu combo/voucher/loyalty) và kiểm tra sẵn sàng nhà cung cấp được chạy **trước** khi vào Pha 1. Pha 1 chỉ mở giao dịch cực ngắn khóa `SELECT * FROM einvoice_series WHERE id = $1::uuid AND is_active = TRUE FOR UPDATE` cấp dải **8 chữ số liên tục** (`00000001..99999999`, dải mặc định `1C26TTR`, **0 trùng lặp, 0 nhảy cóc** kể cả dưới 50+ yêu cầu đồng thời).
  - **4 Adapter qua `EInvoiceProviderRegistry`:** [sandbox-local.adapter.ts](../../services/payment-promo/src/einvoice/adapters/sandbox-local.adapter.ts) (`SANDBOX_LOCAL` — tạo XML chuẩn TT78 qua [tt78-xml.builder.ts](../../services/payment-promo/src/einvoice/tt78-xml.builder.ts), kiểm định bằng `validateTT78Xml`, sinh mã CQT 34 ký tự `M1-26-...`, băm `xml_sha256` và PDF GTGT có QR) cùng 3 adapter sản xuất tại [tvan-production.adapters.ts](../../services/payment-promo/src/einvoice/adapters/tvan-production.adapters.ts) (`MISA_MEINVOICE`, `VNPT_INVOICE`, `VIETTEL_SINVOICE`).
  - Hỗ trợ trọn vòng đời chứng từ: xuất nguyên bản (`POST /v1/einvoices/issue-for-order`), điều chỉnh giảm tự động khi hoàn RMA (`POST /v1/einvoices/internal/rma-refund` & `:id/adjust`), thay thế (`:id/replace`), hủy kèm tham chiếu mẫu **`04/SS-HDDT`** (`:id/cancel`), tải PDF/XML và xuất gói kê khai thuế (`GET /v1/einvoices/export?format=xml|json`).
- **4 Trigger Bất Biến PostgreSQL (`TAX_DOCUMENT_IMMUTABLE`, `ERRCODE = '55000'`)** trong [services/payment-promo/src/db/schema.sql](../../services/payment-promo/src/db/schema.sql) *(kết hợp chặn cứng `PATCH`/`PUT`/`DELETE` trên Controller)*:
  1. **`trg_payment_receipts_immutable`** (`BEFORE UPDATE OR DELETE ON payment_receipts` → `fn_block_immutable_tax_table_mutation`): cấm tuyệt đối sửa/xóa biên lai đã phát hành.
  2. **`trg_einvoices_immutable`** (`BEFORE UPDATE OR DELETE ON einvoices` → `fn_guard_einvoices_immutable`): cấm tuyệt đối `DELETE`; khóa bất biến toàn bộ trường số hóa đơn, ký hiệu, người mua, tiền hàng/VAT, mã CQT và `xml_sha256` ngay khi hóa đơn ở trạng thái `CQT_SIGNED`/`SENT_TO_BUYER`/`ADJUSTED`/`REPLACED`/`CANCELLED`; chỉ cho phép chuyển trạng thái hợp lệ kèm `adjustment_reason` và bắt buộc `form_04ss_ref` khi chuyển `CANCELLED`.
  3. **`trg_einvoice_items_immutable`** (`BEFORE UPDATE OR DELETE ON einvoice_items` → `fn_block_immutable_tax_table_mutation`): cấm sửa/xóa dòng hàng hóa đơn.
  4. **`trg_einvoice_audit_logs_immutable`** (`BEFORE UPDATE OR DELETE ON einvoice_audit_logs` → `fn_block_immutable_tax_table_mutation`): nhật ký kiểm toán hóa đơn chỉ ghi thêm (append-only).

### 3.4. Sơ Đồ Tuần Tự Thanh Toán Đa Cổng, Xác Thực Chữ Ký & Idempotency Webhook Sandbox

```mermaid
sequenceDiagram
    autonumber
    participant SF as Storefront / BFF (:3000/:4000)
    participant ORD as order-rma (:4006)
    participant PAY as payment-promo (:4007)
    participant GW as Cong TT / Sandbox (SePay/VNPay/MoMo/PayOS)
    participant PDB as PostgreSQL (payment_db)

    SF->>ORD: POST /v1/orders (idempotency-key, paymentMethod)
    ORD->>PAY: POST /v1/payments/intents (x-internal-secret)
    PAY->>PDB: INSERT payment_transactions (status=PENDING)
    PAY-->>SF: VietQR EMVCo / Payment URL (mode SANDBOX_LOCAL hoac LIVE)

    GW->>PAY: Webhook / IPN (hoac POST /v1/payments/dev-simulate-webhook)
    Note over PAY: Xac thuc timingSafeEqual (HMAC-SHA256 / VNPay SHA512 / SePay Apikey)

    alt Chu ky khong hop le
        PAY->>PDB: INSERT processed_webhooks (signature_valid=FALSE, SIGNATURE_INVALID)
        PAY-->>GW: HTTP 401 PAYMENT_SIGNATURE_INVALID
    else Chu ky hop le
        PAY->>PDB: BEGIN TX + INSERT processed_webhooks ON CONFLICT DO NOTHING
        alt Webhook bi gui trung (0 dong RETURNING)
            PAY-->>GW: HTTP 200 (deduplicated=true, 0 double-charge)
        else Su kien thanh toan moi
            PAY->>PDB: SELECT payment_transactions FOR UPDATE -> UPDATE SUCCEEDED WHERE PENDING + COMMIT
            PAY->>ORD: POST /internal/events/payment-succeeded
            alt Don hang con han giu ton 15 phut
                ORD-->>PAY: orderStatus=CONFIRMED (commit giu ton kho)
                PAY->>PDB: Cap so BL-YYYY-NNNNNN (FOR UPDATE) + HDDT 8 so (1C26TTR) bat bien
                PAY-->>SF: Socket.io order:paid + Email/ZNS Bien lai va HDDT
            else Don da het han giu ton hoac da huy
                ORD-->>PAY: orderStatus=LATE_PAYMENT_NEEDS_REFUND
                PAY->>PDB: Danh dau LATE_SUCCEEDED + Kich hoat quy trinh hoan tien tu dong
            end
        end
    end
```

---

## 4. Đơn Hàng OMS/POS, Vận Chuyển 4 Hãng, Đổi Trả RMA & Thông Báo Đa Kênh (`order-rma :4006` + `notify-review :4008`)

### 4.1. Đơn Hàng OMS/POS, Tách Kiện 1:N & Quản Trị Vòng Đời (`order-rma :4006`)

Dịch vụ `@atelier/order-rma` (`:4006`, `order_db` — 14 bảng + 1 Materialized View `mv_bi_daily_pnl_summary`, [schema.sql](../../services/order-rma/src/db/schema.sql)) điều phối toàn bộ vòng đời đơn hàng qua 4 Controller ([orders.controller.ts](../../services/order-rma/src/controllers/orders.controller.ts), [rma.controller.ts](../../services/order-rma/src/controllers/rma.controller.ts), [shipping.controller.ts](../../services/order-rma/src/controllers/shipping.controller.ts), [internal.controller.ts](../../services/order-rma/src/controllers/internal.controller.ts)) và lõi xử lý [order-rma.service.ts](../../services/order-rma/src/services/order-rma.service.ts):

- **Khởi tạo đơn OMS/POS không tin giá client:** `POST /v1/orders` (Storefront) và `POST /v1/orders/admin/create` (nhân viên tại quầy/telesale) hỗ trợ đủ **6 kênh `OrderChannel`** (`STOREFRONT`, `SHOWROOM_POS`, `TELESALE`, `ZALO_OA`, `KOL_SEEDING`, `DRAFT`), buộc chống lặp theo **`idempotency_key UNIQUE`**, tra giá bán thẩm quyền từ `catalog-lookbook`, thiết lập **`reservation_expires_at`** (`15` phút), phân bổ giảm giá từng dòng tính ra **`net_refundable_unit_vnd`** trên `order_items` (đảm bảo hoàn tiền RMA không bao giờ sai lệch chiết khấu), và lưu dữ liệu phân bổ UTM/Affiliate/Loyalty/VAT. Tác vụ `POST /internal/orders/run-expire` tự hủy các đơn `AWAITING_PAYMENT` quá hạn giữ chỗ và hoàn kho.
- **Chỉnh sửa có kiểm toán, hủy từng dòng & tách kiện đa kho `1:N`:**
  - Mọi chỉnh sửa đơn quản trị (`PATCH /v1/orders/admin/:code`) đều lưu ảnh chụp trước/sau tăng phiên bản `edit_version` vào bảng **`order_edit_history`**. Hỗ trợ hủy từng dòng (`POST /v1/orders/admin/:code/items/:itemId/cancel`) kèm tính hoàn tiền tương ứng.
  - Bảng `shipments` (đã gỡ ràng buộc 1:1 cũ để hỗ trợ quan hệ **1:N** qua bảng nối `shipment_items`) cho phép tách kiện tự động theo kho xuất (`POST /v1/orders/admin/:code/split-shipments`), xuất phiếu nhặt hàng theo kho (`GET /v1/orders/admin/:code/picking-list`) và tra cứu công khai ẩn PII (`GET /v1/orders/public/lookup` qua [pii-mask.helper.ts](../../services/order-rma/src/services/pii-mask.helper.ts)). Tầng báo cáo P&L 4 tầng (`bi_daily_pnl_facts` + `mv_bi_daily_pnl_summary`) phục vụ đối soát quy mô `> 10.000` đơn không cắt bớt dữ liệu.

### 4.2. Tích Hợp 4 Hãng Vận Chuyển Việt Nam, AWB PDF/QR & Đối Soát COD

| Hạng mục Logistics | Thành phần mã nguồn thực tế (`services/order-rma/src/`) | Cơ chế thực thi & Chỉ tiêu vận hành |
| :--- | :--- | :--- |
| **4 Hãng vận chuyển + Nhận Showroom** | [shipping-provider.registry.ts](../../services/order-rma/src/shipping/shipping-provider.registry.ts) điều phối [ghn.adapter.ts](../../services/order-rma/src/shipping/ghn.adapter.ts), [ghtk.adapter.ts](../../services/order-rma/src/shipping/ghtk.adapter.ts), [viettelpost.adapter.ts](../../services/order-rma/src/shipping/viettelpost.adapter.ts), [ahamove.adapter.ts](../../services/order-rma/src/shipping/ahamove.adapter.ts) (`2H` nội thành) + `PICKUP` | Chế độ kép `SANDBOX_LOCAL` / `LIVE`, báo giá đồng thời đa hãng (`POST /v1/shipping/quote`), tạo/hủy vận đơn (`POST /v1/orders/admin/shipments/:id/cancel`), webhook cập nhật trạng thái (`POST /v1/shipping/webhooks/:provider`) xác thực chữ ký `verifyCarrierWebhookSignature` và chống lặp qua bảng **`processed_shipping_webhooks`**. |
| **In vận đơn AWB PDF/QR chuẩn ISO** | [awb-pdf.helper.ts](../../services/order-rma/src/shipping/awb-pdf.helper.ts), [iso-qr.helper.ts](../../services/order-rma/src/shipping/iso-qr.helper.ts) (`GET /v1/orders/admin/shipments/:id/label-pdf` & `/qr-svg`) | Sinh tệp **`%PDF-1.4` khổ A6 (`105×148mm`)** chứa mã vạch 1D Code-39, **mã QR vector ISO/IEC 18004 (ECC Level M, 4-module quiet zone)**, thông tin kho xuất, người nhận, tiền thu hộ COD và bảng kê SKU nhặt hàng. |
| **Đối soát COD hàng loạt** | [cod-settlement.helper.ts](../../services/order-rma/src/services/cod-settlement.helper.ts), bảng `cod_settlement_batches` & `cod_settlement_lines` (`POST /v1/orders/admin/cod-settlements/import`) | Nhập bảng kê CSV/JSON từ hãng vận chuyển, tự động đối khớp mã vận đơn vào 4 trạng thái (`MATCHED`, `AMOUNT_MISMATCH`, `NOT_FOUND`, `ALREADY_SETTLED`), tính chênh lệch COD và cước phí, phát sự kiện `order.cod_collected` để `payment-promo` cấp biên lai `COD_COLLECTED`. |

### 4.3. Quy Trình Đổi Trả RMA Đa Dòng, QC 3 Tiêu Chí & Sơ Đồ Trạng Thái

Mô-đun RMA ([rma.controller.ts](../../services/order-rma/src/controllers/rma.controller.ts), bảng `rma_requests` & `rma_items`) hỗ trợ **3 loại yêu cầu** (`SIZE_EXCHANGE`, `COLOR_EXCHANGE`, `RETURN_REFUND`), **2 chế độ đổi hàng** (`INSTANT_2WAY` giao đổi 2 chiều tức thì vs `STANDARD_QC` nhận hàng về kho kiểm định trước) và **5 mã lý do** (`SAI_KICH_CO_CHAT`, `SAI_KICH_CO_RONG`, `SAI_MAU_MO_TA`, `LOI_SAN_XUAT`, `KHAC`). Ghi chú khách hàng bị cắt cứng tối đa `300` ký tự (`truncateRmaCustomerNote`) nhằm chống Prompt Injection khi phân tích bằng AI Copilot; mỗi dòng `rma_items` đính kèm tối đa 6 ảnh chứng cứ.

Tại bước kiểm định kho `POST /v1/admin/rma/:rmaId/qc-complete`, hệ thống khóa hàng đợi bằng `FOR UPDATE` và đánh giá bắt buộc **3 tiêu chí QC** (`tagsIntact`: còn nguyên tem mác, `unwashed`: chưa giặt/sửa, `noStainsOrOdor`: không vết bẩn/mùi lạ). Khi đạt `QC_PASSED`, dịch vụ điều phối 3 tác vụ khép kín: (1) gọi `POST /v1/inventory/rma-restock` hoàn nhập hàng tái bán hoặc hạch toán hàng lỗi (`restock_cogs_reversal_vnd` / `rma_shrinkage_loss_vnd`), (2) nhánh hoàn tiền chuyển `REFUND_PROCESSING` và phát `rma.refund_approved` để `payment-promo` hoàn tiền theo đúng `net_refundable_unit_vnd` + xuất HĐĐT điều chỉnh giảm + clawback điểm Loyalty/hoa hồng KOL, hoặc (3) nhánh đổi hàng chuyển `EXCHANGE_SHIPPED` và tạo đơn thay thế (`POST /v1/admin/rma/:rmaId/create-replacement-order` gắn `parent_order_id` & `source_rma_id`).

```mermaid
stateDiagram-v2
    [*] --> RMA_REQUESTED: Khach tao RMA da dong (POST /v1/orders/code/rma)
    RMA_REQUESTED --> RMA_REJECTED: Admin tu choi (/reject + gui Email/ZNS ly do)
    RMA_REQUESTED --> INSTANT_2WAY_DISPATCHED: Duyet doi 2 chieu tuc thi (INSTANT_2WAY)
    RMA_REQUESTED --> EXCHANGE_RESERVED: Duyet doi hang giu ton kho (STANDARD_QC)
    RMA_REQUESTED --> RETURN_IN_TRANSIT: Duyet tra hang hoan tien (RETURN_REFUND)

    INSTANT_2WAY_DISPATCHED --> QC_INSPECTING: Nhan hang hoan tai kho
    EXCHANGE_RESERVED --> QC_INSPECTING: Nhan hang hoan tai kho
    RETURN_IN_TRANSIT --> QC_INSPECTING: Nhan hang hoan tai kho

    QC_INSPECTING --> QC_FAILED: Khong dat QC 3 tieu chi (phat rma.qc_failed)
    QC_INSPECTING --> QC_PASSED: Dat QC (tagsIntact + unwashed + noStainsOrOdor)

    QC_PASSED --> REFUND_PROCESSING: Hoan kho + Phat rma.refund_approved (net_refundable_unit_vnd)
    QC_PASSED --> EXCHANGE_SHIPPED: Hoan kho + Tao don thay the / giao SKU doi

    REFUND_PROCESSING --> RMA_COMPLETED: Hoan tien + HDDT dieu chinh giam + Clawback Loyalty/KOL
    EXCHANGE_SHIPPED --> RMA_COMPLETED: Giao thanh cong kien hang doi

    RMA_REJECTED --> [*]
    QC_FAILED --> [*]
    RMA_COMPLETED --> [*]
```

### 4.4. Thông Báo Đa Kênh Email/Zalo ZNS, DLQ & Phân Tích Cảm Xúc Review AI 0₫ (`notify-review :4008`)

Dịch vụ `@atelier/notify-review` (`:4008`, `notify_db` — 12 bảng, [schema.sql](../../services/notify-review/src/db/schema.sql)) kết hợp 3 năng lực cốt lõi phục vụ giao dịch, hậu mãi và tương tác khách hàng:

- **Thông báo giao dịch đa kênh chống lặp (`Email` SMTP/Mailpit + `Zalo ZNS`):** [internal-notify.controller.ts](../../services/notify-review/src/notifications/internal-notify.controller.ts) và [notification.service.ts](../../services/notify-review/src/notifications/notification.service.ts) tiếp nhận 13 sự kiện nội bộ (`order-confirmed`, `order-packed`, `po-submitted`, `rma-rejected`, `zns`, `receipt-issued`, `einvoice-issued`, `einvoice-adjusted`, `stock-replenished`, `price-dropped`, `flash-sale-activated`, `order-delivered`, `tryon-demand-signal`). Mọi lệnh gửi được bảo vệ chống lặp tuyệt đối ở tầng PostgreSQL bằng `CONSTRAINT uq_notify_event_channel UNIQUE (event_id, channel)` trên `notification_logs`.
- **Zalo ZNS Retry & Hàng đợi Lỗi Bền Vững DLQ ([zalo-zns.client.ts](../../services/notify-review/src/notifications/zalo-zns.client.ts), [notify-dlq.service.ts](../../services/notify-review/src/notifications/notify-dlq.service.ts)):** Chuẩn hóa SĐT Việt Nam `84xxxxxxxxx`, lưu cache Zalo OA Token trên Redis (`zalo:oa:access_token` TTL `82.800s`), tự động thử lại tối đa **3 lần** với backoff `[400ms, 1200ms, 2400ms]` và hỗ trợ chế độ `LOCAL_SANDBOX_DRYRUN`. Mọi bản tin ZNS thất bại sau 3 lần thử được đóng gói đẩy vào RabbitMQ DLX **`atelier.notify.dlx`** → hàng đợi **`atelier.notify.dlq`** (kèm fallback RabbitMQ Management HTTP API) để Admin kiểm tra và phát lại về `atelier.notify`. Song song, [marketing.controller.ts](../../services/notify-review/src/marketing/marketing.controller.ts) và [remarketing-automation.service.ts](../../services/notify-review/src/marketing/remarketing-automation.service.ts) vận hành **6 luồng Remarketing tự động** (`ABANDONED_CART`, `TRYON_SCARCITY_2H` Zero-PII qua `tryon_demand_events`, `BACK_IN_STOCK`, `WISHLIST_PRICE_DROP`, `POST_DELIVERY_REVIEW`, `VIP_WINBACK`) tuân thủ giờ yên tĩnh `22:00–08:00` và giới hạn `max_mkt_per_week`.
- **Đánh giá sản phẩm & Phân tích cảm xúc tiếng Việt 0₫ ([reviews.controller.ts](../../services/notify-review/src/reviews/reviews.controller.ts), [sentiment.service.ts](../../services/notify-review/src/reviews/sentiment.service.ts)):**
  - Xác minh mua hàng đã giao qua `GET /internal/orders/delivered-check`, lưu `product_reviews` kèm `fit_feedback` (`RUNS_SMALL`/`TRUE_TO_SIZE`/`RUNS_LARGE`) để đồng bộ `fit_stats` về `catalog-lookbook` hiệu chỉnh Cố vấn Size cộng đồng và cộng `+50` điểm Loyalty.
  - Phân tích cảm xúc tiếng Việt chạy 100% cục bộ bằng **`@atelier/ai-harness`** (`OllamaModelClient` gọi `qwen2.5:3b`, **`costUsd = 0`**): che ẩn PII bằng `maskPii()` trước khi suy luận, bảo vệ bằng `CircuitBreaker` (ngưỡng `3` lỗi liên tiếp / cooldown `30s`), ghi telemetry Layer 8 qua `AiTelemetryRecorder` và tự động hạ cấp sang bộ từ điển thời trang tiếng Việt tất định (`vietnamese_lexicon_fallback`, điểm chuẩn hóa `[-1, 1]` → `POSITIVE`/`NEUTRAL`/`NEGATIVE`) khi Ollama ngoại tuyến.

### 4.5. Ánh Xạ Tuyến Storefront (`:3000`) & Tab Admin Portal (`:3001`) Đợt D3

| Cổng ứng dụng | Tuyến / Tab thực tế | Tệp nguồn / Thành phần chính | Dịch vụ hạ lưu Đợt D3 (qua BFF `:4000`) |
| :--- | :--- | :--- | :--- |
| **Storefront `:3000`** | `/thanh-toan`, `/khuyen-mai` | [thanh-toan/page.tsx](../../apps/storefront/src/app/thanh-toan/page.tsx) · [khuyen-mai/page.tsx](../../apps/storefront/src/app/khuyen-mai/page.tsx) | `order-rma :4006` + `inventory :4004` + `payment-promo :4007` (VietQR/VNPay/MoMo/COD, Flash Sale) |
| **Storefront `:3000`** | `/don-hang/[code]`, `/tra-cuu-don-hang`, `/bien-lai/[token]`, `/tai-khoan` | [`don-hang/[code]/page.tsx`](../../apps/storefront/src/app/don-hang/%5Bcode%5D/page.tsx) · [tra-cuu-don-hang/page.tsx](../../apps/storefront/src/app/tra-cuu-don-hang/page.tsx) · [`bien-lai/[token]/page.tsx`](../../apps/storefront/src/app/bien-lai/%5Btoken%5D/page.tsx) · [tai-khoan/page.tsx](../../apps/storefront/src/app/tai-khoan/page.tsx) | `order-rma :4006` (tra cứu ẩn PII, RMA) · `payment-promo :4007` (xác thực biên lai QR, tải HĐĐT PDF/XML) · `notify-review :4008` |
| **Admin Portal `:3001`** | `/admin/orders`, `/admin/inventory` | [OrdersRmaTab.tsx](../../apps/admin-portal/src/components/tabs/OrdersRmaTab.tsx) · [InventoryLedgerTab.tsx](../../apps/admin-portal/src/components/tabs/InventoryLedgerTab.tsx) | `order-rma :4006` (OMS/POS, tách kiện 1:N, AWB PDF/QR, RMA QC 3 tiêu chí) · `inventory :4004` (sổ cái & hoàn kho RMA) |
| **Admin Portal `:3001`** | `/admin/payments`, `/admin/reports` | [PaymentLedgerTab.tsx](../../apps/admin-portal/src/components/tabs/PaymentLedgerTab.tsx) · [ReportsReconciliationTab.tsx](../../apps/admin-portal/src/components/tabs/ReportsReconciliationTab.tsx) | `payment-promo :4007` (sổ giao dịch, webhook logs, biên lai, HĐĐT TT78) · `order-rma :4006` (đối soát COD, P&L 4 tầng) |
| **Admin Portal `:3001`** | `/admin/campaigns`, `/admin/marketing` | [CampaignsFlashSaleTab.tsx](../../apps/admin-portal/src/components/tabs/CampaignsFlashSaleTab.tsx) · [MarketingAutomationTab.tsx](../../apps/admin-portal/src/components/tabs/MarketingAutomationTab.tsx) | `payment-promo :4007` (Flash Sale, Kill-Switch, Extend, Margin Guard) · `notify-review :4008` (6 luồng Remarketing, DLQ, kiểm duyệt Review) |

---

## 5. Kiểm Chứng & Sản Phẩm Bàn Giao Đợt D3

### 5.1. Bảng Kiểm Kê Sản Phẩm Bàn Giao & Bộ Kiểm Thử Thực Tế Đợt D3

Toàn bộ mã nguồn 3 dịch vụ Đợt D3 được khôi phục nguyên trạng (**126 tệp**, giữ nguyên 100% 3 tệp `src/db/schema.sql` đã khóa chuẩn ở Mã C, `0` SDK Cloud AI trả phí `@decartai`/`@fal-ai`, `0` tham chiếu `partner-portal :3002`, đã làm sạch `'https://partner.localhost'` thừa trong `services/payment-promo/src/config/env.ts`) và tích hợp đầy đủ vào [vitest.workspace.ts](../../vitest.workspace.ts) (phủ trọn **14/14 workspace TypeScript** toàn Monorepo với **71/71 tệp · 392/392 tests PASS**):

| Dịch vụ / Hạng mục bàn giao | Quy mô khôi phục & CSDL | Các tệp kiểm thử thực tế (`*.spec.ts`) | Kết quả Vitest (PGlite thật) | Trọng tâm kiểm chứng nghiệp vụ |
| :--- | :--- | :--- | :---: | :--- |
| **`@atelier/payment-promo`** (`:4007`) | **59 tệp** khôi phục (`schema.sql` Mã C: `payment_db` 27 bảng, 4 triggers) | `payment-helpers.spec.ts` (`14`) · `security-and-tx-regression.spec.ts` (`6`) · `stage8-flash-sale-promo-affiliate.spec.ts` (`5`) · `stage5-payment-promo.spec.ts` (`4`) · `stage7-receipts-einvoice.spec.ts` (`4`) · `stage8-mkt8-marketing-platform.spec.ts` (`4`) · `hero-brand-line.spec.ts` (`4`) · `stage6-payment-promo.spec.ts` (`3`) · `stage9b-payment-bi-rollup.spec.ts` (`1`) | **9/9 tệp · 45/45 PASS** | VietQR EMVCo CRC16, HMAC-SHA256 / VNPay SHA512 / SePay `Apikey`, chống trùng `processed_webhooks`, hoàn tiền RMA, Flash Sale `flash_sold <= flash_quota` + Kill-Switch + Extend + Margin Guard, cấp số liên tục `BL-YYYY-NNNNNN` & HĐĐT 8 số `1C26TTR`, **4 trigger `TAX_DOCUMENT_IMMUTABLE`**, KOL & BI rollup |
| **`@atelier/order-rma`** (`:4006`) | **39 tệp** khôi phục (`schema.sql` Mã C: `order_db` 14 bảng, 1 MV) | `shipping.spec.ts` (`8`) · `stage5-order-rma.spec.ts` (`5`) · `stage8-order-attribution-loyalty.spec.ts` (`5`) · `order-rma.spec.ts` (`4`) · `stage6-oms.spec.ts` (`4`) · `stage7-order-vat.spec.ts` (`4`) · `stage9b-bi-pnl-10k-scale.spec.ts` (`2`) | **7/7 tệp · 32/32 PASS** | Đặt đơn `idempotency_key` & giữ tồn 15 phút, thanh toán trễ `LATE_PAYMENT_NEEDS_REFUND`, sửa đơn `order_edit_history`, tách kiện `1:N`, 4 hãng vận chuyển + AWB PDF/QR + đối soát COD, RMA đa dòng + QC 3 tiêu chí + đơn thay thế, VAT & P&L quy mô `10.000` đơn |
| **`@atelier/notify-review`** (`:4008`) | **28 tệp** khôi phục (`schema.sql` Mã C: `notify_db` 12 bảng) | `stage8-remarketing-automation.spec.ts` (`7`) · `stage5-notify-idempotency.spec.ts` (`2`) · `stage7-notify-tax.spec.ts` (`1`) | **3/3 tệp · 10/10 PASS** | Chống gửi trùng `UNIQUE (event_id, channel)`, Zalo ZNS retry & DLQ `atelier.notify.dlq`, email biên lai/HĐĐT TT78, 6 luồng Remarketing + quiet hours `22:00–08:00` + Zero-PII Try-On, cảm xúc tiếng Việt `@atelier/ai-harness` 0₫ |
| **Stress Test, Cấu hình & Toàn Monorepo** | [stress-flash-sale.mjs](../../scripts/stress-flash-sale.mjs), [vitest.workspace.ts](../../vitest.workspace.ts) (`+services/notify-review` → `14/14` WS), `pnpm-lock.yaml`, `docs/ma-d/02_FLASH_SALE_0_OVERSELL_THANH_TOAN_RMA.md` | Bao phủ toàn cụm qua `pnpm exec vitest run` (14 workspaces) & [check-git-safety.mjs](../../scripts/check-git-safety.mjs) | **19/19 D3 (87 PASS)** · **71/71 WS (392 PASS)** | 100 req Flash Sale (`0%` oversell, `0` deadlock); 100% bảng Admin/Storefront dùng `usePagination` + `PaginationBar` + `overflow-x-auto w-full`; 0 rò rỉ khóa bí mật |

### 5.2. Bộ Lệnh Kiểm Chứng Tự Động Đợt D3 (Windows PowerShell 5.1)

Toàn bộ bộ lệnh xác minh chạy 100% cục bộ (`0₫` Cloud AI) trên Windows PowerShell 5.1 dùng dấu phân tách `;`:

```powershell
# 1. Build 6 gói dùng chung nội bộ trước khi kiểm tra downstream (6/6 PASS)
pnpm --filter "@atelier/contracts" --filter "@atelier/db-client" --filter "@atelier/observability" --filter "@atelier/ai-harness" --filter "@atelier/ui-tokens" --filter "@atelier/motion-kit" build

# 2. Kiểm tra kiểu tĩnh TypeScript trên cả 3 dịch vụ Đợt D3 (3/3 PASS, 0 lỗi)
pnpm --filter @atelier/order-rma typecheck; pnpm --filter @atelier/payment-promo typecheck; pnpm --filter @atelier/notify-review typecheck

# 3. Kiểm tra chuẩn mã ESLint cho 3 dịch vụ Đợt D3 và cấu hình Vitest 14 workspaces (4/4 PASS, 0 lỗi)
pnpm --filter @atelier/order-rma lint; pnpm --filter @atelier/payment-promo lint; pnpm --filter @atelier/notify-review lint; pnpm exec eslint vitest.workspace.ts

# 4. Chạy kiểm thử đơn vị từng dịch vụ Đợt D3 (32 + 45 + 10 = 87 tests PASS trên PGlite thật)
pnpm --filter @atelier/order-rma test; pnpm --filter @atelier/payment-promo test; pnpm --filter @atelier/notify-review test

# 5. Chạy toàn bộ bộ kiểm thử Vitest phủ 14/14 workspace TypeScript (71/71 tệp · 392/392 tests PASS)
pnpm exec vitest run

# 6. Chạy kịch bản kiểm tải Flash Sale 100 yêu cầu đồng thời / 15 tồn kho (0% oversell, 0 deadlock)
pnpm test:flash-sale

# 7. Quét an toàn kho Git trước khi đóng gói/push (chặn .env, khóa riêng tư, đường dẫn cứng)
node scripts/check-git-safety.mjs
```

### 5.3. Tổng Hợp Kết Quả Nghiệm Thu Kỹ Thuật Đợt D3 (100% PASS)

| Hạng mục kiểm chứng | Phạm vi thực thi | Kết quả ghi nhận thực tế |
| :--- | :--- | :--- |
| **Khôi phục & Toàn vẹn Mã C** | `services/order-rma` (`39` tệp), `services/payment-promo` (`59` tệp), `services/notify-review` (`28` tệp) | **126 tệp** khôi phục sạch · giữ nguyên **100%** 3 tệp `src/db/schema.sql` Mã C (`0` thay đổi file Mã A/B/C) |
| **Đồng bộ Monorepo & An toàn Mã nguồn** | [vitest.workspace.ts](../../vitest.workspace.ts) (`+services/notify-review` → **14/14** WS), `pnpm-lock.yaml`, `services/payment-promo/src/config/env.ts` | **`0`** `@decartai`, **`0`** `@fal-ai`, **`0`** `partner-portal`/`partner.localhost`/`3002`, **`0`** đường dẫn ổ đĩa cá nhân cứng |
| **Build Shared Packages & Typecheck** | 6 gói `@atelier/*` + `@atelier/order-rma`, `@atelier/payment-promo`, `@atelier/notify-review` | **6/6** packages build PASS · **3/3** Typecheck PASS (`0` lỗi biên dịch) |
| **ESLint Chuẩn Mã Nguồn** | 3 dịch vụ Đợt D3 + [vitest.workspace.ts](../../vitest.workspace.ts) | **4/4 PASS** (`0` lỗi, `0` cảnh báo) |
| **Unit Test Dịch vụ Đợt D3 (PGlite thật)** | `order-rma` (`7/32`), `payment-promo` (`9/45`), `notify-review` (`3/10`) | **19/19 tệp · 87/87 tests PASS** |
| **Unit Test Toàn Bộ 14 Workspace TS** | `pnpm exec vitest run` (`ai-harness` `4/26` · `auth-customer` `3/19` · `bff` `14/92` · `cart-outfit` `1/14` · `catalog-lookbook` `7/32` · `contracts` `9/57` · `db-client` `1/7` · `inventory` `7/29` · `mcp-copilot` `4/18` · `media-pipeline` `1/4` · `notify-review` `3/10` · `observability` `1/7` · `order-rma` `7/32` · `payment-promo` `9/45`) | **71/71 tệp · 392/392 tests PASS** (exit `0`) |

---

*Tài liệu được đối chiếu trực tiếp với mã nguồn thực tế trong worktree Đợt D3 (`services/inventory/src/*`, `scripts/stress-flash-sale.mjs`, `services/payment-promo/src/*`, `services/order-rma/src/*`, `services/notify-review/src/*`, `vitest.workspace.ts`), hồ sơ [Mã C](../ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md), [Mã D — Phần 1](./01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md) và [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT/BT_Buoi4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc).*
