---
trigger: always_on
description: Quy tắc bắt buộc viết mã ngắn gọn, chống phình mã (anti-bloat — "20 dòng không viết thành 100"), đồng bộ với Ponytail (AGENTS.md) trên toàn bộ monorepo TryVibe.
---

# Quy Tắc Viết Mã Ngắn Gọn & Chống Phình Mã (TryVibe)

Quy tắc này áp dụng bắt buộc cho **mọi lượt viết code, sửa lỗi, nâng cấp tính năng và refactor** trên toàn bộ monorepo TryVibe (`apps/*`, `services/*`, `packages/*`, `scripts/*`, `ml/*`), đồng bộ chặt chẽ với [AGENTS.md](../../AGENTS.md) (Ponytail).

---

## 1. Nguyên tắc cốt lõi: "20 dòng không viết thành 100"

- Nếu một tính năng, helper, handler hoặc component có thể giải quyết **sạch sẽ, đầy đủ và dễ đọc trong ~20 dòng**, **tuyệt đối không** phình nó thành 100 dòng bằng tầng trung gian, mẫu thiết kế rườm rà hay mã dự phòng.
- Đọc hết phạm vi tác động (callers, tests, config, exports) trước khi sửa để tìm **diff ngắn nhất giải quyết trọn vẹn vấn đề**. Ngắn nhưng phải rõ ngay khi lướt mắt — không viết one-liner đánh đố.
- Xóa mã thừa luôn ưu tiên hơn thêm mã mới; giữ nguyên kiến trúc và quy ước sẵn có của repo.

---

## 2. Tiêu chí chống phình mã bắt buộc

1. **(a) Tái sử dụng trước, cấm copy-paste trùng lặp**: Kiểm tra và tận dụng helper, component, hook, service, contract đã có trong codebase (`packages/*`, `apps/*`, `services/*`) theo đúng mẫu xung quanh trước khi viết mới. Tuyệt đối không sao chép logic trùng lặp giữa các app/service/package.
2. **(b) Ưu tiên nền tảng chuẩn & gói đã cài**: Dùng API chuẩn của ngôn ngữ/framework hoặc dependency đã có sẵn trong repo (trừ khi dự án đã có thành phần nội bộ chuẩn hóa). Không bao giờ cài thêm package mới chỉ để thay thế vài dòng code.
3. **(c) Cấm trừu tượng hóa thừa & mã dự phòng**: Không tạo wrapper chỉ có 1 implementation, factory/interface vô ích, bộ chuyển đổi kiểu lặp thừa, hay option/config/feature-flag kiểu *"để dành cho tương lai"* không ai yêu cầu.
4. **(d) Hàm gọn, đơn trách nhiệm — không chẻ vụn giả tạo**: Giữ mỗi hàm súc tích, làm trọn một nhiệm vụ rõ ràng. Chỉ tách hàm theo ranh giới trách nhiệm thực sự; cấm tách thành các hàm wrapper 2–3 dòng chỉ chuyển tiếp tham số làm đứt mạch đọc.
5. **(e) Ghi chú lối tắt đúng chuẩn**: Chỉ comment giải thích *tại sao* trong 1 dòng khi mã không tự nói được. Mọi lối tắt phi tầm thường có giới hạn/trần mở rộng đã biết bắt buộc gắn comment đúng mẫu:
   `// shortcut: <limit>, <when to upgrade>` *(hoặc `# shortcut: <limit>, <when to upgrade>` với Python/shell)*.

---

## 3. Ranh giới an toàn "Tuyệt đối không cắt" (Never Cut)

Viết gọn **không bao giờ** đồng nghĩa với cắt xén độ an toàn hay chất lượng vận hành. Bắt buộc giữ đầy đủ:

- **Xác thực tại ranh giới tin cậy (Trust-boundary validation)**: Validate input/schema tại mọi API, form, webhook, queue consumer và biến môi trường.
- **Kiểm soát bảo mật**: RBAC/quyền truy cập, chống IDOR, SSRF, XSS, SQLi, rate-limit, kiểm tra chữ ký và bảo vệ bí mật.
- **Xử lý lỗi chống mất dữ liệu**: Transaction, rollback, idempotency, kiểm tra lỗi I/O và trạng thái biên của tiền tệ/tồn kho/đơn hàng.
- **Quy tắc nền tảng TryVibe**: Phân trang bảng/danh sách (`.agent/rules/pagination-and-tables.md`), vệ sinh tệp mồ côi (`.agent/rules/auto-prune-unused-files.md`), và khả năng tiếp cận (accessibility — `aria-*`, nhãn, điều hướng bàn phím).
- **Yêu cầu tường minh & kiểm chứng tối thiểu**: Mọi yêu cầu người dùng đã nêu rõ và ít nhất một test/self-check gọn cho logic mới phi tầm thường (nhánh rẽ, vòng lặp, parser, tiền tệ, bảo mật).

---

## 4. Checklist tự kiểm bắt buộc trước khi kết thúc tác vụ

Trước khi bàn giao mọi chỉnh sửa/PR, xác nhận đủ 5 điểm sau:

1. **Không phình mã & không trùng lặp**: Logic mới đã đạt dạng gọn nhất (~20 dòng không thành 100) và tái sử dụng helper/component/contract sẵn có trong monorepo chưa?
2. **Không boilerplate thừa**: Đã loại sạch wrapper 1-implementation, interface/factory thừa, config *"để dành sau"* và không thêm dependency cho vài dòng code chưa?
3. **Hàm rõ & lối tắt minh bạch**: Mỗi hàm có đúng một trách nhiệm rõ ràng, không chẻ wrapper 2–3 dòng vô ích, và mọi lối tắt có trần giới hạn đều có `// shortcut: <limit>, <when to upgrade>` chưa?
4. **Nguyên vẹn ranh giới an toàn**: Validation, bảo mật (RBAC/IDOR/SSRF/XSS/SQLi/rate-limit), xử lý lỗi chống mất dữ liệu, phân trang và accessibility có đầy đủ 100% không?
5. **Hoàn chỉnh phạm vi & xanh kiểm định**: Mọi caller/test bị ảnh hưởng đã cập nhật, kiểm định (`typecheck`/test liên quan) đạt xanh và không còn tệp thừa?
