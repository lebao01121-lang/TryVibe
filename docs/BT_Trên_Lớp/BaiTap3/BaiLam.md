# Bài 03. Quản lý thời gian

Đồ án: Website thời trang thông minh TryVibe · Fashion Atelier  
Lớp: 23DTHB2  
Nhóm: Nhóm 03  
Kỳ báo cáo: Học kỳ 1 – Năm học 2026–2027 (Tuần 3 – Quản lý thời gian dự án)  
Phiên bản: v1.0 (Đồng bộ 100% với `Nhom_03_QLTGDA.docx` và `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`)

Xem [yêu cầu và tiêu chí chấm](README.md). Bài làm dưới đây đồng bộ hoàn toàn 8 công việc `A`–`H` (5 tuần / 25 ngày làm việc, 6 mốc `M1`–`M6`) với Phiếu thực hành [Nhom_03_QLTGDA.docx](Nhom_03_QLTGDA.docx) và tệp Quản lý chi phí Bài 04 của Nhóm 03.

| Họ và tên | Mã sinh viên | Phần thực hiện | Bằng chứng |
| --- | --- | --- | --- |
| Quan Ngọc Như | 2380601592 | Trưởng nhóm (PM); gom nhóm WBS thành 8 gói tiến độ `A`–`H`, kiểm tra tính thuận–nghịch CPM, thiết lập 6 mốc kiểm soát `M1`–`M6` và phân tích rủi ro trễ mốc | `Nhom_03_QLTGDA.docx` (Mục 1–2, 5); `BaiLam.md` (Mục 1 & đối soát mốc `M1`–`M6`) |
| Lê Bảo | 2380600137 | Lập trình Website & Tích hợp; vẽ sơ đồ mạng AON (`so_do_mang_AON_nhom03.png`), lập biểu đồ Gantt 5 tuần, phân tích nén lịch 3 bước (`D → C → F`) và đối chiếu phụ phí với quỹ dự phòng 2,50 trđ | `so_do_mang_AON_nhom03.png`; `Nhom_03_QLTGDA.docx` (Mục 1, 4); `BaiLam.md` (Mục 1 & Mục 3) |
| Huỳnh Anh Tuấn | 2380602439 | Kỹ sư AI cục bộ; ước lượng 3 điểm PERT `(a, m, b)` cho `A`–`H` (đặc biệt nhánh song song `E` – CatVTON/Ollama 0₫), tính kỳ vọng, phương sai, chỉ số `Z` và xác suất hoàn thành | `Nhom_03_QLTGDA.docx` (Mục 3); `BaiLam.md` (Mục 2 – Ước lượng PERT) |

## Dữ liệu đầu vào

Nguồn và phiên bản: `docs/BT_Trên_Lớp/BaiTap2/WBS_nhóm_3.csv` (Scope Baseline Bài 02), `docs/BT_Trên_Lớp/BaiTap3/Nhom_03_QLTGDA.docx` (Phiếu thực hành Tuần 3 v1.0) và `docs/BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc` (đồng bộ 8 công việc `A`–`H`, 3 thành viên × 25 ngày = 75 ngày công, BAC = 72,50 trđ, dự phòng quản lý = 2,50 trđ).  
Giả định: (1) Lịch làm việc **5 tuần × 5 ngày/tuần = 25 ngày làm việc liên tục** (chưa tính ngày nghỉ lễ hoặc gián đoạn bất khả kháng); (2) Mọi quan hệ phụ thuộc trong mạng AON là **Finish-to-Start (FS)** không có độ trễ âm (`lag = 0`); (3) Sau khi chốt thiết kế `C`, hai nhánh lập trình website bán hàng `D` (TV2 chủ trì) và phát triển cụm gợi ý/thử đồ ảo Local AI `E` (TV3 chủ trì) chạy **song song độc lập** trước khi hội tụ tại bước tích hợp `F`; (4) Trong ước lượng PERT, thời lượng các công việc trên đường tới hạn được giả định độc lập thống kê để cộng phương sai tuyến tính; (5) Đơn giá nhân công tham chiếu từ Bài 04: TV1 = 1,00 tr/ngày, TV2 = 0,90 tr/ngày, TV3 = 0,80 tr/ngày, và kiến trúc Local AI giữ chi phí Cloud API = `0₫`.  
Khác biệt so với kỳ trước: Bài 02 phân rã chi tiết 60 gói lá WBS ở góc độ phạm vi (chưa tính song song và đường găng); sang Bài 03, nhóm gom thành 8 công việc tiến độ chính `A`–`H` phù hợp mô hình triển khai thực tế của 3 thành viên trong 5 tuần (2 cổng Storefront `:3000` & Admin Portal `:3001`, BFF `:4000`, Local AI 0₫), áp dụng CPM (tính thuận–nghịch từ mốc 0), PERT 3 điểm và nén lịch từng bước để làm lịch gốc trực tiếp cho Bài 04 (EVM).

