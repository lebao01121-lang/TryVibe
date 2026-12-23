# Bài 02. Quản lý phạm vi

Đồ án: Nền tảng thương mại điện tử thời trang tích hợp thử đồ ảo và trợ lý AI nội bộ (TryVibe · Fashion Atelier)  
Lớp: 23DTHB2  
Nhóm: Nhóm 03  
Kỳ báo cáo: Học kỳ 1 – Năm học 2026–2027 (Tháng 11/2026 · Tuần 2 – Quản lý phạm vi)  
Phiên bản: v1.0 (Scope Baseline chốt từ Bài 01 và Bài 02)

Xem [yêu cầu và tiêu chí chấm](README.md). Bài làm dưới đây được hoàn thiện và đối chiếu trực tiếp từ `BT02_ScopeBaseline_nhóm_3.doc`, `WBS_nhóm_3.csv` và `templace_BT01_nhóm_3.doc` của Nhóm 03.

| Họ và tên | Mã sinh viên | Phần thực hiện | Bằng chứng |
| --- | --- | --- | --- |
| Lê Bảo | 2380600137 | Quản lý dự án (PM học phần); biên soạn SOW (Mục 1), Project Charter rút gọn (Mục 2), phân rã nhánh 1.1 & 1.3 trong cây WBS, chuẩn hóa tệp lịch CSV và kiểm tra quy tắc 100% | `BT02_ScopeBaseline_nhóm_3.doc` (Mục 4.1–4.3, 4.5); `WBS_nhóm_3.csv` (nhánh 1.1, 1.3 & đối soát 84 dòng) |
| Quan Ngọc Như | 2380601592 | Business Analyst / QA; phân rã nhánh 1.2 (Khảo sát – Đặc tả SRS – Thiết kế) & nhánh 1.4 (Kiểm thử – UAT), biên soạn Từ điển WBS 9 gói việc trọng tâm và chốt tiêu chí nghiệm thu | `BT02_ScopeBaseline_nhóm_3.doc` (Mục 4.3 nhánh 1.2/1.4, Mục 4.4); `WBS_nhóm_3.csv` (gói `B`–`M`, `AS`–`AY`) |
| Huỳnh Anh Tuấn | 2380602439 | Kỹ sư AI & Triển khai; xác định phạm vi thử đồ ảo (xóa ảnh 15 phút), Trợ lý AI cục bộ 0₫, phân rã nhánh 1.5 (Chuyển đổi – Triển khai) & 1.6 (Bàn giao – Bảo hành), rà soát phụ thuộc FS | `BT02_ScopeBaseline_nhóm_3.doc` (Mục 4.1.2, 4.3 nhánh 1.5/1.6, WP `AA`/`AM`/`BB`); `WBS_nhóm_3.csv` (gói `AA`, `AM`, `AP`, `AZ`–`BD`) |

## Dữ liệu đầu vào

Nguồn và phiên bản: `docs/BT_Trên_Lớp/BaiTap1/templace_BT01_nhóm_3.doc` (Bài 01 – Khởi tạo dự án v1.0, tháng 11/2026), `docs/BT_Trên_Lớp/BaiTap2/BT02_ScopeBaseline_nhóm_3.doc` (Scope Baseline v1.0) và `docs/BT_Trên_Lớp/BaiTap2/WBS_nhóm_3.csv` (84 dòng, 60 gói công việc nút lá, 56 gói có mã lịch `A`–`BD`).  
Giả định: Kế thừa 5 giả định khởi tạo A1–A5 từ Bài 01 — (A1) máy trạm/máy chủ pilot có tối thiểu 16 GB RAM, cụm hạ tầng nền ổn định dưới 3 GiB RAM để vận hành Local Ollama; (A2) bộ phận thiết kế và xưởng đối tác cung cấp kịp tối thiểu 20 mẫu sản phẩm chuẩn ảnh (tỷ lệ 2:3 & 3:4) và bảng size; (A3) các đối tác thanh toán (VietQR/PayOS, VNPay, MoMo) và vận chuyển (GHN, GHTK, AhaMove) cung cấp môi trường Sandbox ổn định; (A4) trình duyệt khách hỗ trợ WebGL 2.0 và HTTPS Camera (có chế độ ảnh phẳng `FlatRackFallback` cho thiết bị yếu); (A5) đại diện kho, đơn hàng, danh mục và xưởng tham gia đủ các buổi duyệt mẫu Sprint và UAT.  
Khác biệt so với kỳ trước: Ở Bài 01, nhóm mới xác lập vấn đề kinh doanh, 5 ràng buộc mở rộng, lựa chọn vòng đời Hybrid và tiêu chí thành công cấp cao; sang Bài 02, nhóm chính thức khóa đường cơ sở phạm vi (Scope Baseline) gồm SOW chi tiết (nêu rõ In-Scope/Out-of-Scope), Project Charter rút gọn, cây WBS 4 cấp đủ 6 nhóm công việc (84 dòng / 60 nút lá / 497 ngày công ước tính sơ bộ), Từ điển WBS cho 9 gói việc trọng tâm và ma trận phụ thuộc FS (`A`–`BD`) làm đầu vào trực tiếp cho Bài 03 (Lập lịch CPM).

## 1. Mô tả công việc (20 điểm)

Nêu kết quả, giới hạn, tiêu chí đạt và phần loại trừ.

