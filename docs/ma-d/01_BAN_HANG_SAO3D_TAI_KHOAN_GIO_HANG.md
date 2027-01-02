# ĐẶC TẢ KỸ THUẬT NỀN TẢNG WEBSITE BÁN HÀNG: SÀO 3D, TÀI KHOẢN, DANH MỤC & MEDIA PIPELINE
## TryVibe · Fashion Atelier v9.0 (Mã D — Phần 1 · Đợt D1)

| Hạng mục | Thông tin chi tiết |
| :--- | :--- |
| **Dự án** | TryVibe · Fashion Atelier v9.0 (`@atelier/*` Monorepo · Đồ án Nhóm 3 — Lớp 23DTHB2 · MAN104) |
| **Gói công việc** | **Mã D — Phần 1 (Đợt D1): Nền tảng Website Bán Hàng (Storefront, Admin Portal, Sào 3D, Tài khoản, Danh mục & Media Pipeline)** |
| **Phụ trách chính** | **TV2 — Lê Bảo** (`2380600137`) |
| **Phối hợp thực hiện** | **TV1 — Quan Ngọc Như** (`2380601592`) & **TV3 — Huỳnh Anh Tuấn** (`2380602439`) |
| **Khung thời gian Mã D** | **N11 – N16** *(6 ngày làm việc; kế thừa trực tiếp Mốc M2 ngày 10 đã chốt 100% Mã A–C)* |
| **Ngân sách phân bổ Mã D** | **11,20 triệu đồng** *(theo [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc); Phí Cloud AI API = **`0,00 triệu đồng`**)* |
| **Kiến trúc thực thi** | **2 Cổng tách biệt v9.0** (`Storefront :3000`, `Admin Portal :3001`) → Zero-Trust BFF (`:4000`, 0 kết nối DB) → **8 NestJS Microservices** (`:4001..:4008`) |
| **Phạm vi Đợt D1** | **3 dịch vụ lõi** (`auth-customer :4001`, `catalog-lookbook :4002`, `media-pipeline :4003` — **91 tệp** khôi phục sạch, giữ nguyên 3 `schema.sql` Mã C) + Sào đồ 3D (`rack-3d`) |

---

## Mục lục

