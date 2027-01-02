---
trigger: always_on
description: Quy tắc quản trị vệ sinh mã nguồn và tự động truy vết, kiểm chứng an toàn 4 bước, xóa sạch tệp dư thừa/mồ côi (orphaned/dead files) sau mọi lượt chỉnh sửa hoặc refactor trên monorepo TryVibe.
---

# Quy Tắc Quản Trị Vệ Sinh Mã Nguồn & Tự Động Xóa Tệp Không Còn Sử Dụng (TryVibe)

Quy tắc này áp dụng bắt buộc cho **mọi lượt sửa code, nâng cấp tính năng và refactor** trên toàn bộ monorepo TryVibe (`apps/*`, `services/*`, `packages/*`, `scripts/*`, `ml/*`).

---

## 1. Mục tiêu cốt lõi

- Mỗi khi thực hiện bất kỳ thay đổi mã nguồn nào (thay thế component/service, đổi tên tệp, gộp module, chuyển đổi kiến trúc, nâng cấp API hoặc gỡ bỏ tính năng cũ), Agent **PHẢI** chủ động truy vết ngay các tệp cũ bị mất tham chiếu (orphaned/dead files) và **xóa sạch** khỏi dự án trong cùng lượt làm việc để giữ kho mã nhẹ, gọn, nhanh và không tích tụ rác kỹ thuật.
- **Tuyệt đối không để lại** các tệp sao lưu tạm bợ hoặc bản nháp thừa trong kho mã: `*.bak`, `*.old`, `*.tmp`, `*.orig`, `*-copy.*`, `*-old.*`, `*-backup.*`, `legacy-*`, hoặc các tệp stub/mock không còn bài test hay module nào sử dụng.

---

## 2. Quy trình kiểm chứng an toàn 4 bước trước khi xóa (Chống xóa nhầm Entrypoint)

Trước khi xóa bất kỳ tệp ứng viên nào, **bắt buộc** tìm kiếm toàn bộ repo (`apps/*`, `services/*`, `packages/*`, `scripts/*`, `ml/*`) để xác nhận đủ cả 4 điều kiện sau:

1. **(a) Không còn tham chiếu mã nguồn**: Không có bất kỳ `import`, `export ... from`, `require()`, `import()` động, hoặc nạp đường dẫn bằng chuỗi (`fs.readFile*`, `path.resolve`, `path.join`, Python `open()` / `import`) nào trỏ tới tệp đó.
2. **(b) Không phải Entrypoint tự động của Framework**: Không xóa các tệp định tuyến/quy ước đang hoạt động của Next.js App Router (`page.tsx`, `layout.tsx`, `loading.tsx`, `error.tsx`, `not-found.tsx`, `route.ts`, `middleware.ts`, `manifest.ts`, `icon.*`), NestJS bootstrap (`main.ts`), hoặc tệp kiểm thử (`*.test.ts`, `*.spec.ts`, `test_*.py`) đang bảo vệ tính năng sống.
3. **(c) Không nằm trong cấu hình Build / Vận hành / Kiểm định**: Không được tham chiếu trong `package.json` (`scripts`, `main`, `exports`, `bin`), `tsconfig*.json`, `Dockerfile`, `docker-compose*`, script khởi chạy `./run` / `scripts/run.mjs`, hoặc các cổng kiểm định `scripts/verify-*.mjs`.
4. **(d) Không nằm trong Danh sách Bất khả xâm phạm của TryVibe**:
   - **Dữ liệu & lưu trữ cục bộ**: `.local-pgdata/**`, `.local-minio/**`, `.project-data/backups/**`, trọng số model AI (`*.safetensors`, `*.ckpt`, `*.pt`, `*.pth`, `*.gguf`, `*.onnx`).
   - **Lược đồ CSDL & lõi VTON tự chủ**: `**/src/db/schema.sql`, `ml/vton-train/**`, worker Python trong `services/ai-tryon`.
   - **Cấu hình Agent & môi trường**: `.agents/**`, `.agent/**`, `.env*`, tài liệu đặc tả gốc của dự án (trừ khi người dùng yêu cầu xóa đích danh).
   - **Phạm vi ghi trong chế độ đa tác tử (`/swarm`)**: Worker chỉ được xóa tệp mồ côi nằm trong thư mục `Write Scope` được giao; nếu phát hiện tệp thừa ở thư mục chung hoặc ngoài phạm vi, phải báo cho Coordinator / `Lead-Integrator` xử lý ở pha khóa sổ.

---

## 3. Hậu kiểm bắt buộc sau khi xóa & Báo cáo minh bạch

### 3.1. Cô lập thư mục tạm vào `.project-data/tmp` trước khi chạy kiểm tra

Luôn đảm bảo thư mục tạm trỏ về `.project-data/tmp` trong thư mục gốc dự án (tránh rác sang ổ hệ thống):

- **macOS / Linux (`zsh` / `bash`)**:
  ```bash
  mkdir -p "$PWD/.project-data/tmp" && export TMPDIR="$PWD/.project-data/tmp" TEMP="$PWD/.project-data/tmp" TMP="$PWD/.project-data/tmp"
  ```
- **Windows (PowerShell — giữ dữ liệu trên ổ `D:`)**:
  ```powershell
  New-Item -ItemType Directory -Force -Path "$PWD\.project-data\tmp" | Out-Null; $env:TEMP = "$PWD\.project-data\tmp"; $env:TMP = $env:TEMP
  ```

### 3.2. Kiểm định biên dịch & kiểm thử

- Chạy `pnpm typecheck` và bài test liên quan của gói vừa sửa (hoặc `pytest` nếu thuộc dịch vụ Python) để chứng minh việc xóa tệp không làm gãy bất kỳ liên kết biên dịch hay runtime nào.
- Nếu phát sinh lỗi, lập tức khôi phục tệp bị xóa nhầm hoặc dọn nốt các `import` thừa cho tới khi kiểm tra xanh hoàn toàn.

### 3.3. Báo cáo minh bạch cuối mỗi lượt có thay đổi tệp

Cuối mỗi lượt làm việc có tạo, sửa hoặc xóa tệp trong dự án, **luôn** kèm mục ngắn ở cuối phản hồi theo đúng định dạng:

- Nếu có tệp bị xóa:
  > `🧹 Các tệp dư thừa đã dọn dẹp:`
  > - `<đường-dẫn-tệp>` — `<lý do xóa ngắn gọn>`
- Nếu không phát sinh tệp thừa:
  > `🧹 Các tệp dư thừa đã dọn dẹp:` `0 tệp mồ côi phát sinh`