| Yêu cầu | Trong phạm vi | Ngoài phạm vi | Cách thử |
| --- | --- | --- | --- |
| 1. Trang Cửa hàng trực tuyến, 3D & thử đồ ảo (`:3000`) | Danh mục sản phẩm, giá treo 3D WebGL (có chế độ ảnh phẳng cho máy yếu), phối đồ theo bộ, phòng thử đồ ảo (tự xóa cứng ảnh khách sau 15 phút, cấm dùng huấn luyện AI), tư vấn size theo số đo, giỏ hàng, đổi trả, đánh giá và hộp chat hỗ trợ. | Ứng dụng di động cài riêng (Native App iOS/Android); bán hàng xuyên biên giới đa tiền tệ và đa thuế quốc tế; livestream bán hàng. | Kiểm thử luồng E2E từ xem 3D → thử đồ ảo → chọn size → thêm giỏ → đặt mua; đo thời gian tải danh mục < 200 ms; kiểm chứng 100% ảnh thử đồ quá 15 phút bị xóa sạch (HTTP 403 khi truy cập công khai) và cảnh 3D tự tạm dừng khi mở camera. |
| 2. Trang Quản trị nội bộ (17 mục) & tồn kho 3 điểm (`:3001`) | Quản trị 4 nhóm / 17 mục: sản phẩm–ảnh chuẩn–bảng size, khuyến mãi, sổ cái thanh toán, tồn kho 3 điểm (Kho trung tâm, Hà Nội, TP.HCM), nhập kho tách hàng đạt/lỗi, điều chuyển 3 điểm, giữ tồn thời gian thực chống bán vượt tồn, đơn hàng–đổi trả và đặt xưởng–công nợ. | Thay thế phần mềm kế toán thuế hoặc hệ thống ERP tài chính tổng thể của doanh nghiệp; tích hợp phần cứng máy tính tiền POS vật lý tại quầy. | Bắn tải đồng thời 100 đơn trên cùng SKU xác nhận 0% bán vượt tồn và 0 deadlock; kiểm tra tự nhả tồn khi đơn hết hạn; kiểm tra tăng/giảm đồng thời 2 điểm kho và chặn mọi lệnh xuất vượt tồn. |
| 3. Cổng Đối tác xưởng may B2B (`:3002`) | Trang web tách biệt cho xưởng may: xác nhận hoặc từ chối đơn đặt may, xem phiếu nhập tách hàng đạt/lỗi, gửi mẫu thiết kế mới và xuất bảng đối soát công nợ theo đúng từng xưởng. | Quy trình quản trị sản xuất nội bộ nhà máy (MES/chấm công công nhân xưởng) hoặc đấu thầu nhà cung cấp quốc tế. | Kiểm thử cô lập dữ liệu (IDOR) xác nhận mỗi xưởng chỉ xem được đơn đặt may, phiếu nhập và công nợ thuộc đúng `supplier_id` của mình; xuất bảng đối soát khớp 100% phiếu nhập hàng đạt. |
| 4. Thanh toán đa kênh, sổ cái & giao vận | Thanh toán VietQR/PayOS, VNPay, MoMo, COD; xác thực chữ ký đối tác; sổ cái ghi nhận thu/hoàn và xử lý minh bạch giao dịch chuyển khoản đến trễ; tạo vận đơn và đồng bộ trạng thái GHN, GHTK, AhaMove; nhắn tin tự động Zalo ZNS và Email. | Cổng thanh toán quốc tế đa ngoại tệ (Stripe/PayPal xuyên biên giới); tự xây đội xe giao nhận riêng. | Kiểm thử tích hợp chữ ký HMAC-SHA256 và mô phỏng Webhook trên Sandbox cho cả giao dịch thành công, lỗi và chuyển khoản trễ; xác nhận không ghi doanh thu ảo khi lỗi và đối chiếu sổ cái khớp 100%. |
| 5. Trợ lý AI cục bộ 0₫, báo cáo & phân quyền 6 vai trò | Chatbot khách chỉ đọc dữ liệu công khai; trợ lý AI nội bộ chạy cục bộ trên máy chủ riêng (phí AI đám mây 0₫), chỉ tạo bản nháp chờ người duyệt; kho tài liệu RAG; báo cáo doanh thu–lợi nhuận tự ẩn giá vốn theo quyền; phân quyền 6 vai trò, 2FA và nhật ký thao tác. | Cho phép AI tự động phê duyệt đơn đặt xưởng hoặc tự duyệt hoàn tiền thật; thuê API LLM đám mây trả phí; tinh chỉnh mô hình AI riêng (chỉ là mở rộng không bắt buộc). | Chạy bộ kiểm định an toàn AI (chặn 100% Prompt Injection lừa lộ giá vốn/PII); kiểm tra AI Telemetry xác nhận chi phí đám mây = 0₫; kiểm thử vượt quyền xác nhận 0% rò rỉ giá vốn và đủ nhật ký thao tác. |
| 6. Dữ liệu đầu kỳ, kiểm thử UAT, đào tạo & bàn giao | Làm sạch và nạp thử ≥ 20 mẫu sản phẩm chuẩn ảnh, bảng size, tồn 3 điểm; kiểm thử chức năng/E2E 3 cổng, chịu tải, bảo mật; UAT 3 nhóm vai trò; kế hoạch mở bán có phương án quay lui; đào tạo, sổ tay vận hành, trực hỗ trợ tuần đầu và bảo hành theo thỏa thuận. | Vận hành dài hạn, bảo trì tính năng phát sinh hoặc chiến dịch quảng cáo trả phí sau thời gian bảo hành đã thỏa thuận. | Đối soát nạp thử khớp 100% tồn kho 3 điểm và giá bán; đạt ≥ 95% test case bắt buộc, 0 lỗi nghiêm trọng mở, ≥ 90% kịch bản UAT đạt; ≥ 90% học viên qua kiểm tra đào tạo; Smoke Test đạt trong 60 phút đầu Go-live và đối soát tuần đầu khớp 100%. |

