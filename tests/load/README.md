# TryVibe v9.0 — Kiểm Thử Tải Flash Sale Chống Quá Tồn (`k6`)

Bộ kiểm thử tải cao ([flash-sale.k6.js](flash-sale.k6.js)) xác minh cơ chế chống bán quá tồn (**0% oversell**) của TryVibe dưới đột biến **500–1.000 Virtual Users (VUs)** đồng thời tranh mua **10 suất Flash Sale** trên hạ tầng Docker **PostgreSQL 16 + Redis 7**:

- **Tầng 1 (Redis 7 Lua Gate):** Chặn đột biến tồn kho nguyên tử trước khi chạm CSDL.
- **Tầng 2 (PostgreSQL 16 `SELECT ... FOR UPDATE` + `CHECK >= 0`):** Khóa bi quan mức hàng trên `inventory_db` đảm bảo không bao giờ phát sinh tồn âm.
- **Tầng 3 (Giới hạn kết nối & cô lập pool trong `@atelier/db-client`):** Bảo vệ `pg.Pool` và ngăn bão kết nối làm sập PostgreSQL khi có sự cố đột biến.

---

## 1. Tiêu chuẩn nghiệm thu (DoD — Mã F)

| Chỉ số k6 (`metrics`) | Ngưỡng bắt buộc (`thresholds`) | Ý nghĩa |
| :--- | :--- | :--- |
| `atelier_flash_orders_created` | `count <= FLASH_STOCK` (mặc định `<= 10`) | **0% oversell** — tối đa đúng số lượng suất tồn |
| `atelier_flash_server_5xx_rate` | `rate < 0.001` (`< 0,1%`) | Không sập/lỗi 5xx hoặc nghẽn kết nối dưới tải cao |
| `atelier_flash_checkout_latency_ms` | `p(95) < 500` | Độ trễ 95th percentile đặt hàng dưới `500 ms` |
| `atelier_flash_stock_rejected_409` | Counter theo dõi | Số yêu cầu bị chặn sạch bằng HTTP `409` / `400` hết hàng |

---

## 2. Cài đặt `k6`

- **Windows (PowerShell):**
  ```powershell
  winget install GrafanaLabs.k6 --source winget
  # hoặc qua Chocolatey:
  choco install k6
  ```
- **macOS (Homebrew):**
  ```bash
  brew install k6
  ```
- **Không cài trực tiếp (chạy bằng Docker):**
  ```powershell
  docker run --rm -i --network host -v "${PWD}:/work" -w /work grafana/k6 run ...
  ```

---

## 3. Khởi động cụm Docker PostgreSQL 16 + Redis 7

Luôn chạy bài kiểm thử tải trên cụm Docker thật (không dùng Local PGlite WASM):

```powershell
# Khởi chạy cụm Docker (PostgreSQL 16, Redis 7, RabbitMQ, Meilisearch, MinIO, Mailpit, Nginx) + 13 tiến trình dịch vụ
.\run.ps1 --docker

# Kiểm tra trạng thái toàn bộ container & cổng đều HEALTHY / 200 OK
.\run.ps1 --status
```

---

## 4. Biến môi trường cấu hình (`-e KEY=VALUE`)

| Biến | Mặc định | Mô tả |
| :--- | :--- | :--- |
| `BFF_URL` | `http://127.0.0.1:4000` | URL gốc của BFF Gateway |
| `VUS` | `500` (`5` khi dry-run) | Số người dùng ảo đồng thời (`500`–`1000`) |
| `FLASH_STOCK` | `10` | Tổng số suất Flash Sale mở bán cho `SKU_ID` |
| `SKU_ID` | *(bắt buộc khi chạy thật)* | UUID của SKU cần tranh mua |
| `WAREHOUSE_CODE` | `HCM_01` | Mã kho ưu tiên (`HCM_01`, `HCM_SHOWROOM`, `HN_ATELIER`, ...) |
| `AUTH_TOKEN` | *(1 JWT)* | Access token của tài khoản khách hàng (`Role.CUSTOMER`) |
| `AUTH_TOKENS` | *(danh sách JWT phân tách dấu `,`)* | Khuyến nghị dùng nhiều JWT khách hàng khác nhau để chia đều theo `(__VU - 1) % N` |
| `PAYMENT_METHOD` | `COD` | Hỗ trợ `COD` hoặc `SEPAY_QR` (tự ánh xạ sang `VIETQR` chuẩn `CheckoutSubmitDtoSchema`) |
| `SHIPPING_METHOD` | `GHN` | Phương thức vận chuyển (`GHN`, `GHTK`, `AHAMOVE_2H`, `VIETTEL_POST`, `PICKUP`) |
| `DRY_RUN_PREFLIGHT` | `false` | Bật `true` để chỉ kiểm tra kết nối `/health` và cấu hình k6 (không tạo đơn thật) |
| `SUMMARY_JSON_PATH` | *(trống)* | Đường dẫn xuất báo cáo JSON (ví dụ `.project-data/tmp/flash-sale-summary.json`) |

---

## 5. Lệnh chạy kiểm thử

### Bước 1 — Preflight kiểm tra kết nối BFF (không tạo đơn)

```powershell
k6 run -e BFF_URL=http://127.0.0.1:4000 -e DRY_RUN_PREFLIGHT=true tests/load/flash-sale.k6.js
```

### Bước 2 — Chạy kịch bản tiêu chuẩn 500 VU tranh mua 10 suất (COD)

```powershell
k6 run `
  -e BFF_URL=http://127.0.0.1:4000 `
  -e VUS=500 `
  -e FLASH_STOCK=10 `
  -e SKU_ID="<SKU_UUID>" `
  -e WAREHOUSE_CODE=HCM_01 `
  -e PAYMENT_METHOD=COD `
  -e AUTH_TOKEN="<CUSTOMER_JWT>" `
  -e SUMMARY_JSON_PATH=.project-data/tmp/flash-sale-500vu.json `
  tests/load/flash-sale.k6.js
```

### Bước 3 — Chạy kiểm thử áp lực cao 1.000 VU với SePay QR & nhiều JWT

```powershell
k6 run `
  -e BFF_URL=http://127.0.0.1:4000 `
  -e VUS=1000 `
  -e FLASH_STOCK=10 `
  -e SKU_ID="<SKU_UUID>" `
  -e WAREHOUSE_CODE=HCM_01 `
  -e PAYMENT_METHOD=SEPAY_QR `
  -e AUTH_TOKENS="<JWT_1>,<JWT_2>,<JWT_3>,<JWT_4>,<JWT_5>" `
  -e SUMMARY_JSON_PATH=.project-data/tmp/flash-sale-1000vu.json `
  tests/load/flash-sale.k6.js
```

---

## 6. Đối chiếu bất biến CSDL sau khi chạy tải

Sau khi `k6` kết thúc với `OVERALL VERDICT: PASS`, xác minh trực tiếp trên container PostgreSQL 16 rằng không tồn tại bản ghi tồn âm:

```powershell
docker exec atelier-postgres psql -U svc_inventory -d inventory_db -c `
  "SELECT sku_id, available_qty, reserved_qty, committed_qty FROM inventory_balances WHERE sku_id = '<SKU_UUID>' OR available_qty < 0;"
```

Kết quả đạt chuẩn khi:
- `available_qty >= 0` (0 dòng tồn âm toàn bảng)
- `reserved_qty + committed_qty` tăng đúng bằng `atelier_flash_orders_created` (`<= FLASH_STOCK`)
- `atelier_flash_server_5xx_rate < 0.001` và `atelier_flash_checkout_latency_ms` có `p(95) < 500ms`.
