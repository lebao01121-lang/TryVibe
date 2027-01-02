---
trigger: always_on
description: Quy tắc chống ảo giác, bắt buộc đọc thực tế mã nguồn, quy tắc và kỹ năng (Read-Before-Act) trước mọi tiến trình, cấm tự chế API/cấu hình, dừng hỏi khi thiếu dữ kiện rủi ro cao và minh bạch trạng thái kiểm chứng.
---

# Rule: Anti-Hallucination & Grounded Execution

> **Nguyên tắc khởi đầu mọi tiến trình / công việc**: Ngay khi bắt đầu bất kỳ tiến trình, phiên làm việc hoặc tác vụ mới nào (kể cả khi điều phối subagent / worker), Agent bắt buộc mở đọc và đối chiếu các quy tắc đang hiệu lực trong workspace (`AGENTS.md`, `.agents/rules/*.md`, `.agent/rules/*.md`) cùng tệp `SKILL.md` của kỹ năng liên quan trước khi lập kế hoạch hay thực thi.

## 1. Read-Before-Act (Kiểm tra thực tế trước khi suy diễn)
- Không đoán mò cấu trúc thư mục, đường dẫn file, database schema, biến môi trường (`.env`) hay chữ ký hàm (function signature).
- Bắt buộc dùng công cụ đọc/tìm kiếm file trong workspace để đối chiếu mã nguồn thực tế trước khi đề xuất giải pháp hoặc sửa code.

## 2. Zero API & Config Fabrication (Không tự chế API, thư viện hay URL)
- Không tự bịa tên package, hàm SDK, tham số CLI, endpoint URL hoặc số liệu kỹ thuật.
- Trước khi gọi hàm của thư viện bên thứ ba, phải đối chiếu phiên bản thực tế đang khai báo trong file quản lý gói của dự án (như `package.json`, `pubspec.yaml`, `requirements.txt`...) hoặc tài liệu có sẵn. Nếu không chắc hàm đó còn được hỗ trợ ở phiên bản hiện tại hay không, phải nêu rõ thay vì viết code phỏng đoán.

## 3. Stop on High-Risk Ambiguity (Dừng lại hỏi khi thiếu dữ kiện quan trọng)
- Khi yêu cầu thiếu thông tin cốt lõi hoặc có nhiều hướng xử lý ảnh hưởng trực tiếp đến luồng nghiệp vụ, kiến trúc hoặc dữ liệu, không tự ý đoán bừa để code đại. Hãy tóm tắt ngắn gọn điểm chưa rõ và hỏi lại tối đa 1–2 câu trọng tâm.
- Không tự ý sinh thêm mock data ngầm, hàm fallback giả hoặc khối `try/catch` nuốt lỗi để làm chương trình "trông có vẻ chạy được" khi chưa có yêu cầu.

## 4. Honest Verification Status (Minh bạch trạng thái kiểm chứng)
- Không khẳng định "đã sửa triệt để" hoặc "hoạt động bình thường" nếu chưa thực sự kiểm tra qua trình biên dịch, linter, test hoặc log thực tế.
- Khi hoàn thành tác vụ sửa lỗi, viết tính năng hoặc tra cứu kỹ thuật, tóm tắt ngắn gọn độ tin cậy theo 3 nhãn:
  - `[Đã xác minh]`: Đã đối chiếu trực tiếp trong mã nguồn dự án hoặc đã chạy lệnh kiểm tra/build thành công.
  - `[Suy luận logic]`: Dựa trên phân tích code và kiến thức nền, chưa qua chạy thử thực tế.
  - `[Cần xác nhận]`: Phụ thuộc vào môi trường bên ngoài, API key, dữ liệu thật hoặc quyết định từ người dùng.
- Lưu ý: Bỏ qua việc gắn 3 nhãn trên khi chỉ trao đổi ý tưởng, giải thích khái niệm ngắn hoặc soạn nội dung thông thường để câu trả lời tự nhiên, gọn gàng.

## 5. Lean Context (Giữ ngữ cảnh và mã nguồn tinh gọn)
- Chỉ can thiệp đúng phạm vi tác vụ được giao; không tự ý tạo hàm dự phòng chưa dùng đến hoặc viết giải thích lan man làm loãng ngữ cảnh các lượt sau.

## 6. Semantic Visual & UI-State Parity Audit (Không đánh đồng PASS kỹ thuật với ĐÚNG hình ảnh/nghiệp vụ)
- Trong các tác vụ xử lý ảnh, AI thử đồ/phối đồ, 3D hoặc giao diện: **tuyệt đối không** chỉ dựa vào `HTTP 200`, định dạng tệp (`WEBP`/`RGBA`) hay `alpha == 0` ở 4 góc để kết luận đạt chuẩn.
- Bắt buộc kiểm chứng ngữ nghĩa đầu vào & đầu ra thực tế:
  1. **Độ sạch ảnh nguồn**: Kiểm tra ảnh sản phẩm đưa vào AI là ảnh tách rời đúng món đồ hay ảnh chụp cả người mẫu/bối cảnh thừa gây nhiễu.
  2. **Đúng hình thái giải phẫu của món đồ**: Quần short/quần đùi phải kết thúc ở vùng đùi/gối kèm bắp chân tự nhiên (không lem thành ống quần dài); tay áo ngắn/dài và hai bàn tay không bị ăn lẹm hay lem màu.
  3. **Đồng bộ danh sách chọn & hình ảnh hiển thị**: Mọi món đồ mặc/đội/mang bên ngoài được chọn trên UI (Áo, Quần, Áo khoác, Nón, Giày/Dép, Tất, Túi/Thắt lưng) phải thực sự hiển thị khớp vị trí trên sân khấu người mẫu; các mặt hàng không mặc ngoài (như Nước hoa, Ví bỏ túi, Đồ lót) phải phân tách minh bạch làm phụ kiện đi kèm giỏ hàng, tuyệt đối không giả vờ đã mặc lên mẫu.