Kết luận và căn cứ: Toàn bộ 7 nhóm sản phẩm bàn giao chính (SRS đã duyệt, thiết kế dữ liệu & giao diện 3 cổng, nền tảng TryVibe 3 cổng + AI, báo cáo kiểm thử & biên bản UAT, dữ liệu ≥ 20 mẫu sản phẩm & tồn kho 3 điểm, tài liệu đào tạo & sổ tay vận hành, biên bản nghiệm thu bàn giao) đã được khóa chặt ranh giới Trong phạm vi / Ngoài phạm vi kèm tiêu chí nghiệm thu đo lường được (0 lỗi nghiêm trọng, 0% bán vượt tồn, 100% ảnh xóa sau 15 phút, phí AI đám mây 0₫, ≥ 90% UAT đạt). Căn cứ: Mục 4.1.1–4.1.6 trong `BT02_ScopeBaseline_nhóm_3.doc` và Mục 3.1/3.5 trong `templace_BT01_nhóm_3.doc`.

## 2. Tờ trình rút gọn (15 điểm)

Đối chiếu cam kết từ bài 1 và thẩm quyền thay đổi.

| Mục tiêu | Hạn | Ngân sách | Người duyệt |
| --- | --- | --- | --- |
| 1. Khởi tạo, chốt yêu cầu (SRS) và thiết kế nền tảng 3 cổng web, 10 CSDL cô lập & kiến trúc bảo mật/AI cục bộ (nhánh 1.1–1.2) | Mốc cổng Phase 0–1: Chốt yêu cầu (`I`) → Hoàn tất thiết kế & 3 môi trường chạy (`M`); lịch ngày chi tiết lập tại Bài 03 | Ước tính sơ bộ 155 ngày công (50 công Quản lý dự án + 105 công Phân tích & Thiết kế theo CSV; chưa phải Baseline chi phí chính thức) | Ban giám đốc TryVibe (Sponsor) ký Charter; Product Owner (PO) duyệt SRS & mẫu giao diện |
| 2. Xây dựng và tích hợp thông suốt 3 cổng web (Khách `:3000`, Quản trị 17 mục `:3001`, Xưởng `:3002`), giữ tồn 0% oversell, thanh toán/giao vận/Zalo & AI cục bộ 0₫ (nhánh 1.3) | Mốc cổng Phase 2–4: Ghép nối hoàn chỉnh 3 cổng web trên môi trường chạy thử (`AR`); triển khai lặp theo vòng đời Hybrid | Ước tính sơ bộ 225 ngày công phát triển & tích hợp; chi phí API AI đám mây giữ cố định `0₫`; cụm hạ tầng nền < 3 GiB RAM | Trưởng nhóm / PM học phần (Lê Bảo) kiểm soát kỹ thuật; PO duyệt bản demo từng Sprint |
| 3. Kiểm thử E2E/chịu tải/bảo mật/xóa ảnh 15 phút, UAT ≥ 90%, nạp dữ liệu ≥ 20 mẫu, đào tạo và ra mắt mở bán an toàn (nhánh 1.4–1.6) | Mốc cổng Phase 5: Ký duyệt UAT (`AY`) → Đào tạo (`BC`) → Mở bán & trực hỗ trợ tuần đầu (`BB`) → Bàn giao (`BD`) | Ước tính sơ bộ 117 ngày công (60 công Kiểm thử/UAT + 24 công Chuyển đổi/Go-live + 33 công Bàn giao/Bảo hành); tổng dự án sơ bộ 497 ngày công (Baseline chi phí chính thức lập ở Bài 04) | PO & đại diện nghiệp vụ ký UAT; Ban giám đốc TryVibe (Sponsor) duyệt kế hoạch Go-live, quay lui và ký biên bản bàn giao |

Kết luận và căn cứ: Tờ trình rút gọn khớp 100% cam kết từ Bài 01 (vòng đời Hybrid, Ma trận ưu tiên: Chất lượng lõi an toàn & quyền riêng tư 15 phút cố định, Thời gian/Chi phí/Nguồn lực trong biên độ, Phạm vi thứ yếu linh hoạt theo MoSCoW) và tách bạch rõ ước lượng sơ bộ ở Bài 02 với Baseline tiến độ (Bài 03) và ngân sách (Bài 04). Về thẩm quyền thay đổi: PM (Lê Bảo) có quyền điều phối đội dự án và **từ chối mọi yêu cầu ngoài SOW khi chưa có phiếu yêu cầu thay đổi (CR) được duyệt**; mọi CR làm thay đổi phạm vi SOW, mốc cổng lớn, ngân sách hoặc có nguy cơ giảm chuẩn bảo mật/xóa ảnh 15 phút bắt buộc phải đánh giá tác động và trình Ban giám đốc (Sponsor) cùng PO phê duyệt trước khi thực hiện. Căn cứ: Mục 4.2 trong `BT02_ScopeBaseline_nhóm_3.doc` và Mục 3.2, 3.3, 3.5 trong `templace_BT01_nhóm_3.doc`.

## 3. Cây WBS (30 điểm)

Phân rã bốn cấp đến đầu ra có thể giao trách nhiệm (đối chiếu 1–1 đủ 84 dòng từ `WBS_nhóm_3.csv`; ký hiệu `[A]`–`[BD]` là mã lịch trình của 56 gói việc chính, `*(xuyên suốt)*` là 4 gói hỗ trợ không gắn mã lịch).

