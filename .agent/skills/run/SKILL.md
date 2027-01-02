---
name: run
description: >-
  Khởi chạy, kiểm tra trạng thái, kiểm định hoặc dừng toàn bộ nền tảng TryVibe v9.0
  (Hạ tầng Docker hoặc Local Dev Harness gồm Redis/Meilisearch/MinIO/Mailpit/RabbitMQ,
  Ollama Local AI, 12 backend microservices trên cổng 4000..4019 và 2 cổng Next.js
  Storefront :3000 & Admin Portal :3001) chỉ với một lệnh `/run`.
---

# TryVibe Unified Launcher (`/run`)

Skill này điều khiển trực tiếp trình khởi chạy thống nhất của dự án ([scripts/run.mjs](../../../scripts/run.mjs) + [scripts/local-infra-dev.mjs](../../../scripts/local-infra-dev.mjs)) để bật/tắt/kiểm tra toàn bộ hệ thống **TryVibe v9.0** mà không cần cấu hình thủ công từng dịch vụ.

## Bản đồ cờ hỗ trợ

| Lệnh người dùng | Hành động thực thi | Chế độ |
| :--- | :--- | :--- |
| `/run` (mặc định) | `node scripts/run.mjs` | **Background Daemon** — Chế độ Hybrid (Local Infra Harness hoặc Docker + Ollama + 12 backend `dist` + 2 cổng `:3000`/`:3001` chạy `next dev` Hot-Reload). |
| `/run --prod` | `node scripts/run.mjs --prod` | **Background Daemon** — Chạy bản build Production tĩnh (`next start` cho `:3000` & `:3001`, không có badge dev). |
| `/run --dev` | `node scripts/run.mjs --dev` | **Background Daemon** — Bật Hot-Reload toàn phần (`tsx watch` cho backend + `next dev` cho 2 cổng). |
| `/run --tryon-dev` | `node scripts/run.mjs --local --tryon-dev` | **Background Daemon** — Chế độ tiết kiệm RAM 16 GB (8 dịch vụ cốt lõi cho Storefront + AI Try-On `:3000, :4000–4003, :4005, :4009, :4019`). |
| `/run --local` | `node scripts/run.mjs --local` | **Background Daemon** — Chủ động chạy Local Dev Harness (không cần Docker Desktop). |
| `/run --docker` | `node scripts/run.mjs --docker` | **Background Daemon** — Bắt buộc Docker Desktop phải đang chạy. |
| `/run --setup` | `./run --setup` | **Foreground** — Tự kiểm tra & cài môi trường thiếu (Node 22 LTS, pnpm 9.15.4, uv + Python 3.12, Ollama), đồng bộ `node_modules` & `.venv`, build `packages/*` và chạy migration. |
| `/run --status` | `node scripts/run.mjs --status` | **Foreground** — In bảng trạng thái sống của Hạ tầng, Ollama, VTON & toàn bộ cổng `3000..4019`. |
| `/run --down` | `node scripts/run.mjs --down` | **Foreground** — Giải phóng sạch toàn bộ cổng `3000..4019`, hạ tầng cục bộ & Docker Compose (nếu có). |
| `/run --verify` | `node scripts/run.mjs --verify` | **Foreground** — Chạy trọn bộ 5 cổng kiểm định v9.0 (`eval:ai`, `verify:ui`, `verify:db`, `verify:arch`, `git:check-safe`). |
| `/run --smoke-test` | `node scripts/run.mjs --smoke-test` | **Foreground** — Chạy trọn Bước 1 → Bước 6, kiểm tra 100% endpoint trả `200 OK` rồi tự tắt gọn (exit 0). |
| `/run --reset` | `node scripts/run.mjs --reset` | **Chỉ chạy khi người dùng xác nhận rõ** — Xóa sạch `.local-pgdata` & `.local-minio` (hoặc Docker volumes) rồi khởi tạo lại từ đầu. |

## Quy trình thực thi cho Agent

1. **Phân tích cờ người dùng truyền kèm `/run`** (nếu không truyền cờ gì, mặc định chạy `node scripts/run.mjs`).
   - Nếu người dùng truyền `--reset`, xác nhận lại trước khi xóa dữ liệu nếu chưa thấy ý định xóa rõ ràng.
2. **Với các lệnh chạy ngắn (`--status`, `--down`, `--verify`, `--smoke-test`, `--help`)**:
   - Chạy `run_command` ở chế độ thường (`IsDaemon: false`, `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 180` cho `--smoke-test` / `--verify`).
   - Báo cáo ngắn gọn kết quả bảng trạng thái / cổng kiểm định cho người dùng.
3. **Với lệnh khởi chạy toàn bộ nền tảng (`/run`, `/run --prod`, `/run --dev`, `/run --tryon-dev`, `/run --local`, `/run --docker`)**:
   - Kiểm tra `manage_task` (`list`) xem có tiến trình server cũ do chính phiên này bật hay không; nếu có, dừng trước bằng `manage_task` (`kill`) để tránh xung đột.
   - Chạy `./run <cờ>` (hoặc `node scripts/run.mjs <cờ>`) với **`IsDaemon: true`** và `WaitMsBeforeAsync: 10000` từ thư mục gốc của workspace.
   - Sau đó gọi `node scripts/run.mjs --status` (chờ đến khi Dashboard/status xác nhận các cổng chính `:3000`, `:3001`, `:4000` đạt `200 OK`, hoặc đọc log task của daemon bằng `manage_task{Action:"status"}` để xác nhận đã in bảng `SẴN SÀNG`).
   - Trả về cho người dùng danh sách liên kết truy cập trực tiếp:
     - **Storefront (Khách hàng)**: `http://localhost:3000`
     - **Phòng Phối Đồ Trang chủ & Toàn màn hình**: `http://localhost:3000/#build` · `http://localhost:3000/phoi-do`
     - **Admin Portal (Quản trị & MCP Copilot)**: `http://localhost:3001`
     - **BFF Gateway Health**: `http://localhost:4000/health`
     - **Mailpit Webmail (OTP / 2FA)**: `http://localhost:8025`
     - **MinIO Object Storage API**: `http://localhost:9000`
     - **RabbitMQ Management / DLQ**: `http://localhost:15672`
   - Nhắc người dùng có thể gõ `/run --status` để kiểm tra lại hoặc `/run --down` để tắt toàn bộ hệ thống sạch sẽ.

## Lưu ý vận hành macOS / Linux / Windows
- Người dùng có thể chạy trực tiếp ngoài terminal bằng `./run` (macOS/Linux/Git Bash/PowerShell), `.\run.ps1`, `.\run.cmd`, hoặc `pnpm start:all`.
- Trên macOS/Linux, `./run` tự động nạp PATH (`~/.local/bin`, `~/.local/node/bin`, `/opt/homebrew/bin`, Ollama) và tự cài đặt các công cụ còn thiếu (`Node.js 22 LTS`, `pnpm 9.15.4`, `uv` + `Python 3.12`, `Ollama`) vào vùng người dùng không cần `sudo`.
- Toàn bộ cache/temp đều được cô lập cục bộ tại `.project-data/`.
- Nếu máy không bật Docker Desktop, `scripts/run.mjs` tự động bật **Local Dev Harness** (`scripts/local-infra-dev.mjs`) cấp đủ Redis `:6379`, Meilisearch `:7700`, MinIO `:9000`, Mailpit `:1025/:8025` và RabbitMQ `:15672` bằng Node.js thuần.