## 1. Mạng AON và CPM (65 điểm)

Vẽ mạng, tính thuận nghịch từ mốc `0`, tìm đường tới hạn và lập lịch Gantt 5 tuần (25 ngày làm việc).

| Mã | Trước | Ngày | ES | EF | LS | LF | Dự trữ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A — Khảo sát & xác định phạm vi website TryVibe | — | 3 | 0 | 3 | 0 | 3 | 0 |
| B — Phân tích yêu cầu SRS, phân quyền RBAC & xóa ảnh 15 phút | A | 3 | 3 | 6 | 3 | 6 | 0 |
| C — Thiết kế UI/UX Quiet Luxury, 10 DB PostgreSQL cô lập & BFF/Local AI 0₫ | B | 4 | 6 | 10 | 6 | 10 | 0 |
| D — Lập trình website bán hàng (Storefront, Admin, Sào 3D, Flash Sale, thanh toán & RMA) | C | 6 | 10 | 16 | 10 | 16 | 0 |
| E — Phát triển gợi ý thời trang thông minh & thử đồ ảo Local AI (CatVTON, xóa ảnh 15p, Ollama) | C | 5 | 10 | 15 | 11 | 16 | 1 |
| F — Tích hợp bán hàng với gợi ý AI & thử đồ ảo (BFF `:4000`, Socket.io, Redis SHA-256) | D; E | 4 | 16 | 20 | 16 | 20 | 0 |
| G — Kiểm thử & sửa lỗi (chức năng, Flash Sale 0% oversell, RBAC/2FA, an toàn AI & UAT) | F | 3 | 20 | 23 | 20 | 23 | 0 |
| H — Hoàn thiện tài liệu vận hành, hướng dẫn sử dụng, nghiệm thu & bàn giao TryVibe | G | 2 | 23 | 25 | 23 | 25 | 0 |

Kết luận và căn cứ: Tổng thời lượng cộng dồn của 8 công việc là `3 + 3 + 4 + 6 + 5 + 4 + 3 + 2 = 30 ngày`, nhờ tổ chức chạy song song `D` (N11–N16) và `E` (N11–N15) sau `C`, tổng thời lượng dự án rút xuống còn **25 ngày làm việc (5 tuần)**. Tính thuận (`EF = ES + Ngày`; tại nút hội tụ `F`, `ES_F = max(EF_D, EF_E) = max(16, 15) = 16`) và tính ngược (`LS = LF − Ngày`; tại nút phân nhánh `C`, `LF_C = min(LS_D, LS_E) = min(10, 11) = 10`) xác định chính xác **7 công việc tới hạn** (`A, B, C, D, F, G, H`, dự trữ `TF = 0`) và **duy nhất 1 công việc có dự trữ** là `E` (`TF = LS − ES = 11 − 10 = 1 ngày`). Căn cứ: Phiếu thực hành [Nhom_03_QLTGDA.docx](Nhom_03_QLTGDA.docx) (Mục 1–2) và Bảng B1/B4 `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`.

### Sơ đồ mạng và biểu đồ Gantt