| Mã | Cha | Cấp | Đầu ra |
| --- | --- | --- | --- |
| 1 | — | 1 | Nền tảng thời trang TryVibe · Fashion Atelier |
| 1.1 | 1 | 2 | Quản lý dự án |
| 1.1.1 | 1.1 | 3 | Khởi tạo và lập kế hoạch dự án [A] |
| 1.1.2 | 1.1 | 3 | Giám sát tiến độ và chi phí *(xuyên suốt)* |
| 1.1.3 | 1.1 | 3 | Kiểm soát thay đổi phạm vi *(xuyên suốt)* |
| 1.1.4 | 1.1 | 3 | Họp cập nhật và báo cáo Ban giám đốc *(xuyên suốt)* |
| 1.2 | 1 | 2 | Phân tích và thiết kế |
| 1.2.1 | 1.2 | 3 | Khảo sát và phân tích nghiệp vụ |
| 1.2.1.1 | 1.2.1 | 4 | Họp khảo sát nghiệp vụ với kho / bán hàng / xưởng [B] |
| 1.2.1.2 | 1.2.1 | 4 | Vẽ hiện trạng và quy trình mục tiêu (AS-IS / TO-BE) [C] |
| 1.2.1.3 | 1.2.1 | 4 | Mô tả luồng mua hàng, thử đồ ảo, thanh toán và đổi trả [D] |
| 1.2.1.4 | 1.2.1 | 4 | Mô tả luồng tồn kho 3 điểm và đặt may xưởng đối tác [E] |
| 1.2.2 | 1.2 | 3 | Đặc tả yêu cầu và danh sách tính năng |
| 1.2.2.1 | 1.2.2 | 4 | Đặc tả tính năng Cửa hàng trực tuyến và thử đồ ảo [F] |
| 1.2.2.2 | 1.2.2 | 4 | Đặc tả tính năng Quản trị nội bộ (sản phẩm, kho, xưởng) [G] |
| 1.2.2.3 | 1.2.2 | 4 | Đặc tả tính năng Trợ lý AI nội bộ, báo cáo và phân quyền [H] |
| 1.2.2.4 | 1.2.2 | 4 | Chốt tiêu chí nghiệm thu và thứ tự ưu tiên với PO [I] |
| 1.2.3 | 1.2 | 3 | Thiết kế kỹ thuật và nền tảng |
| 1.2.3.1 | 1.2.3 | 4 | Thiết kế cơ sở dữ liệu tách theo mảng nghiệp vụ [J] |
| 1.2.3.2 | 1.2.3 | 4 | Thiết kế giao diện 3 cổng web (Khách, Quản trị, Xưởng) [K] |
| 1.2.3.3 | 1.2.3 | 4 | Thiết kế kiến trúc hệ thống, bảo mật và AI cục bộ [L] |
| 1.2.3.4 | 1.2.3 | 4 | Khởi tạo dữ liệu mẫu, khung kết nối và 3 môi trường chạy [M] |
| 1.3 | 1 | 2 | Phát triển và tích hợp |
| 1.3.1 | 1.3 | 3 | Module sản phẩm, bảng size và khuyến mãi |
| 1.3.1.1 | 1.3.1 | 4 | BE – Quản lý sản phẩm, ảnh chuẩn, bảng size và giá [N] |
| 1.3.1.2 | 1.3.1 | 4 | FE – Màn hình quản trị danh mục, ảnh và bộ sưu tập [O] |
| 1.3.1.3 | 1.3.1 | 4 | BE+FE – Chương trình khuyến mãi và mã giảm giá [P] |
| 1.3.1.4 | 1.3.1 | 4 | BE – Tìm kiếm, lọc sản phẩm và gợi ý chọn size [Q] |
| 1.3.2 | 1.3 | 3 | Module tồn kho 3 điểm và đặt hàng xưởng |
| 1.3.2.1 | 1.3.2 | 4 | BE+FE – Nhập kho và tách hàng đạt / hàng lỗi [R] |
| 1.3.2.2 | 1.3.2 | 4 | BE+FE – Điều chuyển hàng giữa 3 kho và cửa hàng [S] |
| 1.3.2.3 | 1.3.2 | 4 | BE+FE – Đơn đặt xưởng may và đối soát công nợ [T] |
| 1.3.2.4 | 1.3.2 | 4 | BE – Giữ tồn kho theo thời gian thực, chống bán vượt tồn [U] |
| 1.3.3 | 1.3 | 3 | Module Cửa hàng, 3D, thử đồ ảo và đặt hàng |
| 1.3.3.1 | 1.3.3 | 4 | BE – Tạo và quản lý giỏ hàng khách trực tuyến [V] |
| 1.3.3.2 | 1.3.3 | 4 | BE – Thêm sản phẩm vào giỏ và kiểm tra tồn theo size [W] |
| 1.3.3.3 | 1.3.3 | 4 | BE – Sửa số lượng, xóa món hoặc hủy giỏ hàng [X] |
| 1.3.3.4 | 1.3.3 | 4 | FE – Trang Cửa hàng, giá treo 3D và phối đồ [Y] |
| 1.3.3.5 | 1.3.3 | 4 | FE – Màn hình giỏ hàng và gợi ý chọn size [Z] |
| 1.3.3.6 | 1.3.3 | 4 | FE – Phòng thử đồ ảo (tự xóa ảnh sau 15 phút) [AA] |
| 1.3.3.7 | 1.3.3 | 4 | BE+FE – Áp mã giảm giá và tính phí vận chuyển [AB] |
| 1.3.3.8 | 1.3.3 | 4 | BE+FE – Xác nhận địa chỉ và thông tin khách mua [AC] |
| 1.3.3.9 | 1.3.3 | 4 | BE+FE – Tạo đơn hàng, giữ tồn kho và chọn thanh toán [AD] |
| 1.3.3.10 | 1.3.3 | 4 | BE+FE – Theo dõi trạng thái đơn và gửi thông báo tự động [AE] |
| 1.3.3.11 | 1.3.3 | 4 | BE+FE – Yêu cầu đổi trả, kiểm định hàng hoàn và hoàn tiền [AF] |
| 1.3.4 | 1.3 | 3 | Module khách hàng, đánh giá và Cổng xưởng đối tác |
| 1.3.4.1 | 1.3.4 | 4 | BE+FE – Hồ sơ khách hàng, sổ địa chỉ và đánh giá [AG] |
| 1.3.4.2 | 1.3.4 | 4 | BE+FE – Trang đối tác xưởng (nhận đơn, gửi mẫu, công nợ) [AH] |
| 1.3.5 | 1.3 | 3 | Module thanh toán, sổ cái và giao vận |
| 1.3.5.1 | 1.3.5 | 4 | BE+FE – Thanh toán mã QR (VietQR/PayOS), VNPay, MoMo, COD [AI] |
| 1.3.5.2 | 1.3.5 | 4 | BE+FE – Sổ cái thanh toán và xử lý chuyển khoản đến trễ [AJ] |
| 1.3.5.3 | 1.3.5 | 4 | BE+FE – Tạo vận đơn và đồng bộ trạng thái GHN/GHTK/AhaMove [AK] |
| 1.3.6 | 1.3 | 3 | Module báo cáo doanh thu và Trợ lý AI nội bộ |
| 1.3.6.1 | 1.3.6 | 4 | BE+FE – Báo cáo doanh thu, lợi nhuận (ẩn giá vốn theo quyền) [AL] |
| 1.3.6.2 | 1.3.6 | 4 | BE+FE – Chatbot khách hàng, Trợ lý AI nội bộ và kho tài liệu [AM] |
| 1.3.7 | 1.3 | 3 | Module tài khoản, phân quyền và nhật ký |
| 1.3.7.1 | 1.3.7 | 4 | BE – Đăng nhập, phân quyền 6 vai trò, xác thực 2 lớp và nhật ký [AN] |
| 1.3.7.2 | 1.3.7 | 4 | FE – Quản lý nhân sự, phân quyền và tra cứu nhật ký thao tác [AO] |
| 1.3.8 | 1.3 | 3 | Tích hợp đối tác và hệ thống đầu–cuối |
| 1.3.8.1 | 1.3.8 | 4 | Tích hợp dịch vụ thử đồ AI, tự xóa ảnh 15 phút và AI cục bộ [AP] |
| 1.3.8.2 | 1.3.8 | 4 | Tích hợp cổng thanh toán, vận chuyển và nhắn tin Zalo ZNS [AQ] |
| 1.3.8.3 | 1.3.8 | 4 | Ghép nối thông suốt cả 3 trang web trên môi trường chạy thử [AR] |
| 1.4 | 1 | 2 | Kiểm thử và chấp nhận |
| 1.4.1 | 1.4 | 3 | Chuẩn bị kiểm thử |
| 1.4.1.1 | 1.4.1 | 4 | Lập kế hoạch và kịch bản kiểm thử Cửa hàng, thử đồ, thanh toán [AS] |
| 1.4.1.2 | 1.4.1 | 4 | Lập kịch bản kiểm thử Quản trị, kho 3 điểm, xưởng và Trợ lý AI [AT] |
| 1.4.2 | 1.4 | 3 | Thực thi kiểm thử |
| 1.4.2.1 | 1.4.2 | 4 | Kiểm thử chức năng, kiểm thử tự động 3 trang web và hồi quy [AU] |
| 1.4.2.2 | 1.4.2 | 4 | Kiểm thử chịu tải 100 đơn cùng lúc và hiệu năng đồ họa 3D [AV] |
| 1.4.2.3 | 1.4.2 | 4 | Kiểm thử bảo mật, phân quyền, an toàn AI và xóa ảnh 15 phút [AW] |
| 1.4.3 | 1.4 | 3 | Nghiệm thu người dùng (UAT) |
| 1.4.3.1 | 1.4.3 | 4 | Chuẩn bị dữ liệu và tổ chức dùng thử (UAT) cho 3 nhóm vai trò [AX] |
| 1.4.3.2 | 1.4.3 | 4 | Sửa lỗi tồn đọng và ký biên bản nghiệm thu dùng thử [AY] |
| 1.5 | 1 | 2 | Chuyển đổi và triển khai |
| 1.5.1 | 1.5 | 3 | Dữ liệu và môi trường vận hành |
| 1.5.1.1 | 1.5.1 | 4 | Làm sạch, kiểm tra ảnh chuẩn và nạp thử dữ liệu 20+ mẫu sản phẩm [AZ] |
| 1.5.2 | 1.5 | 3 | Chuyển đổi và ra mắt hệ thống |
| 1.5.2.1 | 1.5.2 | 4 | Lập kế hoạch mở bán, đóng gói và phương án quay về bản cũ [BA] |
| 1.5.2.2 | 1.5.2 | 4 | Triển khai ra mắt, kiểm tra nhanh và trực hỗ trợ tuần đầu [BB] |
| 1.6 | 1 | 2 | Bàn giao và bảo hành |
| 1.6.1 | 1.6 | 3 | Đào tạo và tài liệu |
| 1.6.1.1 | 1.6.1 | 4 | Soạn tài liệu và hướng dẫn sử dụng cho nhân viên và xưởng may [BC] |
| 1.6.1.2 | 1.6.1 | 4 | Soạn sổ tay xử lý sự cố, bảng theo dõi hệ thống và bàn giao [BD] |
| 1.6.2 | 1.6 | 3 | Hỗ trợ bảo hành sau ra mắt *(xuyên suốt)* |

