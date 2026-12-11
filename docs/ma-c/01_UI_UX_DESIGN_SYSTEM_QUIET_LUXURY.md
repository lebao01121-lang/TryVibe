# ĐẶC TẢ THIẾT KẾ HỆ THỐNG GIAO DIỆN UI/UX — QUIET LUXURY
## TryVibe · Fashion Atelier v9.0 (Mã C — Đợt 1 · Trụ cột 1)

| Hạng mục | Thông tin chi tiết |
| :--- | :--- |
| **Dự án** | TryVibe · Fashion Atelier v9.0 (`@atelier/*` Monorepo) |
| **Gói công việc** | **Mã C — Trụ cột 1: Thiết kế giao diện UI/UX Quiet Luxury** |
| **Đợt bàn giao** | Đợt 1 (Wave 1 — Nền tảng Thiết kế, Design System, Shell & Quy chuẩn UI) |
| **Phụ trách chính** | **TV2 — Lê Bảo** |
| **Phối hợp thực hiện** | **TV1 — Quan Ngọc Như** & **TV3 — Huỳnh Anh Tuấn** |
| **Khung thời gian** | **N7 – N10** |
| **Ngân sách phân bổ Mã C** | **11,20 triệu đồng** |
| **Kiến trúc mục tiêu** | **2 Cổng tách biệt vật lý v9.0**: Storefront (`:3000`) & Admin Portal (`:3001`) *(đã loại bỏ `partner-portal :3002`)* |
| **Cổng kiểm chứng tự động** | `pnpm verify:ui` (`scripts/verify-ui-atelier.mjs`) — **10/10 PASS (`FAIL=0`)** |

---

## Mục lục