Chèn sơ đồ hoặc đường dẫn kèm phiên bản: Tệp ảnh sơ đồ mạng AON [so_do_mang_AON_nhom03.png](so_do_mang_AON_nhom03.png) (phiên bản `v1.0`, đã nhúng trực tiếp vào Mục 1 của [Nhom_03_QLTGDA.docx](Nhom_03_QLTGDA.docx)) và sơ đồ Mermaid đối chiếu dưới đây.

```mermaid
flowchart LR
    START(["START (Mốc 0)"]) --> A["A: Khảo sát (3d | 0-3 | TF=0)"]
    A --> B["B: Phân tích SRS (3d | 3-6 | TF=0)"]
    B --> C["C: Thiết kế UI/DB/BFF (4d | 6-10 | TF=0)"]
    C --> D["D: Web bán hàng & RMA (6d | 10-16 | TF=0)"]
    C -.-> E["E: Gợi ý & Thử đồ AI 0₫ (5d | 10-15 | TF=1)"]
    D --> F["F: Tích hợp BFF + AI (4d | 16-20 | TF=0)"]
    E -.-> F
    F --> G["G: Kiểm thử & UAT (3d | 20-23 | TF=0)"]
    G --> H["H: Tài liệu & Bàn giao (2d | 23-25 | TF=0)"]
    H --> END(["END (25 ngày)"])
```

#### Biểu đồ Gantt 5 tuần (25 ngày làm việc & 6 mốc kiểm soát `M1`–`M6`)

| Mã | Phụ trách chính | Tuần 1 (N1–N5) | Tuần 2 (N6–N10) | Tuần 3 (N11–N15) | Tuần 4 (N16–N20) | Tuần 5 (N21–N25) | Mốc kiểm soát |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | TV1 (PH: TV2, TV3) | `N1–N3` (3d) | — | — | — | — | — |
| B | TV1 (PH: TV2, TV3) | `N4–N5` (2d) | `N6` (1d) | — | — | — | **M1 (N6):** Chốt SRS & RBAC |
| C | TV2 (PH: TV1, TV3) | — | `N7–N10` (4d) | — | — | — | **M2 (N10):** Chốt UI/10 DB/AI 0₫ |
| D | TV2 (PH: TV1, TV3) | — | — | `N11–N15` (5d) | `N16` (1d) | — | **M3 (N16):** Chốt Website & AI |
| E | TV3 (PH: TV1) | — | — | `N11–N15` (5d) | *(Dự trữ N16)* | — | **M3 (N15–N16):** Xong Local AI |
| F | TV2 (PH: TV3, TV1) | — | — | — | `N17–N20` (4d) | — | **M4 (N20):** Xong tích hợp E2E |
| G | TV1 (PH: TV2, TV3) | — | — | — | — | `N21–N23` (3d) | **M5 (N23):** Ký UAT & 0 lỗi chặn |
| H | TV1 (PH: TV2, TV3) | — | — | — | — | `N24–N25` (2d) | **M6 (N25):** Nghiệm thu bàn giao |

Đường tới hạn: **`A → B → C → D → F → G → H`** (7 công việc, `TF = 0`).  
Thời lượng dự án: **25 ngày làm việc** (5 tuần).  
Ảnh hưởng nếu một việc trễ hai ngày:
- **Nếu một công việc trên đường tới hạn (`A, B, C, D, F, G, H`) trễ 2 ngày:** Do dự trữ bằng `0`, độ trễ truyền thẳng toàn bộ `2 ngày` sang các công việc và mốc kế tiếp, làm tổng thời lượng dự án tăng từ `25 → 27 ngày` (trễ M6 thêm 2 ngày). Ví dụ nếu `D` trễ 2 ngày (xong cuối N18 thay vì N16), khởi công `F` lùi sang N19, `M4` thành N22, `M5` thành N25 và `M6` thành N27.
- **Nếu công việc `E` (dự trữ = 1 ngày) trễ 2 ngày:** `E` dùng hết `1` ngày dự trữ tự do và vượt thêm `1` ngày (hoàn thành cuối N17 thay vì N15), khiến `E` **chuyển thành đường tới hạn mới (`A → B → C → E → F → G → H`)**, đẩy lùi khởi công `F` sang N18 và làm trễ các mốc **`M3` (mở khóa `F`), `M4` (N20→N21), `M5` (N23→N24), `M6` (N25→N26)** thêm **+1 ngày** (tổng dự án tăng thành `26 ngày`).