Kết luận và căn cứ: Cây WBS phân rã theo sản phẩm bàn giao đủ 4 cấp và đủ 6 nhóm công việc chuẩn (`1.1`–`1.6`), gồm đúng **84 dòng**: `1` nút gốc Cấp 1 (`Summary`), `23` nhóm quản lý (`6` Cấp 2 + `17` Cấp 3 `ControlAccount`) và `60` gói công việc nút lá (`5` Cấp 3 + `55` Cấp 4 `WorkPackage`, trong đó `56` gói có mã lịch `A`–`BD` và `4` gói hỗ trợ xuyên suốt). 100% (`84/84`) dòng thuộc phạm vi `InScope = Yes`, không đưa bất kỳ hạng mục Out-of-Scope nào vào cây. Căn cứ: Mục 4.3 `BT02_ScopeBaseline_nhóm_3.doc` và `WBS_nhóm_3.csv`.

## 4. Từ điển (20 điểm)

Mô tả 9 gói công việc trọng tâm (vượt mức tối thiểu 8 gói) có thể giao trách nhiệm và kiểm chứng trực tiếp, trích nguyên bản từ Mục 4.4 `BT02_ScopeBaseline_nhóm_3.doc` và đối chiếu số ngày công từ `WBS_nhóm_3.csv`.