1. [Tổng quan & Mục tiêu Thiết kế (Đối chiếu Mã C)](#1-tổng-quan--mục-tiêu-thiết-kế-đối-chiếu-mã-c)
2. [Hệ thống Design Tokens (`packages/ui-tokens`)](#2-hệ-thống-design-tokens-packagesui-tokens)
3. [Kiến trúc Thông tin & Sitemap 2 Cổng v9.0](#3-kiến-trúc-thông-tin--sitemap-2-cổng-v90)
4. [Wireframe Cấu Trúc & Luồng Màn Hình Trọng Tâm](#4-wireframe-cấu-trúc--luồng-màn-hình-trọng-tâm)
5. [Quy Chuẩn Bảng Dữ Liệu, Phân Trang & Chống Vỡ Giao Diện](#5-quy-chuẩn-bảng-dữ-liệu-phân-trang--chống-vỡ-giao-diện)
6. [Hệ Thống Chuyển Động & Bảo Vệ GPU (`packages/motion-kit`)](#6-hệ-thống-chuyển-động--bảo-vệ-gpu-packagesmotion-kit)
7. [Bảng Đối Chiếu Sản Phẩm Bàn Giao Đợt 1 & Bộ Tiêu Chí Kiểm Chứng (`scripts/verify-ui-atelier.mjs`)](#7-bảng-đối-chiếu-sản-phẩm-bàn-giao-đợt-1--bộ-tiêu-chí-kiểm-chứng-scriptsverify-ui-ateliermjs)

---

## 1. Tổng quan & Mục tiêu Thiết kế (Đối chiếu Mã C)

### 1.1. Phạm vi Trụ cột 1 trong Kiến trúc 2 Cổng v9.0

Trong kiến trúc **TryVibe · Fashion Atelier v9.0**, hệ thống giao diện người dùng được chuẩn hóa thành **2 cổng Next.js 15.3 + React 19 + Tailwind CSS v4 tách biệt vật lý**, thay thế mô hình cũ 3 cổng (đã bỏ hoàn toàn `apps/partner-portal :3002` và hợp nhất quản trị thu mua/nhà cung cấp vào mô-đun Thu mua B2B trong Admin Portal):

| Cổng ứng dụng | Gói Workspace | Cổng chạy | Đối tượng sử dụng | Ranh giới cách ly |
| :--- | :--- | :---: | :--- | :--- |
| **Storefront (Cửa hàng trực tuyến)** | `@atelier/storefront` (`apps/storefront`) | `:3000` | Khách hàng công khai & hội viên VIP | Cách ly vật lý tuyệt đối: **0 tham chiếu** `/admin`, `/partner`, `McpCopilot`, `costPriceVnd` và **0 chỉ số % hợp size giả mạo** |
| **Admin Portal (Sổ cái điều hành)** | `@atelier/admin-portal` (`apps/admin-portal`) | `:3001` | 4 vai trò nội bộ (`SUPER_ADMIN`, `WAREHOUSE_MANAGER`, `ORDER_STAFF`, `CATALOG_AI_OPERATOR`) | Bảo vệ kép `AdminRoleGuard` (chặn cứng `CUSTOMER`/`SUPPLIER` với HTTP 403) + `TwoFactorGate` (bắt buộc nâng cấp JWT `mfaVerified: true`) |

**Phân tách phạm vi Đợt 1 (Mã C) so với các đợt nghiệp vụ tiếp theo (Task D):**
- **Thuộc Mã C (Trụ cột 1 — Nền tảng UI/UX & Design System):** Hệ thống token `@atelier/ui-tokens`, bộ chuyển động & bảo vệ GPU `@atelier/motion-kit`, cấu hình `@atelier/typescript-config`, khung vỏ giao diện (Shell, Layout, Navigation, Typography Việt hóa NFC, Adaptive Performance, Dual-Theme Command Shell, `usePagination` + `PaginationBar`, Error Boundaries `error.tsx`) và đặc tả Wireframe/Sitemap/Kiểm chứng `verify-ui-atelier.mjs`.
- **Liên kết sang các tuyến nghiệp vụ (Task D):** 22 tuyến khách hàng trên Storefront và 22 tab điều hành trên Admin Portal kế thừa trực tiếp hệ Design System, bảng màu, chuẩn bảng/phân trang và motion primitives của Mã C mà không tạo phụ thuộc mã nguồn vào `services/*` hay `apps/bff` (cả hai ứng dụng frontend chỉ nhập từ `@atelier/ui-tokens`, `@atelier/motion-kit`, `@atelier/contracts`, `@atelier/typescript-config` và giao tiếp dữ liệu qua proxy `/bff/*` → `:4000`).

### 1.2. Triết lý thẩm mỹ Quiet Luxury

Giao diện TryVibe được định hình theo ngôn ngữ **Quiet Luxury (Sang trọng tinh giản kiểu Atelier)**:
- **Bề mặt ấm và hữu cơ:** Nền giấy kem lụa Ivory (`#FBF7EF`) kết hợp lớp nâng Cream (`#F4EBDA`) và Champagne (`#EBD9B4`) tạo cảm giác như ấn phẩm tạp chí thời trang cao cấp (editorial lookbook), đối lập có chủ đích với nền Cocoa/Espresso sâu (`#1C1410` / `#2A1E17`) ở các phân khu trình diễn sân khấu (Hero, Sào đồ 3D, Phòng Thử Đồ AI, Finale, Sidebar Admin).
- **Điểm nhấn vàng đồng tiết chế:** Hệ ba sắc độ vàng đồng (`#B08A4A`, `#EBCF8F`, `#8A672C`) dùng cho viền mảnh `1px`, nút hành động chính, thanh tiến độ và chữ phát sáng shimmer — tránh màu neon chói hoặc mật độ badge dày đặc gây nhiễu thị giác.
- **Nhịp điệu Editorial chuẩn mực:** Kết hợp chữ có chân cổ điển `Cormorant Garamond` cho tiêu đề lớn giàu cảm xúc, `Be Vietnam Pro` tối ưu hiển thị tiếng Việt cho nội dung đọc/bảng số liệu (`tabular-nums`), và `Dancing Script` cho dấu ấn chữ ký tinh tế.
- **Tôn trọng khung hình sản phẩm 3:4:** Mọi thẻ sản phẩm Lookbook giữ nguyên tỷ lệ `aspect-[3/4]` và hiệu ứng phóng nhẹ `scale-[1.06]` mượt mà nhằm bảo toàn phom dáng trang phục và loại bỏ dịch chuyển bố cục (CLS).

### 1.3. Cam kết Local AI 0đ & Quyền riêng tư Tự xóa ảnh sau 15 phút

Thiết kế UI/UX Mã C gắn trực tiếp hai cam kết cốt lõi của TryVibe vào luồng tương tác người dùng:
1. **Cam kết Local AI 0đ (Zero Cloud AI Cost):**
   - Mọi tương tác AI mặc định vận hành trên hạ tầng cục bộ: **Ollama** (`qwen3.5:4b` / `qwen2.5` + `nomic-embed-text`) cho Chatbot Khách hàng & Trợ lý MCP Copilot Admin, **MediaPipe Pose Landmarker** chạy cục bộ tại trình duyệt (`/models/pose_landmarker_lite.task` và `/models/wasm`), và **Worker VTON nội bộ (`:4009`, chế độ `ar_mirror` HD 0đ)**.
   - **Thực thi nghiêm ngặt chế độ `LOCAL_AI_ONLY_MODE`:** Toàn bộ gói SDK đám mây trả phí đã được gỡ sạch khỏi `apps/storefront/package.json` và `pnpm-lock.yaml`; mô-đun `decartLiveClient.ts` chuyển cứng về `LOCAL_AI_ONLY_MODE` (`fallbackMode: 'SELF_HOSTED_OFFLINE_HD'`), đảm bảo **0 cuộc gọi API AI trả phí ra bên ngoài**.
2. **Cam kết Tự xóa ảnh thử đồ sau 15 phút (`retentionSeconds = 900`):**
   - Trước khi kích hoạt camera hoặc gửi bất kỳ khung hình nào tới bộ tổng hợp VTON, người dùng **bắt buộc** đi qua cổng `PrivacyConsentGate` và chủ động đánh dấu hộp kiểm đồng ý bảo mật (`privacyConsent = true`).
   - Giao diện hiển thị rõ cơ chế **tắt đèn camera tức thì** sau đếm ngược `3–2–1` (`track.stop()`), xóa siêu dữ liệu EXIF/vị trí và **tự động hủy hoàn toàn ảnh sau 15 phút**.

---

## 2. Hệ thống Design Tokens (`packages/ui-tokens`)

Gói dùng chung `@atelier/ui-tokens` (`version: 3.0.0`) là nguồn chân lý duy nhất (Single Source of Truth) về màu sắc, kiểu chữ, bo góc, bóng đổ, đường cong chuyển động và hiệu ứng telemetry cho cả hai cổng.

**Cấu trúc tệp nguồn trong `packages/ui-tokens/src/`:**
- `index.ts` (110 dòng): Xuất các hằng số TypeScript `ATELIER_COLORS`, `ATELIER_SEMANTIC_COLORS`, `ATELIER_TYPOGRAPHY`, `ATELIER_MOTION`, `ATELIER_OCCASION_THEMES`, `ATELIER_TOKENS`.
- `tokens.css` (171 dòng): Khai báo CSS custom properties trong `:root`, 5 `@keyframes` editorial (`shimmer`, `btnsheen`, `pulse`, `drip`, `drift`), lớp `.atelier-shimmer-text` và quy tắc `@media (prefers-reduced-motion: reduce)`.
- `theme.css` (37 dòng): Cầu nối Tailwind CSS v4 `@theme` và `@theme inline` ánh xạ trực tiếp sang các lớp tiện ích (`bg-ivory`, `text-gold`, `font-serif`, `ease-atelier`, `shadow-atelier-gold`…).
- `editorial.css` (286 dòng): Primitives cho Storefront (`.eyebrow`, `.h2`, `.ch`, `.word`, `.shimmer`, `.btn`, `.btn--gold`, `.btn--line`, `.letterbox`) và cơ chế đóng băng CSS khi `body[data-camera-active="true"]`.
- `live-telemetry-motion.css` (530 dòng): Hệ biến `--telemetry-*` hỗ trợ Light/Dark, 16 `@keyframes` chạy 60 FPS trên GPU compositor, các lớp `.telemetry-*` và luật tự động tạm dừng GPU toàn cục.

### 2.1. Bảng màu chuẩn Quiet Luxury (Storefront Light & Semantic Tokens)

#### A. 10 Mã màu cốt lõi (`ATELIER_COLORS` / `tokens.css`)

| Tên Token (TS) | Biến CSS (`:root`) | Biến Tailwind v4 (`@theme`) | Mã Hex | Vai trò & Ngữ cảnh sử dụng |
| :--- | :--- | :--- | :---: | :--- |
| `ivory` | `--ivory` | `--color-ivory` | `#FBF7EF` | Nền trang chính Storefront (`--surface-page`), chữ sáng trên nền Cocoa |
| `cream` | `--cream` | `--color-cream` | `#F4EBDA` | Bề mặt thẻ nâng (`--surface-elevated`), nền khung ảnh 3:4 & skeleton |
| `champagne` | `--champagne` | `--color-champagne` | `#EBD9B4` | Nền viền nhấn ấm, thanh track progress light, thẻ thông tin phụ |
| `gold` | `--gold` | `--color-gold` | `#B08A4A` | Vàng đồng thương hiệu: viền nhấn, biểu tượng, điểm nhấn trạng thái active |
| `goldHi` | `--gold-hi` | `--color-gold-hi` | `#EBCF8F` | Vàng champagne sáng: chữ nổi trên nền tối Cocoa, eyebrow nền tối, shimmer |
| `goldDeep` | `--gold-deep` | `--color-gold-deep` | `#8A672C` | Vàng đồng trầm (đạt tương phản cao trên nền kem): eyebrow nền sáng, hover border |
| `cocoa` | `--cocoa` | `--color-cocoa` | `#1C1410` | Nền tối sân khấu (`--surface-dark`: Hero, Rack 3D, Finale, Footer, nút primary) |
| `cocoa2` | `--cocoa-2` | `--color-cocoa-2` | `#2A1E17` | Bề mặt tối nâng (`--surface-dark-elevated`), thẻ kính mờ nền tối |
| `ink` | `--ink` | `--color-ink` | `#2B2019` | Màu chữ thân bài chính trên nền sáng Ivory/Cream |
| `muted` | `--muted` | `--color-muted` | `#7A6A5B` | Chữ mô tả phụ, nhãn siêu dữ liệu, placeholder, thông số phụ |

#### B. Semantic Tokens (Trạng thái tồn kho, AI HITL, Bề mặt & Độ sâu)

| Nhóm | Biến CSS | Giá trị | Ý nghĩa nghiệp vụ |
| :--- | :--- | :--- | :--- |
| **Tồn kho — Còn hàng** | `--status-in-stock` / `--status-in-stock-bg` | `#2F5D46` / `rgba(47, 93, 70, 0.12)` | SKU sẵn kho đủ size, giao ngay |
| **Tồn kho — Sắp hết** | `--status-low-stock` / `--status-low-stock-bg` | `#B87424` / `rgba(184, 116, 36, 0.14)` | Cảnh báo tồn kho thấp, giữ chỗ khẩn |
| **Tồn kho — Hết hàng** | `--status-out-of-stock` / `--status-out-of-stock-bg` | `#9A3B3B` / `rgba(154, 59, 59, 0.12)` | Tạm hết size / cảnh báo lỗi chặn |
| **AI Human-in-the-Loop** | `--status-ai-draft` / `--status-ai-draft-bg` | `#8A672C` / `rgba(176, 138, 74, 0.16)` | Bản nháp do AI đề xuất (`NHAP_AI`) chờ con người phê duyệt |
| **Bề mặt kính mờ** | `--surface-glass-dark` / `--surface-glass-ivory` | `rgba(36, 26, 20, 0.56)` / `rgba(251, 247, 239, 0.86)` | Header dính, thẻ kính Sào đồ 3D, thanh nổi |
| **Viền vàng đồng** | `--border-gold-subtle` / `--border-gold` / `--border-gold-hi` | `rgba(176,138,74,0.22)` / `0.42` / `rgba(235,207,143,0.48)` | Phân cấp độ rõ của khung thẻ, bảng và trạng thái focus |
| **Độ nâng & Bóng đổ** | `--shadow-gold` / `--shadow-card` / `--shadow-drawer` | `0 10px 40px -12px rgba(176,138,74,0.7)` / `0 30px 80px -30px rgba(0,0,0,0.6)` / `-30px 0 80px -20px rgba(0,0,0,0.45)` | Nút vàng kim loại, thẻ nổi 3D và ngăn kéo slide-over |
| **Bo góc chuẩn** | `--radius-arch` / `--radius-card` / `--radius-control` / `--radius-pill` | `999px 999px 24px 24px` / `22px` / `14px` / `999px` | Khung vòm editorial, thẻ nội dung, ô nhập liệu và nút/badge dạng viên thuốc |

### 2.2. Bảng màu 2 chế độ Admin Portal (`--adm-*`)

Admin Portal (`apps/admin-portal/src/app/globals.css`) kế thừa bảng màu Quiet Luxury và bổ sung bộ biến ngữ nghĩa `--adm-*` hỗ trợ chuyển đổi tức thì giữa **Kem Atelier Light** (mặc định) và **Espresso Dark** (kích hoạt bằng lớp `.atelier-admin-dark`, lưu trữ bền vững tại `localStorage['atelier_admin_theme']`):

| Biến ngữ nghĩa | Kem Atelier Light (`:root` — Mặc định) | Espresso Dark (`.atelier-admin-dark`) | Thành phần áp dụng |
| :--- | :---: | :---: | :--- |
| `--adm-sidebar-bg` | `#16100C` *(cố định Espresso)* | `#16100C` *(cố định Espresso)* | Thanh điều hướng trái cố định (Desktop & Mobile) |
| `--adm-sidebar-border` | `rgba(176, 138, 74, 0.2)` | `rgba(176, 138, 74, 0.2)` | Đường phân cách sidebar và danh mục nhóm |
| `--adm-canvas` | `#F7F1E6` | `#110C09` | Nền không gian làm việc chính (`body`) |
| `--adm-surface` | `#FFFDF9` | `#1A130E` | Nền thẻ KPI, bảng dữ liệu, hộp thoại, ô chọn |
| `--adm-surface-subtle` | `#FBF7EF` | `#231912` | Nền thanh phân trang `PaginationBar`, header phụ, vùng lọc |
| `--adm-topbar-bg` | `rgba(255, 253, 249, 0.92)` | `rgba(22, 16, 12, 0.92)` | Thanh lệnh dính đầu trang (`64px`) |
| `--adm-border` | `rgba(176, 138, 74, 0.24)` | `rgba(235, 207, 143, 0.16)` | Đường viền bảng, thẻ và dải phân cách |
| `--adm-border-strong` | `rgba(176, 138, 74, 0.45)` | `rgba(235, 207, 143, 0.34)` | Đường viền nút điều khiển, dropdown phân trang |
| `--adm-text` | `#1C1410` | `#FBF7EF` | Tiêu đề, giá trị KPI, văn bản chính trong bảng |
| `--adm-text-muted` | `#7A6A5B` | `#C2B3A3` | Phụ đề, nhãn cột, thông số phụ |

Ngoài ra, tệp `packages/ui-tokens/src/live-telemetry-motion.css` đồng bộ bộ biến quang học `--telemetry-*` theo cả hai chế độ (`:root` và `.atelier-admin-dark, [data-theme='dark']`): tia vàng `--telemetry-gold-bright` (`#b08a4a` ↔ `#f3d299`), ngọc lục bảo `--telemetry-emerald-comet` (`#059669` ↔ `#34d399`), cảnh báo đỏ `--telemetry-crimson-alert` (`#dc2626` ↔ `#f87171`), hổ phách `--telemetry-amber-pulse` (`#d97706` ↔ `#fbbf24`).

### 2.3. 6 Chủ đề Lookbook theo Dịp (`ATELIER_OCCASION_THEMES`)

Định nghĩa chính xác tại `packages/ui-tokens/src/index.ts` và được phân khu `#occasion` (`OccasionShowcase.tsx`) chuyển màu mượt trong `0.8s var(--ease)`:

| STT | Khóa (`key`) | Tên hiển thị (`name`) | Nền (`themeBg`) | Chữ (`themeInk`) | Nhấn (`themeAccent`) | Chế độ tối (`isDark`) |
| :-: | :--- | :--- | :---: | :---: | :---: | :---: |
| 1 | `office` | Công sở thanh lịch | `#F4EBDA` | `#2B2019` | `#8A672C` | `false` |
| 2 | `evening` | Tiệc tối & Sự kiện | `#1C1410` | `#FBF7EF` | `#EBCF8F` | `true` |
| 3 | `weekend` | Dạo phố cuối tuần | `#ECEEEB` | `#24302C` | `#5C736B` | `false` |
| 4 | `resort` | Du lịch & Resort | `#F7EFE3` | `#4A3525` | `#B57D4C` | `false` |
| 5 | `ceremony` | Cưới & Áo dài | `#FAF6F0` | `#3A2622` | `#B08A4A` | `false` |
| 6 | `minimal` | Tối giản & Quà tặng | `#F5ECE9` | `#3F2B28` | `#A36B63` | `false` |

### 2.4. Hệ thống Typography Việt hóa NFC & Thang chữ / Khoảng cách

#### A. 3 Họ phông chữ chuẩn (`next/font/google`, `subsets: ['latin', 'vietnamese']`, `display: 'swap'`)

| Họ phông chữ | Biến CSS (`next/font`) | Biến ngữ nghĩa | Độ đậm tải trên Storefront | Độ đậm tải trên Admin Portal | Vai trò |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Cormorant Garamond** | `--font-cormorant` | `--serif` / `.font-editorial` | `300, 400, 500, 600` (`normal`, `italic`) | `300, 400, 500, 600, 700` (`normal`, `italic`) | Tiêu đề Hero, tên phân khu `.h2`, tên thiết kế, lời trích dẫn, wordmark |
| **Be Vietnam Pro** | `--font-be-vietnam-pro` | `--sans` | `300, 400, 500` | `300, 400, 500, 600, 700` | Toàn bộ nội dung đọc, điều hướng, nút CTA, biểu mẫu, bảng ERP & số liệu |
| **Dancing Script** | `--font-dancing-script` | `--cursive` / `--script` / `.font-script` | `500, 600` | `400, 500, 600, 700` | Điểm nhấn chữ ký nghệ thuật, thiệp gói quà & nhãn tạp chí |

#### B. Quy chuẩn chuẩn hóa tiếng Việt NFC (`Unicode NFC`)

Với các tiêu đề tách từng ký tự để chạy hiệu ứng phát sáng ánh vàng (`SplitShimmerText.tsx`, `DynamicHeroStage.tsx`) và thông báo nổi (`AtelierToastProvider.tsx`), mọi chuỗi tiếng Việt **bắt buộc** chạy qua `.normalize('NFC')` trước khi tách cụm ký tự bằng `Intl.Segmenter('vi', { granularity: 'grapheme' })`. Cơ chế này đảm bảo các tổ hợp dấu tiếng Việt phức tạp (như `ệ`, `ưỡ`, `ẫ`, `ở`) không bao giờ bị gãy thành ký tự gốc + dấu rời khi bọc trong `<span className="ch">`.

#### C. Thang chữ (Type Scale) & Khoảng cách chuẩn

| Bậc chữ / Thành phần | Lớp CSS | Phông chữ | Kích thước (`clamp` / cố định) | Chiều cao dòng (`line-height`) | Tracking (`letter-spacing`) |
| :--- | :--- | :--- | :--- | :---: | :---: |
| **Wordmark Finale khổng lồ** | `.finale__word` | `--serif` (`300`) | `clamp(72px, 18vw, 310px)` | `1.08` | `-0.02em` |
| **Tiêu đề Hero (H1)** | `.hero__title` | `--serif` (`300`) | `clamp(42px, 7.2vw, 108px)` | `1.05` | `-0.02em` |
| **Tiêu đề Dịp mặc** | `.occ__word` | `--serif` (`300 italic`) | `clamp(54px, 5.8vw, 90px)` | `1.04` | `-0.015em` |
| **Tiêu đề phân khu (H2)** | `.h2` | `--serif` (`300`) | `clamp(40px, 6vw, 88px)` | `0.98` | `-0.01em` |
| **Dẫn nhập Finale** | `.finale__lead` | `--serif` (`300`) | `clamp(30px, 3.6vw, 54px)` | `1.08` | bình thường |
| **Tên thiết kế Sào 3D** | `.rack__name` | `--serif` (`400`) | `34px` (`text-wrap: balance`) | `1.05` | bình thường |
| **Đoạn mở đầu Hero** | `.hero__lead` | `--sans` (`300`) | `clamp(15px, 1.3vw, 18px)` | `1.6` | bình thường |
| **Nội dung thân bài** | `body` | `--sans` (`300`) | `16px` | `1.6` | bình thường |
| **Nút hành động Editorial** | `.btn` | `--sans` (`400 uppercase`) | `13px` (`padding: 15px 28px`) | `1` | `0.14em` |
| **Nhãn đầu mục (Eyebrow)** | `.eyebrow` / `.atelier-eyebrow` / `.ledger-eyebrow` | `--sans` (`500 uppercase`) | `11px` (`0.6875rem`) | `1.2` | `0.24em – 0.32em` |
| **Số liệu bảng & giá tiền** | `.adm-tabular` / `tabular-nums` | `--sans` / `font-mono` | `11px – 14px` | `1.4` | cân bằng cột số |

**Nhịp khoảng cách & Khung lưới (Spacing & Grid):**
- Lề ngang thích ứng toàn trang Storefront: `clamp(16px, 4vw, 64px)` (Header `clamp(16px, 4vw, 48px)`, phân khu Editorial `clamp(16px, 5vw, 72px)`).
- Chiều rộng tối đa nội dung bên trong: `max-w-7xl` (`1280px`) đến `max-w-[1400px]` cho Studio Phối đồ & Bộ sưu tập.
- Lưới sản phẩm chuẩn: `grid gap-6 sm:grid-cols-2 lg:grid-cols-4` (1 cột mobile → 2 cột tablet → 4 cột desktop).
- Khoảng đệm Admin Command Shell: Sidebar cố định `256px` (thu gọn `74px`), Topbar `min-h-[64px]`, khoảng cách thẻ bảng `px-4 py-3`.

---

## 3. Kiến trúc Thông tin & Sitemap 2 Cổng v9.0

### 3.1. Sitemap Storefront (`apps/storefront` — `:3000`, 22 Tuyến Khách Hàng)

Sơ đồ dưới đây phản ánh chính xác 100% cây định tuyến đang hiện hữu trong `apps/storefront/src/app/`:

```mermaid
flowchart TD
    ROOT["Storefront :3000\nRootLayout · SiteHeader · Overlays"] --> HOME["/ Trang chủ Editorial 7 phân khu"]
    ROOT --> DISCOVER["Nhóm Khám phá & Danh mục"]
    ROOT --> STUDIO["Nhóm AI & Phối đồ"]
    ROOT --> COMMERCE["Nhóm Mua sắm & Đơn hàng"]
    ROOT --> ACCOUNT["Nhóm Tài khoản & Xác thực"]
    ROOT --> SYS["Tuyến Hệ thống & SEO"]

    DISCOVER --> COL["/bo-suu-tap/[[...slug]]\nBộ sưu tập & Lọc đa chiều"]
    DISCOVER --> PRD_LIST["/san-pham\nDanh sách sản phẩm"]
    DISCOVER --> PRD_PDP["/san-pham/[slug]\nChi tiết sản phẩm PDP"]
    DISCOVER --> BRAND["/thuong-hieu/[brandSlug]\nTrang thương hiệu"]
    DISCOVER --> BRAND_LINE["/thuong-hieu/[brandSlug]/[lineSlug]\nDòng sản phẩm chuyên biệt"]
    DISCOVER --> PROMO["/khuyen-mai\nChiến dịch & Flash Sale"]
    DISCOVER --> PROMO_D["/khuyen-mai/[slug]\nChi tiết chiến dịch"]
    DISCOVER --> EDIT["/cam-hung\nTạp chí Lookbook & Cảm hứng"]
    DISCOVER --> EDIT_D["/cam-hung/[slug]\nBài viết Lookbook mua sắm"]

    STUDIO --> OUTFIT["/phoi-do\nMix & Match Outfit Studio"]
    STUDIO --> TRYON["/thu-do-ai\nPhòng Thử Đồ AI 15 phút"]

    COMMERCE --> CART["/gio-hang\nGiỏ hàng & Giữ chỗ"]
    COMMERCE --> CHECKOUT["/thanh-toan\nThanh toán VietQR / VNPay / MoMo / COD"]
    COMMERCE --> PAY_RES["/thanh-toan/ket-qua\nKết quả giao dịch"]
    COMMERCE --> TRACK["/tra-cuu-don-hang\nTra cứu đơn hàng công khai"]
    COMMERCE --> ORD_D["/don-hang/[code]\nHành trình đơn hàng & Đổi trả"]
    COMMERCE --> RECEIPT["/bien-lai/[token]\nXác thực biên lai điện tử"]

    ACCOUNT --> LOGIN["/dang-nhap\nĐăng nhập"]
    ACCOUNT --> REG["/dang-ky\nĐăng ký thành viên"]
    ACCOUNT --> FORGOT["/quen-mat-khau\nKhôi phục mật khẩu"]
    ACCOUNT --> PROFILE["/tai-khoan\nHồ sơ VIP · Số đo · Loyalty · Đơn · Wishlist"]

    SYS --> REVAL["/api/revalidate\nISR Revalidation"]
    SYS --> SEO["robots.ts · sitemap.ts\nopengraph-image.tsx"]
    SYS --> ERR["error.tsx · global-error.tsx · loading.tsx"]
```

### 3.2. Sitemap Admin Portal (`apps/admin-portal` — `:3001`, 5 Nhóm / 22 Tab RBAC)

Admin Portal vận hành theo mô hình ứng dụng Sổ cái điều hành đơn trang (`apps/admin-portal/src/app/page.tsx` → `AdminLedgerWorkspace.tsx`) kèm `error.tsx`, tổ chức **22 tab nghiệp vụ trong 5 nhóm** định nghĩa tại `apps/admin-portal/src/lib/admin-navigation.ts`:

```mermaid
flowchart TD
    ADM["Admin Portal :3001\nAdminLedgerWorkspace"] --> GUARD["AdminRoleGuard\nChỉ 4 vai trò nội bộ · Chặn HTTP 403"]
    GUARD --> MFA["TwoFactorGate\nEmail OTP / TOTP QR · mfaVerified=true"]
    MFA --> SHELL["Command Shell\nSidebar 5 nhóm · Topbar 64px · MCP Copilot Drawer"]

    SHELL --> G1["1. VẬN HÀNH TRUNG TÂM (5 tab)"]
    SHELL --> G2["2. QUẢN LÝ DANH MỤC & CMS (7 tab)"]
    SHELL --> G3["3. MARKETING & TĂNG TRƯỞNG (4 tab)"]
    SHELL --> G4["4. TRÍ TUỆ NHÂN TẠO · AI HUB (5 tab)"]
    SHELL --> G5["5. PHÂN TÍCH & ĐỐI SOÁT (1 tab)"]

    G1 --> T1["dashboard · /admin/dashboard\nTổng quan hệ thống"]
    G1 --> T2["orders · /admin/orders\nĐơn hàng & Đổi trả"]
    G1 --> T3["payments · /admin/payments\nGiao dịch & Hoàn tiền"]
    G1 --> T4["inventory · /admin/inventory\nTồn kho & Giữ chỗ"]
    G1 --> T5["procurement · /admin/procurement\nThu mua B2B · PO & GRN"]

    G2 --> T6["catalog · /admin/catalog\nSản phẩm SPU/SKU"]
    G2 --> T7["categories · /admin/categories\nDanh mục & Bảng Size"]
    G2 --> T8["media · /admin/media\nThư viện Media & Video"]
    G2 --> T9["hero-stage · /admin/hero-stage\nVideo & Hero Trang chủ (HERO)"]
    G2 --> T10["campaign · /admin/campaign\nNội dung & Lookbook"]
    G2 --> T11["customers · /admin/customers\nKhách hàng & Kiểm duyệt"]
    G2 --> T12["iam · /admin/iam\nNhân sự & IAM"]

    G3 --> T13["campaigns-flash-sale · /admin/campaigns-flash-sale\nChiến dịch & Flash Sale (LIVE)"]
    G3 --> T14["promotions · /admin/promotions\nKhuyến mãi & Voucher (HITL)"]
    G3 --> T15["marketing-automation · /admin/marketing-automation\nRemarketing & Broadcast (6 FLOW)"]
    G3 --> T16["affiliates · /admin/affiliates\nAffiliate KOL & ROAS (ROAS)"]

    G4 --> T17["lookbook · /admin/lookbook\nAI Lookbook Studio (AI)"]
    G4 --> T18["tryon-hub · /admin/tryon-hub\nPhòng Thử Đồ & Tín hiệu (MỚI)"]
    G4 --> T19["rag-kb · /admin/rag-kb\nTri thức AI RAG (RAG)"]
    G4 --> T20["ops · /admin/ops\nAI Ops, Health & DLQ (LLM)"]
    G4 --> T21["chatbot-sessions · /admin/chatbot-sessions\nPhiên Chatbot AI (LIVE)"]

    G5 --> T22["reports · /admin/reports\nPhân tích BI & Đối soát"]
```

### 3.3. Ma trận Hiển thị Tab theo Phân quyền RBAC (`canAccessAdminTab`)

Hàm `canAccessAdminTab(roles, key)` và `getVisibleAdminNavGroups(roles)` ẩn hoàn toàn các tab/nhóm không thuộc thẩm quyền ngay trên Sidebar, kết hợp kiểm tra quyền hạt mịn (`Permission.*`) ở BFF:

| Nhóm điều hướng | Tab (`AdminTabKey`) | Badge | `SUPER_ADMIN` | `WAREHOUSE_MANAGER` | `ORDER_STAFF` | `CATALOG_AI_OPERATOR` | Điều kiện `Permission` bổ sung |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Vận hành trung tâm** | `dashboard` | — | Có | Có | Có | Có | Mọi vai trò Admin nội bộ |
| | `orders` | — | Có | — | Có | — | `ORDER_READ` |
| | `payments` | — | Có | — | Có | — | `ORDER_READ` / `ORDER_REFUND_APPROVE` / `EINVOICE_READ` |
| | `inventory` | — | Có | Có | Có | — | `INVENTORY_STOCK_READ` |
| | `procurement` | — | Có | Có | — | — | `INVENTORY_PO_READ` |
| **Danh mục & CMS** | `catalog` | — | Có | *Theo quyền* | *Theo quyền* | Có | `CATALOG_PRODUCT_READ` hoặc `CATALOG_PRODUCT_WRITE` |
| | `categories` | — | Có | — | — | Có | Vai trò `SUPER_ADMIN` / `CATALOG_AI_OPERATOR` |
| | `media` | — | Có | *Theo quyền* | *Theo quyền* | Có | `CATALOG_MEDIA_PROCESS` hoặc `CATALOG_PRODUCT_WRITE` |
| | `hero-stage` | `HERO` (`gold`) | Có | *Theo quyền* | *Theo quyền* | Có | Hoặc `MARKETING_CAMPAIGN_MANAGE` |
| | `campaign` | — | Có | — | — | Có | Vai trò `SUPER_ADMIN` / `CATALOG_AI_OPERATOR` |
| | `customers` | — | Có | — | Có | Có | Vai trò nội bộ tương ứng |
| | `iam` | — | Có | *Theo quyền* | *Theo quyền* | *Theo quyền* | `ADMIN_RBAC_MANAGE` hoặc `ADMIN_AUDIT_READ` |
| **Marketing** | `campaigns-flash-sale` | `LIVE` (`rose`) | Có | *Theo quyền* | *Theo quyền* | *Theo quyền* | `MARKETING_CAMPAIGN_MANAGE` |
| | `promotions` | `HITL` (`gold`) | Có | *Theo quyền* | *Theo quyền* | *Theo quyền* | `MARKETING_CAMPAIGN_MANAGE` |
| | `marketing-automation` | `6 FLOW` (`emerald`) | Có | *Theo quyền* | *Theo quyền* | *Theo quyền* | `MARKETING_CAMPAIGN_MANAGE` |
| | `affiliates` | `ROAS` (`gold`) | Có | *Theo quyền* | *Theo quyền* | *Theo quyền* | `MARKETING_CAMPAIGN_MANAGE` |
| **AI Hub** | `lookbook` | `AI` (`gold`) | Có | — | — | Có | Bắt buộc kèm `CATALOG_PRODUCT_WRITE` |
| | `tryon-hub` | `MỚI` (`emerald`) | Có | Có | — | Có | Giám sát VTON & tự hủy 15 phút |
| | `rag-kb` | `RAG` (`emerald`) | Có | — | — | Có | Bắt buộc kèm `CATALOG_PRODUCT_WRITE` & `CATALOG_AI_APPROVE` |
| | `ops` | `LLM` (`gold`) | Có | Có | — | — | Giám sát 11 Microservices, Ollama & DLQ |
| | `chatbot-sessions` | `LIVE` (`emerald`) | Có | *Theo quyền* | *Theo quyền* | *Theo quyền* | `CHATBOT_SESSION_READ` |
| **Phân tích** | `reports` | — | Có | Có | Có | Có | Ẩn cột giá vốn COGS/lãi gộp ở Layer 5 nếu thiếu quyền |

---

## 4. Wireframe Cấu Trúc & Luồng Màn Hình Trọng Tâm

### 4.1. Trang chủ Editorial 7 Phân Khu (`apps/storefront/src/app/page.tsx`)

Trang chủ Storefront kết hợp thanh điều hướng thích ứng nền (`SiteHeader`: tự chuyển giữa chế độ trong suốt nền tối `.nav` và kính mờ kem `.nav.is-light` theo thuộc tính `data-nav-theme="dark|light"` của phân khu đang cuộn qua, kèm chỉ báo tiến trình 6 chặng `01/06 → 06/06`), lớp màn mở đầu `IntroCurtain` (có nút bỏ qua `.intro__skip`), dải lối tắt `CategoryQuickShopStrip` + kệ gợi ý cá nhân hóa `PersonalizedRecommendationsShelf`, và **7 phân khu Editorial chủ đạo**:

```text
+======================================================================================+
| [AnnouncementBar]                                                                    |
| [SiteHeader (.nav / .nav.is-light)]  TryVibe | 01 BST · 02 Dịp · 03 Phối · 04 Mùa... |
|                                      [Tìm kiếm] [Thử đồ AI] [Tài khoản] [Giỏ hàng]   |
+======================================================================================+
| PHÂN KHU 1: #top — DynamicHeroStage (100svh · nền Cocoa #1C1410 · data-nav-theme=dark)|
|  +--------------------------------------------------------------------------------+  |
|  | Video nền WebM/MP4 + Poster LCP (fetchPriority="high") + Ken Burns + Hotspots  |  |
|  | [Eyebrow]  [Tiêu đề H1 .hero__title Cormorant NFC]      [Live Cue Card góc phải]|  |
|  | [Lead copy]  [CTA Chính .btn--gold] [Thử đồ dòng BST]   [Lookbook Tour Pill]   |  |
|  +--------------------------------------------------------------------------------+  |
+--------------------------------------------------------------------------------------+
| [CategoryQuickShopStrip]  Danh mục nhanh + Số lượng SKU + Đếm ngược Flash Sale      |
| [PersonalizedRecommendationsShelf]  Kệ gợi ý 4 sản phẩm (3:4 Lookbook)              |
+--------------------------------------------------------------------------------------+
| PHÂN KHU 2: #rack — ClothingRack3D (100svh · nền Cocoa #1C1410 · WebGL R3F / 2D)    |
|  +-----------------------------------------+  +-----------------------------------+  |
|  |   Sân khấu Sào đồ 3D (RackCanvasR3F)    |  | Thẻ kính mờ (.rack__card)         |  |
|  |   Vật lý con lắc lò xo (springPendulum) |  | 01 / NN  [Lật mặt sau]            |  |
|  |   Tự hạ cấp FlatRackFallback (LOW/noGL) |  | Tên sản phẩm · Chất liệu          |  |
|  |                                         |  | [Swatch màu] [XS S M L XL] Giá    |  |
|  |                                         |  | [Thêm giỏ] [Ướm thử AI]           |  |
|  +-----------------------------------------+  +-----------------------------------+  |
+--------------------------------------------------------------------------------------+
| PHÂN KHU 3: #occasion — OccasionShowcase (100svh · Đổi màu theo 6 Occasion Themes)  |
|  +---------------------------------+  +-------------------------------------------+  |
|  | Nhãn dịp (EVENING COUTURE...)   |  | Khung Lookbook chính + Kính lúp soi vải   |  |
|  | Tiêu đề .occ__word (NFC shimmer)|  | (CircularFabricLens)                      |  |
|  | 4 thẻ set 3:4 (.occ__setimg)    |  | [Thử đồ AI set này] [Xem bộ sưu tập]      |  |
|  +---------------------------------+  +-------------------------------------------+  |
+--------------------------------------------------------------------------------------+
| PHÂN KHU 4: #build — AI Studio: HomeOutfitStudioBridge (nền Ivory/Cream · light)    |
|  +--------------------------------------------------------------------------------+  |
|  | OutfitStudio (Mix & Match chọn Áo + Quần/Váy + Phụ kiện + Hộp quà + Chia sẻ)   |  |
|  +--------------------------------------------------------------------------------+  |
|  | LiveSizeAdvisor + AnatomicalFitVisualizer (Chiều cao, cân nặng, 3 vòng, độ ôm) |  |
|  +--------------------------------------------------------------------------------+  |
+--------------------------------------------------------------------------------------+
| PHÂN KHU 5: #seasons — SeasonLookbookTrack / SeasonalFlagshipVitrine (100svh · light)|
|  | Hành trình 6 Mùa Lookbook · Swatch Popover · Hotspot sản phẩm · Thử đồ cả set  |  |
+--------------------------------------------------------------------------------------+
| PHÂN KHU 6: #atelier — AtelierCraftJourney (nền Cocoa #1C1410 · dark)                |
|  | Flash Sale Countdown · Thiết kế bán chạy · 4 Cam kết dịch vụ TryVibe           |  |
+--------------------------------------------------------------------------------------+
| PHÂN KHU 7: #contact — FinaleShowcase & CustomerFooter (nền Cocoa #1C1410 · dark)    |
|  | 3 cột Trích dẫn khách hàng (.voices__list) · 3 Trụ cột (15 phút / 2 chế độ / QR)| |
|  | Wordmark phát sáng khổng lồ (.finale__word theo tọa độ con trỏ --mx, --my)      |  |
|  | CustomerFooter 4 cột: Thương hiệu · Khám phá · CSKH · Newsletter · Perf Toggle |  |
+======================================================================================+
| Lớp phủ toàn cục (StorefrontShellOverlays): QuickBagDrawer · VirtualTryOnModal ·     |
| FloatingTryOnPiP · StorefrontChatDrawer (Ẩn FAB tại /dang-nhap, /thanh-toan...)      |
+======================================================================================+
```

| Phân khu | ID neo | Thành phần chính | Chủ đề nền | Điểm kiểm soát UX trọng yếu |
| :-: | :--- | :--- | :---: | :--- |
| **1** | `#top` | `DynamicHeroStage` | Tối (`#1C1410`) | Ảnh poster `fetchPriority="high"` tối ưu LCP, nguồn `video/webm` + `video/mp4`, tiêu đề NFC, live preview theo chiến dịch |
| **2** | `#rack` | `ClothingRack3D` | Tối (`#1C1410`) | WebGL R3F tải động `ssr: false`, bọc `RackWebGLErrorBoundary`, tự chuyển `FlatRackFallback` trên GPU yếu hoặc máy không hỗ trợ WebGL |
| **3** | `#occasion` | `OccasionShowcase` | Động (6 dịp) | Chuyển mượt 6 bảng màu `ATELIER_OCCASION_THEMES`, kính soi thớ vải `CircularFabricLens`, nút mở nhanh VTON |
| **4** | `#build` | `HomeOutfitStudioBridge` | Sáng (`#FBF7EF`) | Ghép bộ Mix & Match kèm hộp quà, tư vấn size trung thực bằng `AnatomicalFitVisualizer` |
| **5** | `#seasons` | `SeasonLookbookTrack` | Sáng (`#FBF7EF`) | Trình diễn 6 mùa Lookbook (`SeasonalFlagshipVitrine`), popover chọn màu và nút thử cả set |
| **6** | `#atelier` | `AtelierCraftJourney` | Tối (`#1C1410`) | Ưu đãi Flash Sale, top sản phẩm bán chạy, 4 cam kết dịch vụ (XS–XL sẵn kho, AI riêng tư 15 phút, Freeship ≥ 2tr & COD, Đổi size 14 ngày) |
| **7** | `#contact` | `FinaleShowcase` + `CustomerFooter` | Tối (`#1C1410`) | Chữ khổng lồ chiếu sáng theo con trỏ (tự tắt ở `LOW` tier / `cameraActive`), Footer 4 cột & nút chuyển chế độ hiệu năng `PerformanceTierToggle` |

### 4.2. Lưới sản phẩm Lookbook tỷ lệ `3:4` (`CollectionCatalogClient.tsx` & `BrandProductLineClient.tsx`)

Áp dụng thống nhất trên trang `/bo-suu-tap/[[...slug]]`, `/san-pham` và `/thuong-hieu/[brandSlug]/[lineSlug]`:

```text
+--------------------------------------------------------------------------------------+
| Thanh lọc & Tìm kiếm (Sticky / Panel Kem #F4EBDA):                                   |
| [Ô tìm kiếm] [Danh mục] [Thương hiệu/Dòng] [Nhóm màu] [Size XS-XXL] [Size của tôi]   |
| [Sắp xếp: Nổi bật | Bán chạy | Mới nhất | Đánh giá | Giá tăng | Giá giảm]            |
+--------------------------------------------------------------------------------------+
| Lưới 4 cột Desktop (grid gap-6 sm:grid-cols-2 lg:grid-cols-4)                        |
|  +-----------------+  +-----------------+  +-----------------+  +-----------------+  |
|  | aspect-[3/4]    |  | aspect-[3/4]    |  | aspect-[3/4]    |  | aspect-[3/4]    |  |
|  | bg-[#F4EBDA]    |  | bg-[#F4EBDA]    |  | bg-[#F4EBDA]    |  | bg-[#F4EBDA]    |  |
|  | lookbookUrl     |  | lookbookUrl     |  | lookbookUrl     |  | lookbookUrl     |  |
|  | hover:          |  | hover:          |  | hover:          |  | hover:          |  |
|  | scale-[1.06]    |  | scale-[1.06]    |  | scale-[1.06]    |  | scale-[1.06]    |  |
|  | [Badge Flash]   |  | [Wishlist ♥]    |  | [Kéo vào Gương] |  | [Hết size mờ]   |  |
|  +-----------------+  +-----------------+  +-----------------+  +-----------------+  |
|  | Danh mục · Màu  |  | Danh mục · Màu  |  | Danh mục · Màu  |  | Danh mục · Màu  |  |
|  | Tên thiết kế    |  | Tên thiết kế    |  | Tên thiết kế    |  | Tên thiết kế    |  |
|  | Giá (tabular)   |  | Giá Flash Sale  |  | Giá (tabular)   |  | Giá (tabular)   |  |
|  | [Thêm nhanh]    |  | [Thêm nhanh]    |  | [Thêm nhanh]    |  | [Thêm nhanh]    |  |
|  +-----------------+  +-----------------+  +-----------------+  +-----------------+  |
+--------------------------------------------------------------------------------------+
| [PaginationBar]  Hiển thị 1–12 / tổng 48 thiết kế  [12 / trang v]  [← Trước 1 2 3 4 Sau →] |
+--------------------------------------------------------------------------------------+
```

**Bất biến thiết kế bắt buộc trên thẻ sản phẩm:**
- **Khung ảnh cố định tỷ lệ `3:4`:** `<div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">` kèm trạng thái tải `.atelier-skeleton aspect-[3/4]` đảm bảo `CLS < 0.05`.
- **Giữ nguyên `lookbookUrl` & hover zoom mượt:** Luôn hiển thị ảnh người mẫu `lookbookUrl` từ `getPrimaryVariantImage(product, 0)` (không tráo sang ảnh `flatUrl` gây giật ngữ cảnh) cùng hiệu ứng `object-cover transition-transform duration-700 ease-out group-hover:scale-[1.06]` (chỉ crossfade sang ảnh thứ 2 trong `lookbookGalleryUrls` khi biến thể có ảnh lookbook góc phụ).
- **Đồng bộ hồ sơ vóc dáng:** Nút lọc nhanh "Size của tôi" (`XS–XL`) đọc/ghi `atelier_body_profile_v1` và phát sự kiện `atelier:body-profile-updated` giúp đồng bộ giữa Catalog, PDP và Live Size Advisor.
- **Kéo-thả thử đồ nhanh:** Hỗ trợ `attachTryVibeGarmentDragData` để khách hàng kéo trực tiếp thẻ sản phẩm vào cửa sổ Gương thử đồ nổi `FloatingTryOnPiP`.

### 4.3. Trang Chi tiết Sản phẩm (PDP), Tư vấn Size & Phòng Thử Đồ Ảo AI

#### A. Cấu trúc màn hình PDP (`/san-pham/[slug]` — `ProductDetailClient.tsx`)

```text
+======================================================================================+
| Breadcrumb (Trang chủ > Bộ sưu tập > Danh mục > Tên SP) + ProductStickySubNav        |
+======================================================================================+
| CỘT TRÁI (Gallery 3:4 Lookbook / Flat-Lay)  | CỘT PHẢI (Thông tin & Mua sắm)         |
| +-----------------------------------------+ | Thương hiệu · Mã SKU · Rating sao thật |
| | Ảnh chính aspect-[3/4] (bg-[#F4EBDA])   | | Tên sản phẩm (Cormorant Garamond)      |
| | [Nút phóng to / chuyển góc chụp]        | | Giá bán (tabular-nums) + Flash Sale    |
| | Dải ảnh thu nhỏ Lookbook & Flat-Lay     | | Chọn màu sắc (Swatch tròn)             |
| +-----------------------------------------+ | Chọn kích cỡ XS · S · M · L · XL       |
|                                             |   Badge tồn kho thật (--status-*-stock)|
|                                             | [Nút Mở Tư vấn Size · LiveSizeAdvisor] |
|                                             | [Ướm thử trên dáng thật · Phòng AI]    |
|                                             | [Thêm vào giỏ hàng] [Lưu yêu thích ♥]  |
|                                             | Thành phần vải · Chính sách đổi 14 ngày|
+---------------------------------------------+----------------------------------------+
| KHỐI TƯ VẤN SIZE THẬT (AnatomicalFitVisualizer):                                     |
| Nhập Chiều cao / Cân nặng / 3 vòng tùy chọn + Độ ôm (Ôm / Chuẩn / Thoải mái)         |
| → Gợi ý size theo rập thật từ API (0% chỉ số "95% hợp với bạn" giả mạo)              |
+--------------------------------------------------------------------------------------+
| KHỐI ĐÁNH GIÁ XÁC THỰC & PHÂN TÍCH ĐỘ VỪA VẶN:                                       |
| - LiveStreamProgressBar: Phản hồi thực tế (Hơi chật / Chuẩn size / Hơi rộng)         |
| - LiveStackedHealthBar: Phân bổ cảm xúc NLP (Tích cực / Trung lập / Tiêu cực)        |
| - Danh sách nhận xét có ảnh + PaginationBar (usePagination)                          |
+--------------------------------------------------------------------------------------+
| Kệ gợi ý cá nhân hóa (PersonalizedRecommendationsShelf) + JSON-LD SEO Schema         |
+======================================================================================+
```

#### B. Luồng Phòng Thử Đồ Ảo AI & Cổng Bảo Mật 15 Phút (`/thu-do-ai` & `VirtualTryOnModal.tsx`)

```mermaid
flowchart LR
    START["Kích hoạt Thử đồ AI\nPDP / Catalog / Rack 3D / /thu-do-ai"] --> GATE["PrivacyConsentGate\nKhóa cổng bảo mật"]
    GATE --> CHK{"Đã tick đồng ý?\nprivacyConsent = true"}
    CHK -- "Chưa tick" --> BLOCK["Khóa nút Bật Camera & Tải ảnh\nNhắc cam kết tự xóa 15 phút"]
    CHK -- "Đã đồng ý" --> MODE["Chọn phương thức đầu vào"]

    MODE --> CAM["Gương Camera Thông Minh\nSmartMirrorCamera · 768x1024 (3:4)"]
    MODE --> UP["Tải Ảnh Của Bạn\nPhotoUploadGate"]
    MODE --> MDL["Dáng Mẫu Thử Nhanh\nquickModels.ts"]

    CAM --> GPU["useCameraGpuGuard(true)\nbody[data-camera-active=true]\nĐóng băng WebGL & Canvas nền"]
    GPU --> MP["MediaPipe Pose cục bộ\n/models/pose_landmarker_lite.task\nKiểm tra sáng / nét / nghiêng vai"]
    MP --> COUNT["Đếm ngược 3-2-1\nChụp 1 khung hình · track.stop() tức thì"]

    COUNT --> SYNTH["Xử lý Local AI 0đ\nWorker VTON :4009 (ar_mirror HD)\nXóa EXIF · TTL cứng 900s (15 phút)"]
    UP --> SYNTH
    MDL --> SYNTH

    SYNTH --> RES["So sánh BeforeAfterSlider\nChọn size XS-XL · Thêm vào giỏ hàng"]
    SYNTH --> TTL["Hết 15 phút (900s)\nTự động hủy ảnh 2 lớp & báo người dùng"]
```

**Các chuẩn UX bảo mật bắt buộc trong `PrivacyConsentGate.tsx` và `SmartMirrorCamera.tsx`:**
- **Cổng đồng ý tường minh (`privacyConsent = true`):** `tryOnSynthesisClient.ts` kiểm tra chặt `if (!privacyConsent)` trước khi thực hiện bất kỳ lời gọi mạng nào; hộp kiểm (`data-testid="tryon-privacy-consent-checkbox"`) và nút xác nhận (`data-testid="tryon-privacy-accept-btn"`) mặc định ở trạng thái khóa (`disabled={!accepted}`).
- **Kiểm định chất lượng khung hình theo thời gian thực (`160×214` probe):** Tự động hướng dẫn khách bằng tiếng Việt tự nhiên nếu tối (`MIN_LUMINANCE = 45`), mờ (`MIN_LAPLACIAN_VARIANCE = 135`), ngược sáng (`MAX_HAZE_P5 = 45`), nghiêng vai (`MAX_SHOULDER_TILT_DEG = 10°`) hoặc thiếu mắt cá chân đối với Đầm dài/Quần (`fullBodyRequired`).
- **Tắt camera tức thì & giải phóng GPU:** Gọi `track.stop()` ngay sau khi chụp xong hoặc đóng modal, đồng thời giải phóng `acquireCameraGpuGuard()` để khôi phục mượt mà các hiệu ứng nền.

### 4.4. Admin Command Shell (`AdminLedgerWorkspace.tsx` — `:3001`)

```text
+======================================================================================+
| LỚP BẢO VỆ NGOÀI: AdminRoleGuard (chặn HTTP 403 nếu CUSTOMER/SUPPLIER)               |
|   └── LỚP BẢO VỆ TRONG: TwoFactorGate (Email OTP / Mailpit :8025 hoặc TOTP QR)       |
+======================================================================================+
| SIDEBAR ESPRESSO (#16100C) | STICKY TOPBAR (min-h-[64px], z-30, --adm-topbar-bg)     |
| 256px (thu gọn: 74px)      | [Menu Mobile] [Tên Tab] [BFF Live :4000 · X/Y Online]   |
|                            | [/admin/<tab>]       [Kho HN] [Làm mới] [⚡ Live/Tĩnh]  |
| [TryVibe Atelier Logo]     | [Quick Jump] [Light/Dark Toggle] [Cảnh báo] [User Pill] |
|                            +---------------------------------------------------------+
| 1. VẬN HÀNH TRUNG TÂM      | MAIN CONTENT CANVAS (--adm-canvas: #F7F1E6 / #110C09)   |
|    • Tổng quan             |                                                         |
|    • Đơn & Đổi trả         |  [Thẻ KPI: LiveKpiSparkCard + AnimatedTelemetryNumber]  |
|    • Thanh toán            |  [Biểu đồ: LiveComboAreaBarChart / LiveDonutBreakdown]  |
|    • Tồn kho               |  [Thanh lọc & Tìm kiếm -> tự reset page = 1]            |
|    • Thu mua B2B           |  +---------------------------------------------------+  |
| 2. DANH MỤC & CMS (7 tab)  |  | <div className="overflow-x-auto w-full">          |  |
| 3. MARKETING (4 tab)       |  |   <table> (whitespace-nowrap tabular-nums)        |  |
| 4. AI HUB (5 tab)          |  | </div>                                            |  |
| 5. PHÂN TÍCH BI (1 tab)    |  | [PaginationBar] 1–15 / tổng Z · [15/trang] [1..N] |  |
|                            |  +---------------------------------------------------+  |
| [Mở Storefront :3000]      |                                   [Nút nổi MCP Copilot] |
| [Thu gọn Sidebar]          |                                   (Halo vàng->ngọc lục) |
+============================+=========================================================+
                             | SLIDE-OVER DRAWER: McpCopilotDrawer (adm-chat-drawer-in)|
                             | • Trạng thái Ollama Local (qwen3.5:4b / qwen2.5)        |
                             | • Cảnh báo Safety/Prompt Injection (safetyReport)       |
                             | • Thẻ hành động HITL (Duyệt / Từ chối + Audit Log ID)   |
                             | • Phản hồi UP/DOWN & Lịch sử phiên phân trang compact   |
                             +---------------------------------------------------------+
```

**Chuẩn kỹ thuật chống vỡ tầng hiển thị (Z-Index & Modal Containment) trong `apps/admin-portal/src/app/globals.css`:**
- `.telemetry-tab-enter:has([role="dialog"][aria-modal="true"])` tự động tắt `animation`, `transform` và `filter` khi có modal mở bên trong tab để tránh tạo `containing block` mới làm lệch vị trí `position: fixed`.
- Phân tầng độ sâu cố định: Sticky Topbar `z-30` < Mobile Slide-Over Sidebar `z-50` < Modal lớp 1 (`main [role="dialog"][aria-modal="true"]`) `z-70` < Modal lồng nhau (`[data-modal-layer="nested"]`) `z-85`.
- Thanh cuộn mảnh màu vàng đồng (`.adm-sidebar-scroll`, `.adm-modal-scroll`, `.adm-chat-scroll`) thay thế hoàn toàn thanh cuộn hệ điều hành thô cứng.

---

## 5. Quy Chuẩn Bảng Dữ Liệu, Phân Trang & Chống Vỡ Giao Diện

Toàn bộ yêu cầu của quy tắc dự án [`.agent/rules/pagination-and-tables.md`](../../.agent/rules/pagination-and-tables.md) được thể chế hóa thành hai cặp hook + component dùng chung cho từng portal, đảm bảo **100% bảng dữ liệu và danh sách động (> 10 phần tử)** đều có phân trang an toàn và không vỡ layout.

### 5.1. So sánh triển khai chuẩn `usePagination` + `PaginationBar` trên 2 Cổng

| Tiêu chí | Storefront (`:3000`) | Admin Portal (`:3001`) |
| :--- | :--- | :--- |
| **Shared Hook** | `apps/storefront/src/hooks/usePagination.ts` | `apps/admin-portal/src/hooks/usePagination.ts` |
| **Shared Component** | `apps/storefront/src/components/PaginationBar.tsx` | `apps/admin-portal/src/components/PaginationBar.tsx` |
| **Kích thước trang mặc định** | **`12`** mục/trang *(bội số lưới 4 cột desktop)* | **`15`** dòng/trang (`DEFAULT_TABLE_PAGE_SIZE = 15`) |
| **Tùy chọn kích thước trang** | Truyền theo ngữ cảnh (vd. `[12, 24, 48]` cho Catalog, `[10, 20, 50]` cho lịch sử) | Chuẩn bảng: **`[10, 15, 20, 50, 100]`**; Modal/Drawer (`compact`): **`[5, 10, 20, 50]`** |
| **Chế độ giao diện (Theme)** | Thuộc tính `tone` (`'light'` hoặc `'dark'` cho nền kem `#FBF7EF` / phòng tối VTON `#17110E`) | Tự thích ứng theo `--adm-*` (Kem Atelier Light & Espresso Dark) |
| **Cuộn mượt khi đổi trang** | Có (`scrollTargetRef` + tự hạ sang `behavior: 'auto'` nếu `prefers-reduced-motion`) | Tùy chọn gọn trong bảng, hỗ trợ trạng thái `loading` khóa nút khi fetch server |
| **Rút gọn số trang (`…`)** | Kích hoạt khi `totalPages > 7`, giữ trang `1`, cụm lân cận `currentPage ± 1`, trang cuối | Kích hoạt khi `totalPages > 7`, giữ cửa sổ 5 trang đầu/cuối hoặc cụm `currentPage ± 1`, tự gọn thành `X / Y` trên mobile (`sm:hidden`) |
| **Độ phủ trên mã nguồn hiện tại** | Đã tích hợp trên **18 thành phần/màn hình** Storefront | Đã tích hợp trên **49 tệp tab/panel** Admin Portal |

### 5.2. Hợp đồng An toàn Trạng thái (State Safety)

1. **Tự động đặt lại về trang 1 (`page = 1`):**
   - Cả hai hook `usePagination` đều nhận mảng `resetDeps` chứa các biến tìm kiếm, bộ lọc (trạng thái, danh mục, kho hàng, thời gian), tiêu chí sắp xếp và tab đang chọn. Ngay khi bất kỳ phần tử nào thay đổi, trang tự động về `1`.
   - Khi người dùng đổi `pageSize` qua `setPageSize(nextSize)`, trạng thái cũng lập tức đặt `page = 1`.
2. **Tự động kẹp biên chống trang trống ảo (`page <= totalPages`):**
   - Luôn tính `totalPages = Math.max(1, Math.ceil(totalItems / pageSize))` và `page = Math.min(Math.max(1, rawPage), totalPages)`, kết hợp `useEffect` đồng bộ lại state nội bộ nếu số lượng phần tử co ngắn lại (khi xóa dòng ở trang cuối hoặc sau khi lọc).
3. **Hiển thị phạm vi tiếng Việt chuẩn mực:**
   - Định dạng thống nhất `Hiển thị X–Y / tổng Z <itemLabel>` với `toLocaleString('vi-VN')`.
   - Khi `totalItems === 0`, ẩn thanh phân trang (`return null` khi `hideWhenEmpty = true`) hoặc hiển thị `0–0` hợp lệ — **tuyệt đối không bao giờ hiển thị `Hiển thị 1–0`**.
4. **Chiến lược Server-side vs Client-side:**
   - **Ưu tiên Server-side Pagination:** Các màn hình kết nối API có tham số `page`/`limit` và trả về `total` (như Catalog Storefront, Sổ cái Đơn hàng, Tồn kho, Audit Logs) truyền tham số trực tiếp lên BFF và điều khiển `PaginationBar` từ metadata server.
   - **Bọc Client-side Pagination bắt buộc:** Mọi danh sách đã tải sẵn hoặc lọc tại trình duyệt đều dùng thống nhất `usePagination` + `PaginationBar`, nghiêm cấm viết `.slice(...)` thủ công rời rạc.

### 5.3. Quy chuẩn Chống vỡ Giao diện Bảng (Layout & Overflow)

| Quy tắc | Lớp Tailwind / CSS chuẩn | Mục đích bảo vệ |
| :--- | :--- | :--- |
| **Khung cuộn ngang cục bộ** | `<div className="overflow-x-auto w-full"><table>...</table></div>` | Triệt tiêu thanh cuộn ngang toàn trang trên mọi độ phân giải |
| **Dữ liệu số, tiền, mã, ngày, badge** | `whitespace-nowrap tabular-nums` (hoặc `.adm-tabular`) | Giữ thẳng hàng cột số, không gãy dòng giữa chừng giá tiền/mã SKU |
| **Văn bản dài (tên SP, địa chỉ, ghi chú)** | `max-w-[240px] truncate` (hoặc `line-clamp-2`) kèm `title={fullText}` | Không kéo giãn chiều rộng bảng; xem toàn văn bằng tooltip khi rê chuột |
| **Cột nút hành động** | `whitespace-nowrap shrink-0` + `flex items-center gap-2` | Ngăn chồng lấn nút Sửa/Duyệt/Xóa và chống vỡ hàng |

---

## 6. Hệ Thống Chuyển Động & Bảo Vệ GPU (`packages/motion-kit`)

Gói `@atelier/motion-kit` (`version: 3.0.0`, ESM client kit, `peerDependencies: react >= 19`) thiết kế lớp chuyển động 60 FPS GPU compositor đồng thời bảo vệ nghiêm ngặt tài nguyên RAM/GPU (tối ưu cho máy trạm 16 GB RAM chạy đồng thời Next.js, MediaPipe, Three.js WebGL và Ollama cục bộ).

### 6.1. Cơ chế Bảo vệ GPU, Camera, Khả năng Tiếp cận & Mobile Viewport

| Lớp bảo vệ | Tệp triển khai | Tín hiệu DOM / API | Hành vi thực thi |
| :--- | :--- | :--- | :--- |
| **Khả năng tiếp cận (`prefers-reduced-motion`)** | `packages/motion-kit/src/reduced-motion.ts`, `tokens.css`, `editorial.css`, `live-telemetry-motion.css` | `@media (prefers-reduced-motion: reduce)` & `usePrefersReducedMotion()` | Tắt toàn bộ keyframes (`animation: none !important` / `0.001ms`), tắt `smoothWheel` trên Lenis, tắt `triggerParticleBurst`, chuyển `scrollIntoView` sang `auto` |
| **Camera GPU Guard** | `packages/motion-kit/src/camera-gpu-guard.ts`, `motion-store.ts` | `body[data-camera-active="true"]`, `useCameraGpuGuard(active)`, sự kiện `atelier:camera-gpu-guard` | Khóa đếm tham chiếu (an toàn React 19 StrictMode): khi mở Camera VTON lập tức dừng `autoTourActive`, xóa `body.is-auto`, đóng băng `particleRainActive`, tạm dừng WebGL/Canvas và toàn bộ `.shimmer`, `.hero__kenburns`, `.telemetry-anim` |
| **Tạm dừng Live Motion & Tab nền** | `packages/motion-kit/src/telemetry/LiveMotionProvider.tsx` | `html[data-live-motion="paused"]`, `html[data-tab-hidden="true"]`, `[data-telemetry-offscreen="true"]` | Nút `LiveMotionTogglePill` (`⚡ Live` ↔ `⚡ Live: Tĩnh`) lưu vào `localStorage`; tự tạm dừng toàn bộ animation khi ẩn tab (`visibilitychange`) hoặc khi biểu đồ ra khỏi viewport (`useViewportAnimationPause` dùng `IntersectionObserver`, **0 React re-render**) |
| **Phân tầng hiệu năng thích ứng** | `apps/storefront/src/lib/performance/AdaptivePerformanceProvider.tsx`, `apps/storefront/src/app/globals.css` | `html[data-perf-tier="LOW"]` (`HIGH / MEDIUM / LOW`) | Tự đo FPS mẫu (`40 frame`, ngưỡng `38 FPS` / `22 FPS`) & phát hiện renderer phần mềm (`swiftshader`, `llvmpipe`, `mali-400`); ở mức `LOW` tự gỡ `backdrop-filter`, ẩn `.glints` / `.petalfx`, tắt Ken Burns và chuyển Sào đồ 3D sang `FlatRackFallback` |
| **Ổn định Mobile Viewport** | `apps/storefront/src/app/layout.tsx`, `globals.css`, `lib/gsap-setup.ts`, `SmoothScrollProvider.tsx` | `min-h-[100svh]` + `ScrollTrigger.config({ ignoreMobileResize: true })` | Chống nhảy khung hình và tính toán lại ScrollTrigger khi thanh địa chỉ trình duyệt di động thu/mở; đồng bộ Lenis (`autoRaf: false`) trên `gsap.ticker` với `lagSmoothing(0)` |
| **Giải phóng VRAM WebGL & Camera/Worker** | `packages/motion-kit/src/dispose-three.ts`, `ClothingRack3D.tsx`, `SmartMirrorCamera.tsx` | `disposeObject3D(root)`, `worker.terminate()`, `track.stop()` | Duyệt đệ quy bằng `WeakSet` chống lặp vòng để giải phóng toàn bộ `geometry`, `material`, **13 kênh texture chuẩn** (`map`, `alphaMap`, `aoMap`, `bumpMap`, `displacementMap`, `emissiveMap`, `envMap`, `lightMap`, `metalnessMap`, `normalMap`, `roughnessMap`, `specularMap`, `gradientMap`) và `ShaderMaterial.uniforms`; đảm bảo tắt track camera & Web Worker khi unmount |

### 6.2. Danh mục 7 Live Telemetry Primitives (`packages/motion-kit/src/telemetry/`)

Toàn bộ 7 module telemetry sử dụng SVG thuần kết hợp CSS GPU compositor (không dùng `setInterval` gây re-render liên tục, không tạo số nhảy giả), tự động tạm dừng khi ra khỏi màn hình qua `useViewportAnimationPause`:

| STT | Tệp nguồn | Thành phần / Hook xuất ra | Chức năng & Cơ chế chuyển động 60 FPS |
| :-: | :--- | :--- | :--- |
| **1** | `LiveMotionProvider.tsx` | `LiveMotionProvider`, `useLiveMotion`, `useViewportAnimationPause`, `LiveMotionTogglePill` | Quản trị ngữ cảnh chuyển động toàn cục (`data-live-motion`, `data-tab-hidden`, `reducedMotion`), nút gạt Live/Tĩnh trên Topbar Admin và hook `IntersectionObserver` không gây re-render |
| **2** | `AnimatedTelemetryNumber.tsx` | `AnimatedTelemetryNumber` | Nội suy số mượt `650ms easeOutExpo` **chỉ khi số liệu thật từ API thay đổi**, hỗ trợ 6 định dạng (`integer`, `decimal`, `percent`, `vnd`, `compactVnd`, `millionsVnd`), phát sáng `telemetry-value-flash` (`800ms`) và an toàn SSR hydration |
| **3** | `LiveKpiSparkCard.tsx` | `LiveKpiSparkCard` | Thẻ KPI thống nhất có đèn viền theo con trỏ (`.telemetry-spotlight-card` cập nhật biến CSS `--spot-x`/`--spot-y` trực tiếp qua DOM ref), đường quét trên cùng và 4 biến thể đồ thị mini: `sparkBars`, `laserCurve`, `radialGauge`, `dualStreamBars` |
| **4** | `LiveComboAreaBarChart.tsx` | `LiveComboAreaBarChart` | Biểu đồ kết hợp Cột + Vùng 3 lớp: lưới + tia quét radar `5.5s`, vùng thở + cột champagne stagger, đường cong **Monotone Cubic Hermite (Fritsch-Carlson)** chống vượt ngưỡng kèm tia sao chổi `telemetryCometFlow` (`3.2s`) và dual beacon ping |
| **5** | `LiveDonutBreakdownChart.tsx` | `LiveDonutBreakdownChart` | Biểu đồ Donut đa cung SVG kèm vòng quỹ đạo vàng đứt nét xoay `18s` (`telemetryOrbitalSpin`), chỉ số tổng ở tâm (`AnimatedTelemetryNumber`), highlight đồng bộ 2 chiều (cung ↔ dòng chú giải) và thanh tỷ trọng liquid shimmer |
| **6** | `LiveStackedHealthBar.tsx` | `LiveEcgIcon`, `LiveStackedHealthBar`, `LiveServiceClusterStrip` | Biểu tượng nhịp tim ECG (`2.4s`), thanh sức khỏe phân đoạn 5 tông (`emerald`, `amber`, `crimson`, `gold`, `slate`) dùng cho phân bổ cảm xúc đánh giá PDP & trạng thái đơn hàng, và dải giám sát cụm microservices |
| **7** | `LiveStreamProgressBar.tsx` | `LiveStreamProgressBar`, `LiveFunnelStageBar` | Thanh tiến độ luồng ánh sáng lỏng (`telemetry-sheen`) 6 tông màu hỗ trợ vùng mục tiêu `targetZone` (dùng cho thanh phân bổ độ vừa vặn PDP & phễu chuyển đổi VTON/Sales `LiveFunnelStageBar`) |

---

## 7. Bảng Đối Chiếu Sản Phẩm Bàn Giao Đợt 1 & Bộ Tiêu Chí Kiểm Chứng (`scripts/verify-ui-atelier.mjs`)

### 7.1. Danh mục Sản phẩm Bàn giao Đợt 1 (Mã C — Trụ cột 1)

| STT | Hạng mục bàn giao | Đường dẫn thực tế trong kho mã nguồn | Vai trò & Trạng thái kiểm chứng |
| :-: | :--- | :--- | :--- |
| 1 | Gói Design Tokens dùng chung | `packages/ui-tokens/src/{index.ts,tokens.css,theme.css,editorial.css,live-telemetry-motion.css}` | Hoàn thiện 100%: 10 màu Quiet Luxury, Semantic Tokens, 6 Occasion Themes, Tailwind v4 `@theme`, 3 font Việt hóa, CSS Telemetry Light/Dark |
| 2 | Gói Motion Kit & GPU Guard | `packages/motion-kit/src/{index.ts,motion-store.ts,camera-gpu-guard.ts,reduced-motion.ts,dispose-three.ts,telemetry/*}` | Hoàn thiện 100%: External store StrictMode-safe, Camera GPU Guard, `disposeObject3D`, 7 Telemetry Primitives |
| 3 | Cấu hình TypeScript dùng chung | `packages/typescript-config/{base.json,nextjs.json,nestjs.json}` | Hoàn thiện 100%: Phục vụ biên dịch độc lập chuỗi gói frontend |
| 4 | Khung vỏ & Giao diện Storefront (`:3000`) | `apps/storefront/src/{app/layout.tsx,app/globals.css,app/page.tsx,app/error.tsx,components/PaginationBar.tsx,hooks/usePagination.ts,components/layout/*,components/motion/*,features/*}` | Hoàn thiện 100%: 7 phân khu Editorial, lưới Lookbook `3:4` (`scale-[1.06]`), 22 tuyến khách hàng, cổng bảo mật VTON 15 phút, 18 thành phần dùng `PaginationBar` |
| 5 | Khung vỏ Command Shell Admin (`:3001`) | `apps/admin-portal/src/{app/layout.tsx,app/globals.css,app/error.tsx,lib/admin-navigation.ts,components/AdminLedgerWorkspace.tsx,components/AdminRoleGuard.tsx,components/TwoFactorGate.tsx,components/McpCopilotDrawer.tsx,components/PaginationBar.tsx,hooks/usePagination.ts}` | Hoàn thiện 100%: Dual-theme Light/Dark (`--adm-*`), Sidebar 5 nhóm / 22 tab RBAC, 2FA Gate, MCP Copilot Drawer HITL, 49 tệp dùng `PaginationBar` |
| 6 | Quy chuẩn bắt buộc Phân trang & Bảng | `.agent/rules/pagination-and-tables.md` | Đã ban hành và áp dụng thống nhất trên cả 2 portal |
| 7 | Kịch bản kiểm định tĩnh UI & Cách ly | `scripts/verify-ui-atelier.mjs` (`pnpm verify:ui`) | Đã cập nhật kiến trúc 2 cổng v9.0, chạy offline không cần backend — **10/10 PASS** |
| 8 | Tài liệu Đặc tả Thiết kế UI/UX Mã C | `docs/ma-c/01_UI_UX_DESIGN_SYSTEM_QUIET_LUXURY.md` | Tài liệu chuẩn hóa đối chiếu 100% với mã nguồn thực tế Đợt 1 |

> **Lưu ý kiểm soát đồng bộ kiến trúc 2 cổng v9.0:**
> - Cả hai kịch bản kiểm thử UI/chuyển động (`scripts/verify-ui-atelier.mjs` và `scripts/verify-live-telemetry-motion.mjs`) đã được đồng bộ 100% theo kiến trúc **2 cổng v9.0** (`apps/storefront :3000` & `apps/admin-portal :3001`, 0 tham chiếu tới `partner-portal :3002`).
> - Tài liệu cũ như `docs/TONG_KET_KIEN_TRUC_VA_NGHIEM_THU.md` vẫn phản ánh giai đoạn lịch sử 3 cổng / 17 tab; từ phiên bản **v9.0** trở đi, đặc tả này là nguồn tham chiếu chuẩn cho kiến trúc **2 cổng (`:3000` & `:3001`) · 5 nhóm / 22 tab Admin · 22 tuyến Storefront**.

### 7.2. Bộ 10 Tiêu Chí Kiểm Chứng Tự Động (`scripts/verify-ui-atelier.mjs`)

Lệnh thực thi: `pnpm verify:ui` (hoặc `node scripts/verify-ui-atelier.mjs`). Kết quả xác minh trực tiếp trên mã nguồn Đợt 1 đạt **10/10 PASS · 0 FAIL**:

| STT | Tên tiêu chí kiểm chứng | Phạm vi & Cơ chế kiểm tra tự động | Tiêu chuẩn đạt (Acceptance Gate) | Kết quả xác minh thực tế |
| :-: | :--- | :--- | :--- | :---: |
| **1** | **Quiet Luxury Palette Tokens** | Quét toàn bộ `packages/ui-tokens/src` & `apps/storefront/src` kiểm tra 7 mã hex cốt lõi | Đủ 7 mã chính xác: `#FBF7EF`, `#F4EBDA`, `#EBD9B4`, `#B08A4A`, `#EBCF8F`, `#1C1410`, `#2B2019` | **PASS** (7/7 mã hex) |
| **2** | **Editorial Brand Typography (3 Fonts)** | Kiểm tra sự hiện diện của 3 họ phông chữ Việt hóa trong token & layout | Đủ cả 3 họ: `Cormorant Garamond`, `Be Vietnam Pro`, `Dancing Script` | **PASS** (3/3 phông chữ) |
| **3** | **Storefront Physical Isolation & Honest Size Advisor Scan** | Quét regex toàn bộ tệp nguồn trong `apps/storefront/src` chặn rò rỉ nội bộ & giá vốn | **0 vi phạm** cho 7 mẫu cấm: `/admin`, `/partner`, `admin-portal`, `partner-portal`, `McpCopilot`, `costPriceVnd`/`cost_price`, và `% hợp size` giả mạo (`85–99% phù hợp/match/fit`) | **PASS** (Quét 166 tệp — 0 vi phạm) |
| **4** | **Vietnamese NFC Heading Normalization** | Quét tìm `.normalize('NFC')` trên các thành phần tiêu đề Storefront | Bắt buộc có chuẩn hóa Unicode NFC cho tiêu đề tách chữ tiếng Việt | **PASS** (`.normalize("NFC")` có mặt tại `SplitShimmerText`, `DynamicHeroStage`, `AtelierToastProvider`) |
| **5** | **HeroEditorial LCP Poster & Video Sources** | Quét các tệp Hero (`DynamicHeroStage.tsx`…) kiểm tra tối ưu LCP & định dạng video | Bắt buộc có đủ `fetchPriority="high"`, `video/webm` (`.webm`) và `video/mp4` (`.mp4`) | **PASS** (`fetchPriority=true`, `webm=true`, `mp4=true`) |
| **6** | **Mobile Viewport (`svh/dvh`) & ScrollTrigger `ignoreMobileResize`** | Quét toàn bộ `apps/storefront/src` kiểm tra đơn vị chiều cao di động & cấu hình GSAP | Bắt buộc sử dụng `100svh`/`100dvh` và `ignoreMobileResize: true` | **PASS** (`100svh=true`, `ignoreMobileResize=true`) |
| **7** | **Explicit CSS Aspect-Ratio CLS Guards** | Quét khai báo `aspect-ratio` / `aspect-[3/4]` trong thành phần và CSS Storefront | Bắt buộc có khai báo tỷ lệ khung hình tường minh chống dịch chuyển bố cục (`CLS < 0.05`) | **PASS** (Phủ rộng toàn bộ thẻ Lookbook & khung media) |
| **8** | **GPU / Worker / Camera Cleanup Lifecycle** | Quét các hàm dọn dẹp tài nguyên `.dispose()`, `.terminate()`, `.stop()` trong Storefront | Bắt buộc có đủ cả 3 móc giải phóng tài nguyên WebGL, Web Worker và Camera MediaStreamTrack | **PASS** (`dispose()=true`, `terminate()=true`, `stop()=true`) |
| **9** | **Storefront W3C `traceparent` Propagation** | Quét `apps/storefront/src` xác minh truyền header truy vết phân tán | Bắt buộc có lan truyền header chuẩn W3C `traceparent` từ Storefront tới BFF | **PASS** (`traceparent` phát hiện trong API client) |
| **10** | **Error Boundary (`error.tsx`) Across All 2 Portals** | Kiểm tra tồn tại tệp bẫy lỗi cấp ứng dụng trên cả 2 cổng v9.0 | Tồn tại đồng thời `apps/storefront/src/app/error.tsx` và `apps/admin-portal/src/app/error.tsx` | **PASS** (Đủ 2/2 cổng v9.0) |

---

*Tài liệu đặc tả được đối chiếu trực tiếp với mã nguồn thực tế tại nhánh làm việc Wave 1 của kho lưu trữ `TryVibe` (`packages/ui-tokens`, `packages/motion-kit`, `apps/storefront`, `apps/admin-portal`, `.agent/rules/pagination-and-tables.md`, `scripts/verify-ui-atelier.mjs`).*