## 2. Ước lượng PERT (20 điểm)

Tính kỳ vọng `t_e = (a + 4m + b) / 6`, phương sai `σ² = ((b − a) / 6)²` và xác suất hoàn thành theo hạn nhóm chọn (`T = 27 ngày`, đồng thời so sánh với hạn gốc `25 ngày`).

| Mã | a | m | b | Kỳ vọng | Phương sai |
| --- | --- | --- | --- | --- | --- |
| A *(thuộc đường xét)* | 2 | 3 | 4 | 3,00 | 0,1111 |
| B *(thuộc đường xét)* | 2 | 3 | 4 | 3,00 | 0,1111 |
| C *(thuộc đường xét)* | 3 | 4 | 6 | 4,17 | 0,2500 |
| D *(thuộc đường xét)* | 4 | 6 | 9 | 6,17 | 0,6944 |
| E *(nhánh song song — không cộng vào đường xét)* | 4 | 5 | 8 | 5,33 | 0,4444 |
| F *(thuộc đường xét)* | 3 | 4 | 6 | 4,17 | 0,2500 |
| G *(thuộc đường xét)* | 2 | 3 | 5 | 3,17 | 0,2500 |
| H *(thuộc đường xét)* | 1 | 2 | 3 | 2,00 | 0,1111 |

Kết luận và căn cứ: Các công việc kỹ thuật có rủi ro cao (`D` khóa giữ tồn Flash Sale & webhook sandbox, `E` tinh chỉnh VRAM CatVTON 4 GB, `C` thiết kế 10 DB, `F` tích hợp realtime, `G` sửa lỗi UAT) có khoảng bi quan `b` lệch phải so với `m`, nên kỳ vọng đường tới hạn (`25,67 ngày`) lớn hơn thời lượng định mức CPM (`25 ngày`). Nhờ chọn hạn cam kết an toàn có đệm `2 ngày` (`T = 27 ngày`), xác suất hoàn thành đúng hạn đạt **84,13%**, trong khi nếu giữ cứng hạn `25 ngày` mà không dự phòng/nén lịch thì xác suất chỉ đạt **30,85%** — đây là căn cứ định lượng để nhóm lập kế hoạch nén lịch ở Mục 3 và theo dõi sát EVM ở Bài 04. Căn cứ: Mục 3 [Nhom_03_QLTGDA.docx](Nhom_03_QLTGDA.docx).

Đường đang xét: **`A → B → C → D → F → G → H`** (đường tới hạn gồm 7 công việc; không cộng phương sai của nhánh song song `E`).  
Tổng kỳ vọng: `T_E = 3,00 + 3,00 + 4,17 + 6,17 + 4,17 + 3,17 + 2,00 = 154 / 6 ≈ 25,67 ngày`.  
Độ lệch chuẩn: `Σσ² = (4 + 4 + 9 + 25 + 9 + 9 + 4) / 36 = 64 / 36 = 16 / 9 ≈ 1,7778` → `σ = √(16 / 9) = 4 / 3 ≈ 1,33 ngày`.  
Hạn: **`27 ngày`** *(có 2 ngày đệm so với lịch kế hoạch 25 ngày; đối chiếu thêm hạn gốc `25 ngày`)*.  
Z: `Z = (27 − 25,6667) / 1,3333 = +1,00` *(với hạn gốc 25 ngày: `Z = (25 − 25,6667) / 1,3333 = −0,50`)*.  
Xác suất: **`P(T ≤ 27) = Φ(+1,00) = 84,13%`** *(với hạn gốc 25 ngày: `P(T ≤ 25) = Φ(−0,50) = 30,85%`; với hạn 28 ngày: `Z = +1,75 → 95,99%`)*.  
Giới hạn của cách ước lượng: (1) PERT cổ điển chỉ tính xác suất trên **một đường tới hạn duy nhất**, chưa phản ánh hiện tượng **hội tụ đường song song (merge bias)** tại nút `F` khi nhánh `E` (`t_e = 5,33`, `b = 8`) có xác suất vượt `D` làm kéo dài thực tế; (2) Giả định thời lượng các công việc độc lập thống kê có thể bị vi phạm vì cùng 3 thành viên tham gia xuyên suốt và lỗi kỹ thuật ở `C` dễ lan sang `D`/`F`/`G`; (3) Ba điểm `(a, m, b)` vẫn mang tính chủ quan nếu thiếu dữ liệu lịch sử thực tế, nên cần kết hợp theo dõi EVM hằng tuần.