| Mã | Việc | Phụ trách | Tiêu chí | Công |
| --- | --- | --- | --- | --- |
| 1.1.1 (A) | Khởi tạo và lập kế hoạch dự án: họp khởi động, chốt Charter rút gọn, kế hoạch phạm vi–tiến độ sơ bộ và phân công vai trò *(điểm bắt đầu, tiền đề của B)*. | Project Manager | Ban giám đốc ký Charter; đội dự án xác nhận kế hoạch v0.1. | 6 |
| 1.2.1.1 (B) | Họp khảo sát nghiệp vụ với kho / bán hàng / xưởng: thu thập khó khăn thực tế và quy tắc giá, bảng size, đổi trả, tồn kho 3 điểm, công nợ xưởng *(sau A)*. | Business Analyst | Tối thiểu 3 buổi họp theo nhóm vai trò; có biên bản ký xác nhận. | 6 |
| 1.2.3.1 (J) | Thiết kế cơ sở dữ liệu tách theo mảng nghiệp vụ: thiết kế bảng dữ liệu riêng cho sản phẩm, kho 3 điểm, đơn hàng, thanh toán, xưởng, khách và AI *(sau I)*. | Database Designer | Sơ đồ dữ liệu được duyệt; tách riêng dữ liệu nhạy cảm và hỗ trợ sao lưu. | 12 |
| 1.3.2.4 (U) | BE – Giữ tồn kho theo thời gian thực, chống bán vượt tồn: khóa tạm số lượng khi khách đặt mua và tự hoàn trả tồn kho nếu đơn hết hạn chưa thanh toán *(sau R; S)*. | Backend Developer | Không bán quá tồn khi 100 người đặt cùng lúc; tự nhả tồn khi hết hạn. | 8 |
| 1.3.3.6 (AA) | FE – Phòng thử đồ ảo (tự xóa ảnh sau 15 phút): cho phép khách tải ảnh hoặc dùng camera thử đồ, hiển thị đếm ngược tự xóa ảnh sau 15 phút *(sau Z; X)*. | Frontend Developer | Tạm dừng cảnh 3D khi mở camera; ảnh cá nhân không hiển thị công khai. | 6 |
| 1.3.3.9 (AD) | BE+FE – Tạo đơn hàng, giữ tồn kho và chọn thanh toán: chốt đơn hàng, khóa tồn kho an toàn và chuyển khách sang bước thanh toán đã chọn *(sau AC; U)*. | Developer | Tạo đơn không trùng mã; khóa tồn kho đồng bộ; không mất dữ liệu đơn. | 8 |
| 1.3.6.2 (AM) | BE+FE – Chatbot khách hàng, Trợ lý AI nội bộ và kho tài liệu: hộp chat khách chỉ đọc dữ liệu công khai; trợ lý nội bộ tra cứu kho tài liệu cập nhật trực tiếp và tạo nháp chờ duyệt *(sau U; AL)*. | Developer | Chạy trên máy chủ riêng (phí đám mây 0₫); chặn lừa AI tiết lộ dữ liệu mật. | 10 |
| 1.4.2.1 (AU) | Kiểm thử chức năng, kiểm thử tự động 3 trang web và hồi quy: chạy kiểm thử đơn vị, kiểm thử trên trình duyệt thật cho cả 3 cổng web và kiểm tra lại sau khi sửa lỗi *(sau AR; AS; AT)*. | QA Engineer | Tối thiểu 95% tình huống bắt buộc đạt; 0 lỗi nghiêm trọng còn mở. | 14 |
| 1.5.2.2 (BB) | Triển khai ra mắt, kiểm tra nhanh và trực hỗ trợ tuần đầu: cài đặt hệ thống chính thức, nạp dữ liệu thật, kiểm tra nhanh toàn luồng và trực hỗ trợ tuần đầu *(sau AZ; BA; BC)*. | Deployment Lead | Kiểm tra nhanh đạt trong 60 phút đầu; đối soát tuần đầu khớp 100%. | 8 |

Kết luận và căn cứ: Cả 9 gói công việc đại diện xuyên suốt từ khởi tạo (`1.1.1`), khảo sát (`1.2.1.1`), thiết kế CSDL (`1.2.3.1`), các lõi rủi ro kỹ thuật cao nhất (`1.3.2.4` giữ tồn 0% oversell, `1.3.3.6` thử đồ xóa ảnh 15 phút, `1.3.3.9` chốt đơn, `1.3.6.2` Trợ lý AI cục bộ 0₫), kiểm thử tự động (`1.4.2.1`) đến ra mắt (`1.5.2.2`) đều có vai trò chịu trách nhiệm duy nhất, tiêu chí nghiệm thu đo được, phụ thuộc rõ ràng và tổng công 9 gói trọng tâm = **78 ngày công**. Căn cứ: Mục 4.4 `BT02_ScopeBaseline_nhóm_3.doc` và `WBS_nhóm_3.csv`.

## 5. Tệp lịch (10 điểm)

Ghi đầy đủ ngày công (`EffortPersonDays`), thời lượng (`DurationDays`) và quan hệ xong-trước-bắt-đầu-sau (`Predecessors` – FS) cho toàn bộ **56 gói việc có mã lịch (`A`–`BD`)** khớp 100% với tệp `WBS_nhóm_3.csv`.