1. [Tổng quan Phạm vi Mã D & Lộ trình Triển khai 4 Đợt (D1 → D4)](#1-tổng-quan-phạm-vi-mã-d--lộ-trình-triển-khai-4-đợt-d1--d4)
2. [Sào Đồ 3D Tương Tác (`apps/storefront/src/features/rack-3d` & `services/media-pipeline :4003`)](#2-sào-đồ-3d-tương-tác-appsstorefrontsrcfeaturesrack-3d--servicesmedia-pipeline-4003)
3. [Hệ Thống Tài Khoản, Xác Thực, Phân Quyền & Loyalty (`services/auth-customer :4001`)](#3-hệ-thống-tài-khoản-xác-thực-phân-quyền--loyalty-servicesauth-customer-4001)
4. [Danh Mục, Biến Thể SKU, Lookbook Hotspots & Tìm Kiếm (`services/catalog-lookbook :4002`)](#4-danh-mục-biến-thể-sku-lookbook-hotspots--tìm-kiếm-servicescatalog-lookbook-4002)
5. [Sơ Đồ Luồng Kết Nối Đợt D1](#5-sơ-đồ-luồng-kết-nối-đợt-d1)
6. [Kiểm Chứng & Sản Phẩm Bàn Giao Đợt D1](#6-kiểm-chứng--sản-phẩm-bàn-giao-đợt-d1)

---

## 1. Tổng quan Phạm vi Mã D & Lộ trình Triển khai 4 Đợt (D1 → D4)

### 1.1. Đối chiếu Mô tả Mã D (BT04 / WBS) với Kiến trúc 2 Cổng + BFF + 8 Microservices

Theo hồ sơ quản lý chi phí [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc) và cây phân rã công việc [WBS_nhóm_3.csv](../BT_Trên_Lớp/BaiTap2/WBS_nhóm_3.csv) (nhánh `1.3 Phát triển và tích hợp`), **Mã D** (`N11–N16`, ngân sách **`11,20 triệu đồng`**, chủ trì **TV2 Lê Bảo**, phối hợp **TV1 Quan Ngọc Như** & **TV3 Huỳnh Anh Tuấn**) hiện thực hóa toàn bộ tầng nghiệp vụ website bán hàng dựa trên 3 trụ cột thiết kế đã nghiệm thu 100% tại [Mã C](../ma-c/README.md):

- **2 Cổng Giao diện tách biệt vật lý v9.0 (Zero Direct DB):**
  - **Storefront (`:3000`, `@atelier/storefront`):** 22 tuyến khách hàng theo ngôn ngữ Quiet Luxury ([01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md](../ma-c/01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md)) gồm Sào đồ 3D, Bộ sưu tập, PDP, Thương hiệu, Tạp chí Lookbook, Tài khoản/Loyalty, Giỏ hàng, Phối đồ 7 lớp, Thanh toán và Phòng Thử đồ AI 15 phút. Cách ly tuyệt đối `0` trường giá vốn `costPriceVnd` và `0` tuyến quản trị.
  - **Admin Portal (`:3001`, `@atelier/admin-portal`):** 5 nhóm điều hành / 22 tab RBAC bảo vệ kép bởi `AdminRoleGuard` + `TwoFactorGate` (đã loại bỏ hoàn toàn cổng phụ `partner-portal :3002`, hợp nhất Thu mua B2B vào Admin và chặn cứng đăng nhập vai trò `SUPPLIER`).
- **Zero-Trust BFF Gateway (`:4000`, `@atelier/bff`):** 31 lớp Controller NestJS ([03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md](../ma-c/03_KIEN_TRUC_BFF_VA_LOCAL_AI_0D.md)), 7 lớp bảo mật (RS256 JWKS, thu hồi Redis `< 1ms`, CSRF kép, 13 bucket Rate Limit, Layer-5 Redaction), Socket.io Redis Adapter và **`0` kết nối trực tiếp PostgreSQL**.
- **8 Microservices NestJS DDD (`:4001..:4008`):** Mỗi dịch vụ quản lý độc quyền 1 cơ sở dữ liệu PostgreSQL 16 cô lập ([02_CSDL_POSTGRESQL_CO_LAP_ERD.md](../ma-c/02_CSDL_POSTGRESQL_CO_LAP_ERD.md), SQL thuần qua `@atelier/db-client`, `0` Prisma ORM, hỗ trợ PGlite offline), giao tiếp đồng bộ qua HTTP nội bộ (`x-internal-secret`) và bất đồng bộ qua Transactional Outbox → RabbitMQ `atelier.events`.

### 1.2. Phân rã Lộ trình Triển khai Mã D theo 4 Đợt (D1 → D4)

| Đợt | Miền nghiệp vụ & Dịch vụ thực thi | Cổng & CSDL cô lập | Điểm liên thông cốt lõi với các đợt khác |
| :---: | :--- | :--- | :--- |
| **D1** *(tài liệu này)* | **Tài khoản, Danh mục, Media & Sào 3D:** `auth-customer`, `catalog-lookbook`, `media-pipeline`, `apps/storefront/src/features/rack-3d` | `:4001` (`auth_db` · 16 bảng, 1 trg) · `:4002` (`catalog_db` · 20 bảng + `rag_vector_db`) · `:4003` (`media_db` · 2 bảng) | Cung cấp RS256 JWKS, `userId`, địa chỉ giao nhận, ma trận `skuId`, ảnh chuẩn `2:3` & `3:4`, tìm kiếm Meilisearch và Outbox `catalog.variants.created` / `catalog.price.dropped` |
| **D2** | **Giỏ hàng, Phối đồ 7 lớp & Kho Flash Sale 0% Oversell:** `cart-outfit`, `inventory` | `:4005` (`cart_db` · 3 bảng) · `:4004` (`inventory_db` · 36 bảng, 2 MVs) | Nhận `skuId` từ D1 (và nút `+ Thêm vào giỏ` trên Sào 3D); phát ngược `inventory.wac.updated` & `inventory.stock.availability_changed` để D1 cập nhật `cost_price_vnd` và `in_stock`; khóa tồn kho nguyên tử (Redis Lua + `SELECT FOR UPDATE`) đảm bảo `0%` oversell |
| **D3** | **Thanh toán Đa kênh, OMS/RMA & Thông báo/Đánh giá:** `order-rma`, `payment-promo`, `notify-review` | `:4006` (`order_db` · 14 bảng, 1 MV) · `:4007` (`payment_db` · 27 bảng, 4 trgs) · `:4008` (`notify_db` · 12 bảng) | Gọi `GET /internal/auth/users/:userId/checkout-profile` & `POST /v1/internal/loyalty/earn-or-burn` sang D1; `HeroAssetLockClient` của D1 truy vấn `:4007` khóa xóa tài sản Hero đang chạy chiến dịch; D3 đẩy `fit_stats` về `catalog-lookbook` hiệu chỉnh tư vấn size |
| **D4** | **Tích hợp Đầu–Cuối & Nghiệm thu Mã D:** Hợp nhất 8 dịch vụ NestJS + BFF + 2 cổng + Local AI 0₫ (`:4009`, `:4010`) | Toàn bộ `:3000..:4010` | Kiểm thử tích hợp đa dịch vụ, smoke test luồng mua hàng–thử đồ–thanh toán–RMA và bàn giao sang **Mã E** (UAT & bảo vệ) |

### 1.3. Ràng buộc Kế thừa Bất biến từ Mã C (Đợt 1–3)

- **Toàn vẹn lược đồ CSDL Mã C:** Khôi phục 91 tệp nghiệp vụ Đợt D1 giữ nguyên 100% ba tệp `src/db/schema.sql` (`auth_db`: 16 bảng + 1 trigger, `catalog_db`: 20 bảng, `media_db`: 2 bảng), đảm bảo `git diff` trên mọi tệp Mã A/B/C bằng rỗng.
- **Chi phí Cloud AI = `0,00 trđ` & 2 Cổng v9.0:** Tuyệt đối `0` import SDK trả phí (`@decartai`, `@fal-ai`), `0` tuyến `partner-portal :3002`, `0` đường dẫn ổ cứng cá nhân cứng.
- **Chuẩn phân trang 100% bảng & danh sách:** Mọi bảng quản trị (IAM, CRM/RFM, Danh mục, Bảng Size, Editorial, Media) và danh sách tài khoản khách hàng đều áp dụng thống nhất `usePagination` + `PaginationBar` kèm wrapper `overflow-x-auto w-full`.

---

## 2. Sào Đồ 3D Tương Tác (`apps/storefront/src/features/rack-3d` & `services/media-pipeline :4003`)

### 2.1. Kiến trúc Hiển thị 3D, Hạ cấp Thông minh & Giải phóng VRAM

Trải nghiệm Sào đồ 3D (`#rack` trên trang chủ Storefront `:3000`) được xây dựng trên **React Three Fiber (Three.js)** kết hợp **GSAP ScrollTrigger**, tuân thủ nghiêm ngặt ngân sách GPU 60 FPS và cơ chế bảo vệ máy yếu tại `apps/storefront/src/features/rack-3d/`:

| Tệp nguồn (`apps/storefront/src/features/rack-3d/`) | Vai trò kiến trúc & Cơ chế thực thi thực tế |
| :--- | :--- |
| [ClothingRack3D.tsx](../../apps/storefront/src/features/rack-3d/ClothingRack3D.tsx) | Điều phối toàn khối `#rack`: sắp xếp trang phục treo (blazer, đầm, sơ mi, quần) lên đầu sào trước phụ kiện; gắn `GSAP ScrollTrigger` pin trong `(min-width: 768px)` ghi trực tiếp `focusRef.current = plateau(self.progress * maxIdx)` (**0 lần gọi `setState` ở tần số 60Hz**); đọc size gợi ý từ `localStorage['atelier_body_profile_v1']`; tích hợp đổi màu swatch, chọn size, lật trước/sau, kéo-thả sang PiP Mirror Try-On (`attachTryVibeGarmentDragData`), gọi `POST /bff/v1/storefront/cart/items` và mở `VirtualTryOnModal`. Bọc WebGL trong `RackWebGLErrorBoundary` + `detectWebGLSupport()`. |
| [RackCanvasR3F.tsx](../../apps/storefront/src/features/rack-3d/RackCanvasR3F.tsx) | Khởi tạo `<Canvas>` với `dpr={[1, maxDpr]}` (`1.25` ở mức `MEDIUM`, `1.5` ở `HIGH`), `ACESFilmicToneMapping` (`exposure: 1.05`), ánh sáng môi trường `RoomEnvironment` PMREM; dựng thanh đồng thau ngang `RAIL_Y = 2.72` + móc treo 3D điêu khắc (`MeshPhysicalMaterial` đồng thau + gỗ óc chó sẫm, tự làm mờ khi trang phục bước ra `PRESENT_Z = 3.4` sau `AUTO_PRESENT_DELAY_SEC = 0.28s`); căn điểm treo theo `hangerAnchorX/Y` (mặc định `0.5` / `0.14`); raycaster gió theo con trỏ & đổi nhãn `XEM` / `XOAY`. **Giải phóng VRAM triệt để** qua `evictUnreferencedTextures`, `disposeObject3D` (`@atelier/motion-kit`), duyệt hủy toàn bộ geometry/material/texture cache, `renderTarget.dispose()` và `gl.renderLists.dispose()`. |
| [FlatRackFallback.tsx](../../apps/storefront/src/features/rack-3d/FlatRackFallback.tsx) | Tự động hạ cấp sang chế độ 2D ổn định khi `effectiveLowPower` (`tier === 'LOW'` hoặc `data-perf-tier="LOW"`), `prefers-reduced-motion`, màn hình hẹp `<= 767px`, mất ngữ cảnh WebGL (`webglcontextlost`) hoặc trình duyệt không hỗ trợ WebGL. Đồng thời dừng vòng render (`frameloop="never"`) khi khuất khung nhìn (`IntersectionObserver`), tab ẩn (`document.hidden`) hoặc bật camera AI (`data-camera-active="true"`). Vẫn giữ đầy đủ lật 3D CSS `rotateY(180deg)`, đổi màu, chọn size, thanh thumbnail và nút **Bật lại Giá treo 3D** (`onEnable3DRack`). |
| [springPendulum.ts](../../apps/storefront/src/features/rack-3d/physics/springPendulum.ts) | Mô phỏng con lắc lò xo 2 trục không cấp phát bộ nhớ trong vòng lặp: góc lắc trục Z `a` kẹp `[-0.6, 0.6]` rad và góc xoắn trục Y `b` kẹp `[-0.45, 0.45]` rad với `dt <= 0.05s`. Hàm `normalizeFabricWeight()` quy đổi trọng lượng vải từ hệ số `[0.25, 1.0]`, `gsm`, `momme` hoặc tên vải (*lụa/organza* `0.28` → *tweed/dạ* `0.92`) thành cặp hằng số độ cứng/tắt dần (`kz: 6.2..13.5`, `dz: 0.82..2.05`, `ky: 4.2..9.2`, `dy: 1.05..2.35`, `windScale: 1.32..0.62`), kèm `applySpringImpulse()` và đường cong dừng mượt `plateau()`. |

**Ba GLSL Shaders tùy chỉnh chạy trực tiếp trên GPU (`apps/storefront/src/features/rack-3d/shaders/`):**

1. **[garmentPoisson.glsl.ts](../../apps/storefront/src/features/rack-3d/shaders/garmentPoisson.glsl.ts):** Vertex shader tạo gợn sóng lụa nhẹ theo trục Z khi lật mặt (`uFlip`); Fragment shader thực thi làm mờ trường ảnh **12-tap Poisson Disk** chuẩn premultiplied-alpha (loại bỏ hoàn toàn viền tối ở mép cắt nền), chuyển mượt hai màu swatch (`uMapA`/`uMapB` theo `uMix`), lật ngang UV mặt sau (`!gl_FrontFacing`), giảm sáng trang phục hậu cảnh (`uDim -> 0.58`) và cộng viền ánh champagne ấm (`uGlow`).
2. **[sparkParticles.glsl.ts](../../apps/storefront/src/features/rack-3d/shaders/sparkParticles.glsl.ts):** Khởi tạo tất định **118 hạt ánh vàng** (`SPARK_PARTICLE_COUNT = 118`: `90` hạt bụi không gian `2–5px` trôi nhẹ + `28` hạt hào quang `3–6.5px` quay quanh sản phẩm đang trình diễn), dựng hoàn toàn trên GPU với `AdditiveBlending` và suy giảm mũ `exp(-d * 6.5)`.
3. **[wallShadow.glsl.ts](../../apps/storefront/src/features/rack-3d/shaders/wallShadow.glsl.ts):** Chiếu bóng mềm phom trang phục lên tường hậu cảnh (`z = -2.1`) bằng lọc 12-tap Poisson trên kênh alpha kết hợp mặt nạ biên `edgeMask` (`smoothstep(0.0, 0.14, ...)`) chống lộ khung chữ nhật, phủ sắc nâu espresso ấm `vec4(0.05, 0.025, 0.015, outAlpha)`.

### 2.2. Dịch vụ Đường ống Media (`services/media-pipeline :4003`, `media_db`)

Dịch vụ `@atelier/media-pipeline` (`:4003`, 3 lớp Controller: `MediaPipelineController`, [media.controller.ts](../../services/media-pipeline/src/media/media.controller.ts), [internal-media.controller.ts](../../services/media-pipeline/src/media/internal-media.controller.ts)) chịu trách nhiệm kiểm chuẩn và tối ưu hóa toàn bộ tài sản hình ảnh/video cho Sào 3D, Lookbook, Phòng Thử đồ AI và Chiến dịch Hero:

- **Tuyến API thực tế:**
  - Hạ tầng & Giám sát: `GET /health`, `GET /ready` (kiểm tra `media_db`, MinIO, RabbitMQ), `GET /api/v1/media/meta`.
  - Xử lý & Phục vụ Media (`/v1/media`): `POST presign`, `POST upload` (multipart `file` hoặc JSON `fileBase64`), `POST :assetId/finalize`, `POST validate-garment`, `GET public/:bucket/*key` (kèm header `Cache-Control: public, max-age=31536000, immutable`, `Cross-Origin-Resource-Policy: cross-origin`), `GET /`, `GET :assetId`, `PATCH :assetId/spatial-metadata`, `DELETE :assetId?force=...`, `POST promo-poster`, `GET internal/spatial-map`, `POST internal/register-seed-assets` (chỉ mở trong test).
  - Tuyến nội bộ (`/internal/media`): `DELETE assets/:assetId`, `POST promo-poster` — mọi tuyến ghi/nội bộ xác thực bằng so sánh hằng thời gian `timingSafeSecretEquals` qua `x-internal-secret`.
- **Lược đồ `media_db` (2 bảng, [schema.sql](../../services/media-pipeline/src/db/schema.sql)):** `media_assets` (ràng buộc `CHECK` **10 loại `asset_type`**, trạng thái `PENDING`/`READY`/`REJECTED`, `dominant_hex`, `has_alpha`) và `asset_spatial_metadata` (`asset_id PK FK`, điểm neo Sào 3D `hanger_anchor_x = 0.5`, `hanger_anchor_y = 0.14`, `bounding_box_jsonb` với `shoulderY/waistY/hipY/hemY`, `layer_z_hint = 10`).
- **Lưu trữ MinIO S3v4 ([minio-storage.service.ts](../../services/media-pipeline/src/storage/minio-storage.service.ts)):** Tự động kiểm tra và khởi tạo 3 bucket tách quyền: `atelier-public`, `atelier-garments` và `atelier-private-tryon` (chặn tuyệt đối truy cập qua `/v1/media/public/*` với `403`).
- **Khóa tài sản Hero ([hero-asset-lock.client.ts](../../services/media-pipeline/src/media/hero-asset-lock.client.ts)) & Phát sự kiện ([media-event-publisher.service.ts](../../services/media-pipeline/src/messaging/media-event-publisher.service.ts)):** Trước khi xóa tài sản, dịch vụ gọi `GET /internal/marketing/hero-slots/asset-usage/:assetId` sang `:4007`; nếu đang gắn chiến dịch `ACTIVE`/`SCHEDULED` thì chặn cứng bằng **`409 ASSET_IN_ACTIVE_CAMPAIGN`**, chỉ `SUPER_ADMIN` truyền `force=true` mới được xóa cưỡng bức kèm gọi callback `POST /internal/marketing/hero-slots/on-asset-deleted` và báo hủy cache trang chủ. Sau khi hoàn tất xử lý ảnh, dịch vụ phát sự kiện `media.asset.processed` lên RabbitMQ exchange `atelier.events` (tự bỏ qua an toàn khi broker offline).

### 2.3. Ma trận Kiểm chuẩn Magic Bytes, Biến thể WebP & Phân vùng Bucket (`media-pipeline`)

| Nhóm `asset_type` (`media_assets`) | Kiểm chuẩn nhị phân & Quy tắc đầu vào ([image-processor.ts](../../services/media-pipeline/src/pipeline/image-processor.ts)) | Biến thể đầu ra & Siêu dữ liệu | Bucket MinIO |
| :--- | :--- | :--- | :--- |
| `RACK_CUTOUT_2_3`, `STUDIO_LAYER_2_3`, `PACKAGING_LAYER` | Magic Bytes JPEG/PNG/WebP (`<= 10 MB`); riêng Rack/Studio bắt buộc tỷ lệ **`2:3` (`±2%`)** & tối thiểu **`3/4` góc trong suốt** (`alpha < 10`) | WebP `w480` & `w720`, `computePixelBoundingBox`, `dominant_hex`, `asset_spatial_metadata` (`0.5 / 0.14`) | `atelier-public` |
| `TRYON_FLAT_3_4` | Magic Bytes JPEG/PNG/WebP (`<= 10 MB`); hỗ trợ chấm điểm chất lượng `validate-garment` (độ nét Laplacian, tương phản, cắt mép) | Ảnh phẳng chuẩn **`768×1024` (`3:4`)** WebP (`flat768x1024`, `preview768x1024`, `w720`) | `atelier-garments` |
| `LOOKBOOK_PHOTO`, `HERO_POSTER`, `EDITORIAL_PHOTO`, `PAYMENT_ADVICE` | Magic Bytes JPEG/PNG/WebP (`<= 10 MB`), giữ chất lượng editorial | WebP `w960` & `w1600` (Lookbook), tối ưu lưu trữ biên lai/chứng từ | `atelier-public` |
| `HERO_VIDEO` | Magic Bytes MP4 (`ftyp` tại offset `4..7`) hoặc WebM (`1A 45 DF A3`), trần **`25 MB`** | Pass-through nguyên bản, gắn bảo vệ xóa `HeroAssetLockClient` (`409`) | `atelier-public` |
| `PROMO_POSTER` | Dựng bởi [promo-poster.ts](../../services/media-pipeline/src/pipeline/promo-poster.ts) + `qr-encoder.ts`; chặn **SSRF** tới IP nội bộ/metadata | PNG **`1080×1350`** khung đồng Quiet Luxury + mã QR chuẩn **ISO/IEC 18004** | `atelier-public` |

---

## 3. Hệ Thống Tài Khoản, Xác Thực, Phân Quyền & Loyalty (`services/auth-customer :4001`)

### 3.1. Các Lớp Controller Thực tế & Danh mục Endpoint

Dịch vụ `@atelier/auth-customer` (`:4001`, CSDL cô lập `auth_db` — **16 bảng + 1 trigger**) tổ chức 7 lớp Controller tách bạch theo vai trò bảo mật:

| Tệp Controller (`services/auth-customer/src/`) | Tiền tố tuyến | Nhóm chức năng thực tế |
| :--- | :--- | :--- |
| `service.controller.ts` (`AuthCustomerController`) | `/` | `GET /health`, `GET /ready`, `GET /.well-known/jwks.json` (`max-age=300`), `GET /api/v1/auth/meta` |
| [auth.controller.ts](../../services/auth-customer/src/controllers/auth.controller.ts) | `/v1/auth` | `POST register`, `login`, `refresh`, `logout`, `forgot-password`, `reset-password`, `change-password`; `GET me`, `tryon-quota`; 2FA (`POST 2fa/totp/{setup,verify}`, `POST 2fa/email-otp/{send,verify}`); OAuth2 (`GET oauth/providers`, `GET oauth/:provider/{start,callback}`, `POST oauth/exchange`) |
| [customer.controller.ts](../../services/auth-customer/src/controllers/customer.controller.ts) | `/v1` | Hồ sơ số đo (`GET/PUT customers/me/body-profile`), sổ địa chỉ (`GET/POST/PATCH/DELETE customers/me/addresses`), hạn mức thử đồ (`GET customers/me/tryon-quota`) và tuyến chống IDOR `GET customers/:userId/profile` (chỉ chính chủ hoặc `SUPER_ADMIN`, còn lại `403`) |
| [iam.controller.ts](../../services/auth-customer/src/controllers/iam.controller.ts) | `/v1` | Danh bạ khách hàng (`GET customers`), quản trị nhân sự & phân quyền (`GET/POST/DELETE users`, `PATCH users/:id/{roles,status}`, `POST users/:id/reset-2fa` chỉ `SUPER_ADMIN` + 2FA, `GET roles`, `PUT roles/:id/permissions`), nhật ký kiểm toán phân trang (`GET audit-logs`, `GET admin/audit-logs`, `POST internal/audit-logs`) |
| [internal-auth.controller.ts](../../services/auth-customer/src/controllers/internal-auth.controller.ts) | `/internal/auth` & `/internal/customers` | Bảo vệ bằng `x-internal-secret` hằng thời gian: cộng lượt thử đồ (`POST tryon-quota/bonus`), đọc hồ sơ checkout (`GET users/:userId/checkout-profile`), ghi nhật ký kiểm toán (`POST audit-logs`) và cấp đặc quyền VIP KOL (`POST :id/kol-vip-perk`) |
| [crm-growth.controller.ts](../../services/auth-customer/src/loyalty/crm-growth.controller.ts) | `/v1` | Tự phục vụ (`GET customers/me/{loyalty,referral}`, CRUD `customers/me/wishlist`), xem theo `:userId`, nội bộ (`POST internal/loyalty/{earn-or-burn,birthday-voucher/claim}`, `POST internal/crm/rfm/recompute`) và quản trị CRM (`GET/POST admin/crm/rfm-segments`, `POST admin/crm/customers/:userId/points-adjust` yêu cầu `SUPER_ADMIN` + 2FA) |

### 3.2. Kiến trúc Bảo mật Mật mã, Phiên, OAuth2, 2FA & Nhật ký Kiểm toán

- **Ký JWT bất đối xứng RS256 2048-bit & JWKS ([jwks.service.ts](../../services/auth-customer/src/crypto/jwks.service.ts)):** Cặp khóa RSA 2048-bit lưu bền vững (`private.pem`, `public.pem`, `kid.txt`), công bố khóa công khai tại `/.well-known/jwks.json`. Access Token mang đủ `roles`, `permissions`, `permissionVersion`, `mfaVerified`, `loyaltyTier`; mọi thu hồi phiên, đổi quyền hoặc khóa tài khoản được đồng bộ tức thì vào Redis (`permissionVersion`, `lockedUsers`, `revokedJtis`, `revokedFamilies`).
- **Băm mật khẩu Argon2id ([password.ts](../../services/auth-customer/src/crypto/password.ts)):** Sử dụng Argon2id chuẩn PHC (`m=16384 KiB`, `t=2`, `p=1`, fallback `scryptSync`), đối chiếu hằng thời gian.
- **Xoay vòng Refresh Token chống tái sử dụng (`auth_sessions`):** Mỗi lần `POST /v1/auth/refresh` xoay vòng `refresh_token_hash` (SHA-256) trong cùng `token_family_id` và cập nhật `csrf_token`/`last_access_jti`; nếu phát hiện token đã thu hồi bị dùng lại, toàn bộ gia đình phiên bị hủy lập tức. Cookie `atelier_refresh_token` (`HttpOnly`) & `atelier_csrf_token` buộc `Secure` trên production và chỉ tin `X-Forwarded-For`/`X-Forwarded-Proto` từ danh sách `trustedProxyCidrs`.
- **Xác thực 2 lớp 2FA ([totp.ts](../../services/auth-customer/src/crypto/totp.ts)):** Hỗ trợ TOTP RFC 6238 (6 chữ số, chu kỳ 30 giây, cửa sổ `±1`) mã hóa bí mật lưu tại `two_factor_auth` cùng Email OTP qua Mailpit/SMTP. Các lớp gia cố đã kiểm chứng: chặn `POST 2fa/totp/setup` (`403 MFA_ALREADY_ENABLED`) nếu 2FA đã bật mà phiên chưa `mfaVerified`; khóa cứng sau **5 lần nhập sai** OTP / reset mật khẩu trước khi trả lỗi xác thực; tiêu thụ mã khôi phục bên trong giao dịch **`SELECT ... FOR UPDATE`** chống tấn công replay song song.
- **Chính sách OAuth2 Google & GitHub ([oauth.service.ts](../../services/auth-customer/src/services/oauth.service.ts) & [oauth-policy.test.ts](../../services/auth-customer/test/oauth-policy.test.ts)):** Áp dụng PKCE `S256`, cookie trạng thái gắn trình duyệt `atelier_oauth_state` (`HttpOnly`, `SameSite=Lax`, TTL `600s`) và vé đổi một lần `oauthTicket` (TTL `120s`, **0 JWT lộ trên URL**, replay trả `401 OAUTH_TICKET_INVALID`). Tách biệt nghiêm ngặt tài khoản `LOCAL` và `OAUTH` (`409 EMAIL_BOUND_TO_OAUTH`, `409 OAUTH_LOCAL_ACCOUNT_CONFLICT`, `403 OAUTH_ONLY_ACCOUNT`), không bao giờ tự cấp `mfaVerified=true` qua OAuth trên production cho `SUPER_ADMIN`/`WAREHOUSE_MANAGER`, và **chặn cứng mọi đăng nhập `SUPPLIER` / `portal=partner`** (`403 FORBIDDEN` / `403 PARTNER_OAUTH_FORBIDDEN`, 0 tài khoản giả mạo).
- **Nhật ký kiểm toán bất biến ([audit.service.ts](../../services/auth-customer/src/services/audit.service.ts)):** Lưu tại `audit_logs` theo chuẩn `actor_type` (`USER`, `AI_COPILOT`, `SYSTEM`), kèm ảnh chụp trước/sau `before_jsonb`/`after_jsonb`, `correlation_id`, IP nguồn và hỗ trợ phân trang đa tiêu chí.

### 3.3. Hồ sơ Số đo, Ví Điểm Loyalty Append-Only, RFM & Wishlist (`auth_db`)

- **Hồ sơ khách hàng (`customer_addresses`, `customer_body_profiles`, `tryon_quotas`):** Lưu sổ địa chỉ 3 cấp hành chính Việt Nam (`province/district/ward`), 6 chỉ số cơ thể (`height_cm`, `weight_kg`, `bust_cm`, `waist_cm`, `hip_cm`, `shoulder_cm`) + `fit_preference` (`SLIM`/`REGULAR`/`RELAXED`) phục vụ tư vấn size tự động trên Sào 3D và PDP.
- **Sổ cái điểm thưởng bất biến ([schema.sql](../../services/auth-customer/src/db/schema.sql)):** `loyalty_wallets` ràng buộc `CHECK >= 0`; `loyalty_point_ledger` (7 loại giao dịch `EARN_ORDER`, `EARN_REVIEW`, `EARN_REFERRAL`, `REDEEM_CHECKOUT`, `CLAWBACK_RMA`, `EXPIRE`, `ADMIN_ADJUST`; `idempotency_key UNIQUE`) được khóa ở tầng PostgreSQL bằng trigger **`trg_loyalty_point_ledger_append_only`** cấm tuyệt đối `UPDATE`/`DELETE`. Hỗ trợ **Server Wishlist** (`customer_wishlists`, `UNIQUE (user_id, product_id)`, cảnh báo giảm giá) và thưởng giới thiệu `+100` điểm (chặn tự giới thiệu), thưởng đánh giá `+50` điểm.

### 3.4. Quy Tắc Hạng Thành Viên Loyalty, Hạn Mức Try-On & Ma Trận 6 Phân Khúc RFM

| Hạng thành viên (`loyalty_wallets`) | Ngưỡng chi tiêu tích lũy | Tỷ lệ tích điểm | Hạn mức Try-On/ngày (`tryon_quotas`) | Quy tắc quy đổi & Phân khúc RFM (`customer_rfm_snapshots`) |
| :---: | :---: | :---: | :---: | :--- |
| **`BRONZE`** | `0₫` | `1%` | `5` lượt/ngày | Quy đổi thống nhất **`1 điểm = 1.000₫`**, trần dùng tối đa **`20%`** đơn hàng (`LOYALTY_MAX_REDEEM_ORDER_PCT`) |
| **`SILVER`** | `5.000.000₫` | `2%` | `8` lượt/ngày | Hoàn trả/thu hồi điểm khi RMA (`CLAWBACK_RMA`) tự động kẹp số dư `>= 0` |
| **`GOLD`** | `15.000.000₫` | `3%` | `12` lượt/ngày | Hỗ trợ voucher sinh nhật định danh theo năm (`birthday_voucher_year`) |
| **`DIAMOND`** | `40.000.000₫` | `5%` | `20` lượt/ngày | Đặc quyền KOL VIP (`kol-vip-perk`); ma trận **6 phân khúc RFM**: `CHAMPIONS`, `LOYAL`, `POTENTIAL`, `AT_RISK`, `HIBERNATING`, `NEW_VIP` |

---

## 4. Danh Mục, Biến Thể SKU, Lookbook Hotspots & Tìm Kiếm (`services/catalog-lookbook :4002`)

### 4.1. Cấu trúc Mô-đun & 6 Lớp Controller Thực tế (`catalog_db` · 20 bảng)

Dịch vụ `@atelier/catalog-lookbook` (`:4002`) sở hữu 20 bảng trên `catalog_db` ([schema.sql](../../services/catalog-lookbook/src/db/schema.sql)) và đồng sở hữu chỉ mục vector trên `rag_vector_db`, cung cấp 6 lớp Controller:

| Lớp Controller (`services/catalog-lookbook/src/`) | Tiền tố tuyến | Nghiệp vụ trọng tâm |
| :--- | :--- | :--- |
| `service.controller.ts` (`CatalogLookbookController`) | `/` | `GET /health`, `GET /ready` (kiểm tra `catalog_db`, `rag_vector_db`, Meilisearch, RabbitMQ), `GET /api/v1/catalog/meta` |
| [catalog.controller.ts](../../services/catalog-lookbook/src/catalog/catalog.controller.ts) | `/v1/catalog` | Storefront (`bootstrap`, `rack-showcase`, `rack`, `products`, `products/:slug`, `products/:slugOrId/similar`, `categories`, `occasions`, `seasons`, `homepage-campaign`, `size-charts`, `POST size-recommend`, `POST rag/query`); Admin CRUD (`admin/products/*`, `PATCH admin/skus/:id`, `categories`, `size-charts`, `occasions`, `seasons`, `homepage-campaign`, `lookbooks/*`, `admin/submissions/*`); nội bộ (`internal/{reseed,skus/snapshot,media-processed,fit-stats-updated,stock-replenished}`) |
| [brand-lines.controller.ts](../../services/catalog-lookbook/src/brand-lines/brand-lines.controller.ts) | `/v1/admin/*`, `/v1/catalog/brands*`, `/internal/catalog/*` | Quản trị 3 tầng Thương hiệu (`brands`), Bản quyền (`copyrights` kiểm soát `ngay_het_han`), Dòng sản phẩm (`brand_product_lines`, gán sản phẩm `SET/ADD/REMOVE`); tuyến nội bộ `readiness-base` sạch Layer-5 (`0` giá vốn); vitrine công khai tự trả `404` & ẩn sản phẩm khi bản quyền `EXPIRED`/`REVOKED` |
| [lookbook-hotspots.controller.ts](../../services/catalog-lookbook/src/lookbooks/lookbook-hotspots.controller.ts) | `/v1/lookbooks` | `GET/PUT :collectionType/:collectionId/hotspots` và `:id/hotspots`: quản trị điểm ghim mua sắm trực tiếp trên ảnh `OCCASION`/`SEASONAL`/`EDITORIAL` (`pin_x_pct`, `pin_y_pct` trong `[0..100]`, tối đa 30 điểm/bộ) |
| [editorial-articles.controller.ts](../../services/catalog-lookbook/src/editorial/editorial-articles.controller.ts) | `/v1/catalog/editorial-articles` & `/internal/...` | Shoppable Editorial CMS 5 trạng thái (`DRAFT`, `SCHEDULED`, `PUBLISHED`, `ARCHIVED`, `EXPIRED`), bộ lập lịch tự động xuất bản/hết hạn theo `publish_at`/`unpublish_at`, gắn hotspots & tự động đóng bài theo chiến dịch (`POST expire-by-campaign/:campaignId`) |
| [social-feeds.controller.ts](../../services/catalog-lookbook/src/catalog/social-feeds.controller.ts) | `/v1/catalog/feeds` & `/internal/...` | Xuất 3 kênh sản phẩm `ACTIVE` 100% sạch Layer-5 (`0` giá vốn, `0` bản nháp): `google-shopping.xml` (XML), `meta-catalog.csv` (CSV), `tiktok-catalog.json` (JSON) |

### 4.2. Tìm kiếm Meilisearch, Hybrid RAG, Cố vấn Size Trung thực & Đồng bộ WAC/Outbox

- **Tìm kiếm tiếng Việt Meilisearch ([meilisearch.service.ts](../../services/catalog-lookbook/src/search/meilisearch.service.ts)):** Chỉ mục `atelier_products` tích hợp từ điển đồng nghĩa thời trang Việt (`VIETNAMESE_CATALOG_SYNONYMS`: *đầm dự tiệc ↔ váy đi tiệc*, *áo khoác ↔ blazer*, *quần tây ↔ quần âu*, *áo sơ mi lụa*), chuẩn hóa nhóm màu `colorFamily` (lọc `"Kem"` trả về cả `"Kem Ngà"` và `"Kem Sữa"`), phân phối facet đa chiều, lọc giá/size/còn hàng/Try-On, snapshot đệm `< 50ms` và tự động fallback truy vấn PostgreSQL khi Meilisearch ngoại tuyến.
- **Hybrid RAG ([catalog-rag.service.ts](../../services/catalog-lookbook/src/rag/catalog-rag.service.ts)):** Kết nối `PgVectorRagStore` (`@atelier/ai-harness`) tới `rag_vector_db` (`vector(768)` HNSW + FTS GIN), kết hợp truy xuất ngữ nghĩa & từ khóa bằng công thức **Reciprocal Rank Fusion (RRF `k=60`)** phục vụ `POST /v1/catalog/rag/query`.
- **Cố vấn Size trung thực theo giải phẫu & cộng đồng ([size-recommender.ts](../../services/catalog-lookbook/src/catalog/size-recommender.ts)):** Nội suy thông minh các số đo còn thiếu từ chiều cao/cân nặng, tính điểm phạt L1 có trọng số trên **4 vùng giải phẫu** (`Vai`, `Ngực`, `Eo`, `Hông` với nhãn `CHẬT` / `ÔM VỪA` / `CHUẨN PHOM` / `RỘNG THOẢI MÁI`), cộng độ dư thiết kế theo phom (`SLIM`/`REGULAR`/`RELAXED`/`OVERSIZE`) và độ co giãn vải (`NONE`/`LOW`/`LIGHT`/`MEDIUM`/`HIGH`), đồng thời **hiệu chỉnh theo dữ liệu cộng đồng** (`runsSmallPct >= 50%` → nhích tăng size; `runsLargePct >= 55%` → giảm size khi có từ `3` đánh giá xác thực trở lên) — tuyệt đối **không hiển thị chỉ số % hợp size giả mạo**.
- **Ma trận SKU, Cổng xuất bản 3:4 & Đồng bộ WAC/Outbox ([catalog-wac-sync.consumer.ts](../../services/catalog-lookbook/src/catalog/catalog-wac-sync.consumer.ts)):**
  - Mọi sản phẩm mới tạo ở trạng thái **`DRAFT`** (`in_stock = false`) kèm ghi nguyên tử sự kiện `catalog.variants.created` vào bảng `outbox_events` (từ chối nếu bản quyền hết hạn; ghi `catalog.price.dropped` khi giảm giá bán SKU). Cổng kiểm duyệt chặn chuyển `DRAFT -> PUBLISHED` nếu sản phẩm bật `allowTryon` nhưng thiếu ảnh phẳng chuẩn tỷ lệ **`3:4`**.
  - Tiến trình `OutboxRelayRunner` đẩy sự kiện từ `outbox_events` lên RabbitMQ `atelier.events` mỗi `2s`; đồng thời `CatalogWacSyncConsumer` (hàng đợi `catalog-lookbook.wac.sync`, nhóm `catalog-lookbook.wac-sync`) tiêu thụ idempotent qua bảng `processed_events` (`PK (consumer_group, event_id)`) hai sự kiện từ Kho: `inventory.wac.updated` (cập nhật `skus.cost_price_vnd`) và `inventory.stock.availability_changed` (cập nhật `skus.in_stock` & `products.stock_status_summary`).

### 4.3. Ánh Xạ Tuyến Storefront (`:3000`) & Tab Admin Portal (`:3001`) Đợt D1

| Cổng ứng dụng | Tuyến / Tab thực tế | Tệp nguồn / Thành phần chính | Dịch vụ hạ lưu Đợt D1 (qua BFF `:4000`) |
| :--- | :--- | :--- | :--- |
| **Storefront `:3000`** | `/` (`#rack`) | [ClothingRack3D.tsx](../../apps/storefront/src/features/rack-3d/ClothingRack3D.tsx) · [RackCanvasR3F.tsx](../../apps/storefront/src/features/rack-3d/RackCanvasR3F.tsx) | `catalog-lookbook :4002` (`rack-collection`) + `media-pipeline :4003` |
| **Storefront `:3000`** | `/dang-nhap`, `/dang-ky`, `/quen-mat-khau`, `/tai-khoan` | [dang-nhap/page.tsx](../../apps/storefront/src/app/dang-nhap/page.tsx) · [dang-ky/page.tsx](../../apps/storefront/src/app/dang-ky/page.tsx) · [quen-mat-khau/page.tsx](../../apps/storefront/src/app/quen-mat-khau/page.tsx) · [tai-khoan/page.tsx](../../apps/storefront/src/app/tai-khoan/page.tsx) *(7 tab `CustomerAccountClient`)* | `auth-customer :4001` (`/v1/auth/*`, `/v1/customers/me/*`) |
| **Storefront `:3000`** | `/bo-suu-tap/[[...slug]]`, `/san-pham/[slug]`, `/thuong-hieu/[brandSlug]`, `/thuong-hieu/[brandSlug]/[lineSlug]`, `/cam-hung`, `/cam-hung/[slug]` | `CollectionCatalogClient` · `ProductDetailClient` · `BrandOverviewClient` · `BrandProductLineClient` · `EditorialDetailClient` (SEO JSON-LD + OpenGraph động) | `catalog-lookbook :4002` (`/v1/catalog/*`, `/v1/lookbooks/*`) + `media-pipeline :4003` |
| **Admin Portal `:3001`** | `/admin/iam`, `/admin/customers` | [IamAuditTab.tsx](../../apps/admin-portal/src/components/tabs/IamAuditTab.tsx) · [CrmModerationTab.tsx](../../apps/admin-portal/src/components/tabs/CrmModerationTab.tsx) | `auth-customer :4001` (RBAC, reset 2FA, Audit Logs, RFM, Loyalty) |
| **Admin Portal `:3001`** | `/admin/catalog`, `/admin/categories`, `/admin/campaign`, `/admin/hero-stage`, `/admin/media` | [CatalogMatrixTab.tsx](../../apps/admin-portal/src/components/tabs/CatalogMatrixTab.tsx) · [CategorySizeChartTab.tsx](../../apps/admin-portal/src/components/tabs/CategorySizeChartTab.tsx) · [EditorialCmsTab.tsx](../../apps/admin-portal/src/components/tabs/EditorialCmsTab.tsx) · [HomepageCampaignTab.tsx](../../apps/admin-portal/src/components/tabs/HomepageCampaignTab.tsx) · [MediaStudioTab.tsx](../../apps/admin-portal/src/components/tabs/MediaStudioTab.tsx) | `catalog-lookbook :4002` & `media-pipeline :4003` |

---

## 5. Sơ Đồ Luồng Kết Nối Đợt D1

```mermaid
flowchart LR
    subgraph PORTALS["2 Cổng Giao Diện v9.0 (Zero Direct DB)"]
        SF_RACK["Storefront (:3000)\nSào Đồ 3D (R3F + 3 GLSL / 2D Fallback)"]
        SF_AUTH["Storefront (:3000)\n/dang-nhap · /dang-ky · /tai-khoan"]
        SF_CAT["Storefront (:3000)\n/bo-suu-tap · /san-pham · /thuong-hieu · /cam-hung"]
        ADM["Admin Portal (:3001)\nIAM · CRM · Catalog · Size · CMS · Media · Hero"]
    end

    subgraph GW["API Gateway (Zero-Trust · 0 PG Connections)"]
        BFF["BFF Gateway (:4000)\nRS256 JWKS · RBAC · 2FA · CSRF · /bff/v1/*"]
    end

    subgraph D1_SVC["3 Microservices Đợt D1 (NestJS DDD)"]
        AUTH["auth-customer (:4001)\nJWKS · OAuth2 · 2FA · IAM · Loyalty · RFM"]
        CAT["catalog-lookbook (:4002)\nSPU/SKU · Brand/Line · Hotspots · Editorial · Size"]
        MED["media-pipeline (:4003)\nMagic Bytes · 2:3 & 3:4 WebP · Poster QR · Hero Lock"]
    end

    subgraph D1_DB["CSDL PostgreSQL 16 Cô Lập (Database-per-Service)"]
        DB_AUTH["auth_db (svc_auth)\n16 bảng · 1 Trigger append-only"]
        DB_CAT["catalog_db (svc_catalog)\n20 bảng · Outbox + Processed"]
        DB_MED["media_db (svc_media)\n2 bảng · Spatial Anchor 3D"]
        DB_RAG["rag_vector_db (svc_rag)\nvector(768) HNSW + FTS GIN"]
    end

    subgraph INFRA["Hạ Tầng Chia Sẻ & Liên Thông D2/D3"]
        REDIS["Redis 7 (:6379)\nRevocation · OAuth State · OTP"]
        MEILI["Meilisearch (:7700)\nIndex atelier_products (VN)"]
        MINIO["MinIO S3 (:9000)\natelier-public · garments · private-tryon"]
        RMQ["RabbitMQ (:5672)\nExchange atelier.events"]
        MAIL["Mailpit SMTP (:1025)\nOTP 2FA & Reset Password"]
        D23["Đợt D2/D3 (:4004, :4005, :4007)\ninventory · cart-outfit · payment-promo"]
    end

    SF_RACK --> BFF
    SF_AUTH --> BFF
    SF_CAT --> BFF
    ADM --> BFF

    BFF -->|"Auth / IAM / Loyalty"| AUTH
    BFF -->|"Catalog / Rack / Size / CMS"| CAT
    BFF -->|"Upload / Spatial / Poster"| MED

    AUTH -->|"svc_auth"| DB_AUTH
    AUTH --> REDIS
    AUTH --> MAIL

    CAT -->|"svc_catalog"| DB_CAT
    CAT -->|"svc_rag (RRF k=60)"| DB_RAG
    CAT --> MEILI
    CAT <-->|"Outbox / WAC & Stock Sync"| RMQ

    MED -->|"svc_media"| DB_MED
    MED --> MINIO
    MED -->|"media.asset.processed"| RMQ

    MED -.->|"Hero Asset Lock 409"| D23
    RMQ -.->|"catalog.variants.created / wac.updated"| D23
```

---

## 6. Kiểm Chứng & Sản Phẩm Bàn Giao Đợt D1

### 6.1. Bảng Kiểm Kê Sản Phẩm Bàn Giao & Bộ Kiểm Thử Thực Tế Đợt D1

Toàn bộ mã nguồn 3 dịch vụ Đợt D1 được khôi phục nguyên trạng (**91 tệp**, giữ nguyên 100% 3 tệp `src/db/schema.sql` đã khóa chuẩn ở Mã C Đợt 2, `0` SDK Cloud AI trả phí `@decartai`/`@fal-ai`, `0` tham chiếu `partner-portal :3002`) và đưa vào phạm vi kiểm thử chung của [vitest.workspace.ts](../../vitest.workspace.ts) (mở rộng từ 6 lên **9 workspace TypeScript**):

| Dịch vụ / Mô-đun bàn giao | Quy mô khôi phục / tệp nguồn | Các tệp kiểm thử thực tế | Số lượng test | Phạm vi xác minh chính |
| :--- | :--- | :--- | :---: | :--- |
| **`@atelier/auth-customer`** (`:4001`) | **35 tệp** khôi phục (`schema.sql` giữ từ Mã C) · 7 controllers | `src/db/bootstrap.spec.ts` (`3`) · `src/loyalty/stage8-loyalty-rfm-wishlist.spec.ts` (`8`) · `src/services/auth-security-hardening.spec.ts` (`8`) | **19 tests** *(3 tệp Vitest)* | Production bootstrap fail-closed; Loyalty 4 hạng, quy đổi `1pt=1.000₫` trần `20%`, trigger append-only `loyalty_point_ledger`, RFM 6 nhóm, Wishlist CRUD; khóa 2FA `MFA_ALREADY_ENABLED`, khóa 5 lần sai OTP, `FOR UPDATE` recovery code, PKCE S256 & `Secure` cookie |
| **Chính sách OAuth2 & 2 Cổng** (`@atelier/auth-customer`) | [oauth-policy.test.ts](../../services/auth-customer/test/oauth-policy.test.ts) | Chạy độc lập qua `pnpm --filter @atelier/auth-customer test:oauth` | **9 kịch bản** *(PASS `[0]..[8]`)* | Tách biệt `LOCAL`/`OAUTH`, chặn cross-login & password login trên tài khoản OAuth, `oauthTicket` dùng 1 lần (0 JWT trên URL), chặn cứng `SUPPLIER` & `portal=partner` (`403`) |
| **`@atelier/catalog-lookbook`** (`:4002`) | **36 tệp** khôi phục (`schema.sql` giữ từ Mã C) · 6 controllers | `src/brand-lines/brand-lines.spec.ts` (`4`) · `src/catalog/catalog-wac-sync.consumer.spec.ts` (`1`) · `src/catalog/size-recommender.spec.ts` (`13`) · `src/catalog/stage5-v9-matrix-outbox.spec.ts` (`1`) · `src/rag/catalog-rag.spec.ts` (`5`) · `src/stage8-catalog-hotspots-feeds.spec.ts` (`5`) · `src/stage8-editorial-and-feeds.spec.ts` (`3`) | **32 tests** *(7 tệp Vitest)* | Brand/Copyright/ProductLine & ẩn tự động khi hết hạn bản quyền; đồng bộ WAC & `in_stock` idempotent (`processed_events`); cố vấn size 4 vùng giải phẫu + hiệu chỉnh cộng đồng; Outbox `catalog.variants.created` + cổng xuất bản `3:4`; Hybrid RAG RRF `k=60`; chuẩn hóa `colorFamily`, Hotspots `[0..100]`, Editorial CMS tự động xuất bản/hết hạn & 3 Social Feeds (XML/CSV/JSON) |
| **`@atelier/media-pipeline`** (`:4003`) | **20 tệp** khôi phục (`schema.sql` giữ từ Mã C) · 3 controllers | [stage8-media-marketing.spec.ts](../../services/media-pipeline/src/stage8-media-marketing.spec.ts) (`4`) | **4 tests** *(1 tệp Vitest)* | Magic Bytes video MP4/WebM (`<= 25MB`), Reference Lock `409 ASSET_IN_ACTIVE_CAMPAIGN` vs `SUPER_ADMIN force=true`, Promo Poster PNG + mã QR ISO/IEC 18004, chống SSRF & `x-internal-secret` hằng thời gian |
| **Sào 3D, Cấu hình & Đặc tả Đợt D1** | `apps/storefront/src/features/rack-3d/*` (`7` tệp), [vitest.workspace.ts](../../vitest.workspace.ts), `docs/ma-d/01_BAN_HANG_SAO3D_TAI_KHOAN_GIO_HANG.md` | Bao phủ bởi `pnpm exec vitest run` (9 workspaces TS: `44` tệp · `262` tests) & [check-git-safety.mjs](../../scripts/check-git-safety.mjs) | **55 tests D1** *(+9 OAuth · tổng 262 TS)* | Đồng bộ kiểm thử toàn Monorepo, 0 lỗi TypeScript/ESLint, 0 rò rỉ bí mật/tệp `.env` |

### 6.2. Bộ Lệnh Kiểm Chứng Tự Động Đợt D1 (Windows PowerShell 5.1)

Toàn bộ kiểm chứng Đợt D1 chạy 100% cục bộ (không cần Cloud API) với chuỗi lệnh PowerShell 5.1 dùng dấu phân tách `;`:

```powershell
# 1. Kiểm tra kiểu tĩnh TypeScript trên cả 3 dịch vụ Đợt D1 (yêu cầu 0 lỗi)
pnpm --filter @atelier/auth-customer typecheck; pnpm --filter @atelier/catalog-lookbook typecheck; pnpm --filter @atelier/media-pipeline typecheck

# 2. Kiểm tra chuẩn mã ESLint cho 3 dịch vụ & cấu hình workspace Vitest (yêu cầu 0 lỗi)
pnpm --filter @atelier/auth-customer lint; pnpm --filter @atelier/catalog-lookbook lint; pnpm --filter @atelier/media-pipeline lint; pnpm exec eslint vitest.workspace.ts

# 3. Chạy bộ kiểm thử chính sách bảo mật OAuth2 & kiến trúc 2 cổng (9/9 kịch bản PASS)
pnpm --filter @atelier/auth-customer test:oauth

# 4. Chạy kiểm thử đơn vị từng dịch vụ (19 + 32 + 4 = 55 tests trên PGlite thật) và toàn bộ 9 workspace TS (44 tệp · 262 tests)
pnpm --filter @atelier/auth-customer test; pnpm --filter @atelier/catalog-lookbook test; pnpm --filter @atelier/media-pipeline test
pnpm exec vitest run

# 5. Quét an toàn kho Git trước khi commit/push (chặn .env, khóa riêng tư, tệp tạm ~$*)
node scripts/check-git-safety.mjs
```

### 6.3. Tổng Hợp Kết Quả Nghiệm Thu Kỹ Thuật Đợt D1 (100% PASS)

| Hạng mục kiểm chứng | Phạm vi thực thi | Kết quả ghi nhận thực tế |
| :--- | :--- | :--- |
| **Khôi phục & Toàn vẹn Mã C** | `services/auth-customer` (`35` tệp), `services/catalog-lookbook` (`36` tệp), `services/media-pipeline` (`20` tệp) | **91 tệp** khôi phục sạch · giữ nguyên **100%** 3 tệp `src/db/schema.sql` Mã C (`0` thay đổi file Mã A/B/C) |
| **Đồng bộ Monorepo & Lockfile** | [vitest.workspace.ts](../../vitest.workspace.ts) (`+2` workspace) · `pnpm-lock.yaml` | Mở rộng đủ **9/9** TS workspaces · `0` `@decartai`, `0` `@fal-ai`, `0` `partner-portal`, `0` đường dẫn ổ đĩa cứng |
| **Typecheck TypeScript** | `@atelier/auth-customer`, `@atelier/catalog-lookbook`, `@atelier/media-pipeline` | **3/3 PASS** (`0` lỗi biên dịch) |
| **ESLint Chuẩn Mã Nguồn** | 3 dịch vụ Đợt D1 + `vitest.workspace.ts` | **4/4 PASS** (`0` lỗi, `0` cảnh báo) |
| **Chính sách OAuth2 & 2 Cổng** | `pnpm --filter @atelier/auth-customer test:oauth` | **9/9 kịch bản PASS** (`PASS [0]..[8]`, chặn cứng `SUPPLIER` & `portal=partner`) |
| **Unit Test Dịch vụ Đợt D1** | `auth-customer` (`3` tệp/`19`), `catalog-lookbook` (`7` tệp/`32`), `media-pipeline` (`1` tệp/`4`) | **11/11 tệp · 55/55 tests PASS** trên PGlite thật |
| **Unit Test Toàn Workspace TS** | `pnpm exec vitest run` (cả 9 active TS workspaces) | **44/44 tệp · 262/262 tests PASS** |

---

*Tài liệu được đối chiếu trực tiếp với mã nguồn thực tế nhánh `Le_Bao` (`apps/storefront/src/features/rack-3d/*`, `apps/storefront/src/app/*`, `apps/admin-portal/src/components/tabs/*`, `services/auth-customer/src/*`, `services/catalog-lookbook/src/*`, `services/media-pipeline/src/*`), hồ sơ nghiệm thu [Mã A–C](../ma-c/README.md) và [BT04_QuanLyChiPhi_TryVibe_nhom_3.doc](../BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc).*