## 3. Nén lịch (15 điểm)

Đề xuất phương án nén lịch giảm **3 ngày** (`25 → 22 ngày`), ưu tiên chi phí tăng thêm thấp nhất trên đường tới hạn hiện hành, bảo vệ chất lượng kiểm thử `G` và kiểm tra lại toàn bộ đường găng sau từng bước.

| Bước | Việc | Chi tăng | Thời gian mới | Quyết định |
| --- | --- | --- | --- | --- |
| Bước 1 | Nén **D** (`6 → 5 ngày`, giảm 1 ngày): TV2 tăng ca + TV3 hỗ trợ song song bộ giả lập webhook VietQR/VNPay & khóa Redis Lua (khớp phương án B8.1 BT04). | +0,90 triệu đồng | 24 ngày *(xuất hiện **2 đường găng song song**: `A–B–C–D–F–G–H` và `A–B–C–E–F–G–H`; dự trữ `E` về `0`)* | **Chấp thuận** — PM đề xuất, PO duyệt (trong quỹ dự phòng quản lý 2,50 trđ). |
| Bước 2 | Nén **C** (`4 → 3 ngày`, giảm 1 ngày): TV2 tái sử dụng bộ token Quiet Luxury & mẫu ERD chuẩn, TV1/TV3 rà soát song song; chọn `C` vì là nút chung của cả 2 đường găng (rẻ hơn nén đồng thời `D + E` = `1,70 trđ`). | +1,10 triệu đồng *(lũy kế 2,00 trđ)* | 23 ngày *(giữ 2 đường găng song song: `A–B–C–D–F–G–H` & `A–B–C–E–F–G–H`)* | **Chấp thuận** — PM & Sponsor duyệt (lũy kế `2,00 trđ ≤ 2,50 trđ` dự phòng). |
| Bước 3 | Nén **F** (`4 → 3 ngày`, giảm 1 ngày): TV2 + TV3 tăng ca ghép nối song song BFF `:4000`, Socket.io & Redis SHA-256 trên kịch bản dựng sẵn từ cuối ngày 16; chọn nút chung `F` và giữ nguyên 3 ngày kiểm thử `G`. | +1,30 triệu đồng *(lũy kế 3,30 trđ)* | 22 ngày *(giữ 2 đường găng song song: `A–B–C–D–F–G–H` & `A–B–C–E–F–G–H`)* | **Chấp thuận có điều kiện** — Cần **Sponsor** ký phiếu CR bổ sung `0,80 trđ` (vượt dự phòng `2,50 trđ`), giữ nguyên `0₫` phí Cloud AI. |