| Mã lịch | Trước | Công | Thời lượng |
| --- | --- | --- | --- |
| A (1.1.1) | — | 6 | 3 |
| B (1.2.1.1) | A | 6 | 3 |
| C (1.2.1.2) | B | 8 | 4 |
| D (1.2.1.3) | C | 8 | 4 |
| E (1.2.1.4) | C | 5 | 3 |
| F (1.2.2.1) | D | 10 | 5 |
| G (1.2.2.2) | E | 8 | 4 |
| H (1.2.2.3) | C | 6 | 3 |
| I (1.2.2.4) | F;G;H | 8 | 4 |
| J (1.2.3.1) | I | 12 | 6 |
| K (1.2.3.2) | I | 14 | 7 |
| L (1.2.3.3) | I | 8 | 4 |
| M (1.2.3.4) | J;L | 12 | 5 |
| N (1.3.1.1) | J;M | 10 | 5 |
| O (1.3.1.2) | K;N | 8 | 4 |
| P (1.3.1.3) | N;K | 10 | 5 |
| Q (1.3.1.4) | N | 4 | 2 |
| R (1.3.2.1) | J;M;K | 8 | 4 |
| S (1.3.2.2) | R | 7 | 4 |
| T (1.3.2.3) | R | 7 | 4 |
| U (1.3.2.4) | R;S | 8 | 4 |
| V (1.3.3.1) | M;Q | 4 | 2 |
| W (1.3.3.2) | V | 6 | 3 |
| X (1.3.3.3) | W | 5 | 3 |
| Y (1.3.3.4) | K;V | 10 | 5 |
| Z (1.3.3.5) | Y;W | 4 | 2 |
| AA (1.3.3.6) | Z;X | 6 | 3 |
| AB (1.3.3.7) | AA;P | 6 | 3 |
| AC (1.3.3.8) | AB;AG | 5 | 3 |
| AD (1.3.3.9) | AC;U | 8 | 4 |
| AE (1.3.3.10) | AD | 5 | 3 |
| AF (1.3.3.11) | AD | 8 | 4 |
| AG (1.3.4.1) | J;M;K | 8 | 4 |
| AH (1.3.4.2) | T;K | 8 | 4 |
| AI (1.3.5.1) | AD | 8 | 4 |
| AJ (1.3.5.2) | AI | 6 | 3 |
| AK (1.3.5.3) | AE | 6 | 3 |
| AL (1.3.6.1) | AD;N;K | 8 | 4 |
| AM (1.3.6.2) | U;AL | 10 | 5 |
| AN (1.3.7.1) | M | 10 | 5 |
| AO (1.3.7.2) | K;AN | 8 | 4 |
| AP (1.3.8.1) | AA;AM | 6 | 3 |
| AQ (1.3.8.2) | AI;AK | 6 | 3 |
| AR (1.3.8.3) | AF;AJ;AH;AQ;AP;AO | 12 | 5 |
| AS (1.4.1.1) | F;I | 10 | 5 |
| AT (1.4.1.2) | G;H | 6 | 3 |
| AU (1.4.2.1) | AR;AS;AT | 14 | 6 |
| AV (1.4.2.2) | AR | 8 | 4 |
| AW (1.4.2.3) | AR;AN;AP | 6 | 3 |
| AX (1.4.3.1) | AU;AV;AW | 10 | 4 |
| AY (1.4.3.2) | AX | 6 | 2 |
| AZ (1.5.1.1) | AY | 12 | 5 |
| BA (1.5.2.1) | AY | 4 | 2 |
| BB (1.5.2.2) | AZ;BA;BC | 8 | 3 |
| BC (1.6.1.1) | AY | 12 | 5 |
| BD (1.6.1.2) | BC;BB | 6 | 3 |

Kết luận và căn cứ: Toàn bộ **56 gói việc có mã lịch (`A`–`BD`)** có tổng ngày công = **438 ngày công** và tổng cộng dồn thời lượng tuần tự = **214 ngày** (thời lượng lịch thực tế khi chạy song song và đường găng CPM được tính ở Bài 03). Ngoài ra có **4 gói hỗ trợ xuyên suốt** không gắn `ScheduleID` (`1.1.2` = 24 công, `1.1.3` = 8 công, `1.1.4` = 12 công, `1.6.2` = 15 công; tổng = **59 ngày công**), nâng tổng công toàn dự án đúng bằng `438 + 59 = 497` ngày công. Chuỗi phụ thuộc FS điển hình của luồng mua hàng được mô hình liền mạch: `V → W → X → Y → Z → AA → AB → AC → AD → AE → AF`; kiểm tra đồ thị phụ thuộc cho thấy 0 tham chiếu thiếu và 0 chu trình lặp. Căn cứ: `WBS_nhóm_3.csv` và Mục 4.3 `BT02_ScopeBaseline_nhóm_3.doc`.

## 6. Kiểm tra (5 điểm)

Chứng minh quy tắc 100% và không cộng lặp trên toàn bộ 6 nhánh cấp 2 của `WBS_nhóm_3.csv`.

| Nhánh | Tổng gói lá | Sai lệch |
| --- | --- | --- |
| 1.1 Quản lý dự án | 4 gói lá · 50 ngày công (1 gói lịch `A` = 6 công; 3 gói xuyên suốt = 44 công) | 0 |
| 1.2 Phân tích và thiết kế | 12 gói lá · 105 ngày công (12 gói lịch `B`–`M`) | 0 |
| 1.3 Phát triển và tích hợp | 31 gói lá · 225 ngày công (31 gói lịch `N`–`AR`) | 0 |
| 1.4 Kiểm thử và chấp nhận | 7 gói lá · 60 ngày công (7 gói lịch `AS`–`AY`) | 0 |
| 1.5 Chuyển đổi và triển khai | 3 gói lá · 24 ngày công (3 gói lịch `AZ`–`BB`) | 0 |
| 1.6 Bàn giao và bảo hành | 3 gói lá · 33 ngày công (2 gói lịch `BC`–`BD` = 18 công; 1 gói bảo hành `1.6.2` = 15 công) | 0 |
| **Tổng cộng (1 – Toàn dự án)** | **60 gói lá · 497 ngày công (56 gói lịch = 438 công; 4 gói xuyên suốt = 59 công)** | **0** |

Kết luận và căn cứ: Cây WBS đạt **100% quy tắc phạm vi và 0% cộng lặp**, chứng minh bằng 5 kiểm tra định lượng trên `WBS_nhóm_3.csv`: (1) `84/84` dòng đều có `InScope = Yes` (không lọt hạng mục ngoài phạm vi); (2) `0` nút mồ côi (`ParentCode` của mọi dòng `1.x` đều tồn tại trong cột `WBSCode`); (3) toàn bộ `24` nút cha (`1` Summary + `23` ControlAccount) đều để trống cột `EffortPersonDays`, `DurationDays`, `ScheduleID`, `Predecessors` (`0` giá trị cộng lặp); (4) `56/56` mã lịch `ScheduleID` là duy nhất và `0` mã tiền nhiệm (`Predecessors`) bị thiếu; (5) tổng 6 nhánh cấp 2 (`4+12+31+7+3+3 = 60` gói lá; `50+105+225+60+24+33 = 497` ngày công) khớp tuyệt đối với tổng toàn bảng (sai lệch = `0`). Căn cứ: Mục 4.5 `BT02_ScopeBaseline_nhóm_3.doc` và kiểm tra tự động trên `WBS_nhóm_3.csv`.

**Cách kiểm tra tổng khối lượng của các gói con**: Trên bảng tính mở `WBS_nhóm_3.csv` (dòng `2:85`, cột `D` = `Type`, cột `J` = `EffortPersonDays`, cột `A` = `WBSCode`, cột `M` = `InScope`), thực hiện 4 bước đối chiếu: (1) Tính tổng công từng nhánh cấp 2 chỉ trên nút lá bằng `=SUMIFS($J$2:$J$85, $D$2:$D$85, "WorkPackage", $A$2:$A$85, "1.1.*")` (tương tự cho `1.2.*` đến `1.6.*`); (2) Xác nhận không cộng lặp ở nút cha bằng `=COUNTIFS($D$2:$D$85, "<>WorkPackage", $J$2:$J$85, "<>")` phải trả về `0`; (3) Xác nhận toàn bộ gói nằm trong phạm vi bằng `=COUNTIF($M$2:$M$85, "Yes") = COUNTA($A$2:$A$85)` (`84 = 84`); (4) Tính chênh lệch `=SUM(6 nhánh cấp 2) - SUM($J$2:$J$85)` phải đúng bằng `0` (`497 - 497 = 0`).

## Tệp đính kèm

- `Nhom03_BT02_BaoCao.pdf` *(xuất PDF từ báo cáo Scope Baseline `BT02_ScopeBaseline_nhóm_3.doc` và `BaiLam.md`)*
- `Nhom03_BT02_WBS.csv` *(bản nộp chuẩn hóa 84 dòng từ `WBS_nhóm_3.csv`)*

## Bài học và việc tiếp theo

| Bài học | Việc cần làm | Phụ trách | Hạn | Cách kiểm tra |
| --- | --- | --- | --- | --- |
| Tách bạch sớm danh mục Ngoài phạm vi (Out-of-Scope) và quy trình phiếu CR giúp khóa kỳ vọng Sponsor/PO và chặn Scope Creep trước khi lập trình. | Thiết lập sổ theo dõi yêu cầu thay đổi (Change Log) và áp dụng biểu mẫu CR cho mọi đề xuất phát sinh ngoài SOW (như App di động hay POS vật lý). | Lê Bảo (PM) | Trước khi khởi động phân tích chi tiết (Tuần 3) | Có tệp Change Log khởi tạo trong kho tài liệu dự án; 100% yêu cầu ngoài SOW đều qua phiếu CR. |
| Chỉ gắn ngày công (`EffortPersonDays`) và mã lịch (`ScheduleID`) ở đúng 60 nút lá giúp tổng hợp tự động không bị cộng lặp và tách rõ 4 gói xuyên suốt khỏi đường găng. | Dùng trực tiếp 56 gói lịch (`A`–`BD`) và cột `Predecessors` từ `WBS_nhóm_3.csv` để vẽ mạng AON, tính đường găng CPM và biểu đồ Gantt ở Bài 03. | Lê Bảo & Huỳnh Anh Tuấn | Tuần 3 (Bài 03 – Quản lý thời gian) | Mạng AON/CPM khớp 100% mã `A`–`BD` và quan hệ FS; tổng thời gian dự án và dự trữ tự do được kiểm chứng. |
| Các tiêu chí nghiệm thu định lượng (0% oversell ở 100 đơn, xóa ảnh 15 phút, phí AI 0₫, ẩn giá vốn) cần gắn ngay vào bộ kịch bản kiểm thử từ sớm để tránh dồn lỗi cuối kỳ. | Lập bảng ước lượng chi phí BAC/EVM (Bài 04) khớp WBS và chuẩn hóa bộ kịch bản kiểm thử sớm cho 9 gói việc trọng tâm trong Từ điển WBS. | Quan Ngọc Như (BA/QA) | Tuần 4 (Bài 04 – Quản lý chi phí & chuẩn bị test) | Tổng chi phí công việc khớp BAC không tính trùng; 9/9 gói trọng tâm đều có tiêu chí kiểm thử đối chiếu được. |