Kết luận và căn cứ: Sau Bước 1 (nén `D` xuống 5 ngày), dự trữ của nhánh `E` giảm từ `1 → 0 ngày` làm phát sinh **đồng thời 2 đường tới hạn song song** (`A–B–C–D–F–G–H` và `A–B–C–E–F–G–H`). Do đó ở Bước 2 và Bước 3, việc nén các công việc chung trên cả hai đường là `C` (`+1,10 trđ`) và `F` (`+1,30 trđ`) tối ưu hơn hẳn việc nén đồng thời `D + E` (`0,90 + 0,80 = +1,70 trđ/ngày`), đồng thời **không cắt ngắn `G` (kiểm thử)** để đảm bảo không hạ chuẩn 0% oversell, bảo mật RBAC/2FA và tự xóa ảnh 15 phút. Tổng phụ phí nén đủ 3 ngày là **3,30 triệu đồng**; nhóm khuyến nghị thực thi **Bước 1–2 (`23 ngày`, `+2,00 trđ`)** trong phạm vi quỹ dự phòng quản lý `2,50 trđ` của Bài 04 và chỉ kích hoạt Bước 3 (`22 ngày`, `+3,30 trđ`) khi Sponsor ký CR phê duyệt tăng ngân sách. Căn cứ: Mục 4–5 [Nhom_03_QLTGDA.docx](Nhom_03_QLTGDA.docx) và Bảng B3/B8 `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`.

## Tệp đính kèm

- `Nhom03_BT03_BaoCao.pdf` *(xuất PDF từ Phiếu thực hành [Nhom_03_QLTGDA.docx](Nhom_03_QLTGDA.docx) và [BaiLam.md](BaiLam.md))*
- `Nhom03_BT03_DuLieu.xlsx` *(bảng tính CPM, PERT, Nén lịch và biểu đồ Gantt 5 tuần – Sheet `CPM_PERT_Gantt`)*
- `so_do_mang_AON_nhom03.png` *(ảnh sơ đồ mạng AON phiên bản `v1.0` đã nhúng trong báo cáo Word)*

## Bài học và việc tiếp theo

| Bài học | Việc cần làm | Phụ trách | Hạn | Cách kiểm tra |
| --- | --- | --- | --- | --- |
| Khi nhánh song song chỉ có dự trữ `1 ngày` (`E`), nén 1 ngày ở `D` lập tức tạo ra **2 đường tới hạn song song** — phải kiểm tra lại toàn bộ đường găng sau mỗi bước nén để tránh nén nhầm việc không làm giảm tổng thời gian. | Gắn cảnh báo tự động trên biểu đồ Gantt và bảng EVM (Bài 04) khi `E` hoặc `D` có dấu hiệu trượt quá `0,5 ngày`, đặc biệt trong Tuần 3 (N11–N16). | Quan Ngọc Như (PM) | Cuối Tuần 3 (N15 — Checkpoint EVM) | Kiểm tra chỉ số `SPI` và ngày hoàn thành thực tế của `D` và `E` tại Mốc `M3` (N16). |
| Xác suất hoàn thành đúng hạn gốc 25 ngày theo PERT chỉ đạt `30,85%` do rủi ro lệch phải ở `D` (Flash Sale / webhook) và `E` (VRAM CatVTON), đòi hỏi có kịch bản dự phòng trước khi vào tuần tích hợp. | Chuẩn bị sớm bộ giả lập webhook sandbox VietQR/VNPay và chốt hàng đợi GPU 4 GB cho CatVTON trước ngày 15 để giữ vững Mốc `M3` (N16) mở khóa `F` đúng sáng ngày 17. | Lê Bảo (TV2) & Huỳnh Anh Tuấn (TV3) | 18h00 Ngày 16 (Mốc M3) | 100% kịch bản Flash Sale 0% oversell, webhook sandbox và tự xóa ảnh 15 phút đạt PASS trước khi khởi công `F`. |
| Nén lịch giúp rút ngắn tiến độ nhưng làm tăng trực tiếp chi phí (`+2,00` đến `+3,30 trđ`), cần gắn chặt thẩm quyền phê duyệt với quỹ dự phòng quản lý `2,50 trđ`. | Đồng bộ 100% lịch `A`–`H` (25 ngày, 6 mốc `M1`–`M6`) sang Bài 04 (Quản lý chi phí & EVM) để tính `BAC`, `PV`, `EV`, `CPI`, `SPI` và `EAC` trên cùng cơ sở. | Cả Nhóm 03 | Tuần 4 (Bài 04 – Quản lý chi phí) | Đối chiếu tổng ngày công `75` ngày (3 TV × 25 ngày) và 6 mốc `M1`–`M6` khớp 100% giữa Bài 03 và Bài 04. |
