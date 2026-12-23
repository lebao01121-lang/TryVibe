# Bài 04. Quản lý chi phí

Đồ án: Website thời trang thông minh (TryVibe · Fashion Atelier)  
Lớp: 23DTHB2  
Nhóm: Nhóm 03  
Kỳ báo cáo: Cuối tuần 3 (hết ngày 15 / 25 ngày làm việc) · Học kỳ 1 – Năm học 2026–2027  
Phiên bản: v1.0 (Cost Baseline & đánh giá EVM cuối Tuần 3)

Xem [yêu cầu và tiêu chí chấm](README.md). Bài làm dưới đây được hoàn thiện và đối chiếu trực tiếp 100% từ tệp `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc` (Phần B: B1–B8 và Phần C: C1) của Nhóm 03.

| Họ và tên | Mã sinh viên | Phần thực hiện | Bằng chứng |
| --- | --- | --- | --- |
| Quan Ngọc Như | 2380601592 | TV1 — Trưởng nhóm (PM), phụ trách khảo sát, phân tích, thiết kế & kiểm thử (chủ trì gói `A`, `B`, `G`, `H`); tổng hợp dự toán nhân công – chi phí khác – `BAC`, đo lường EVM cuối tuần 3 (`PV`, `EV`, `AC`, `CV`, `SV`, `CPI`, `SPI`, `EAC`) và lập kế hoạch hành động kiểm soát | `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc` (Mục B1–B8; gói `A`, `B`, `G`, `H`; danh sách kiểm tra & ghi chú) |
| Lê Bảo | 2380600137 | TV2 — Phụ trách lập trình website bán hàng & quản trị (`Storefront :3000`, `Admin Portal :3001`) và tích hợp hệ thống `BFF (:4000)` (chủ trì gói `C`, `D`, `F`); dự toán hạ tầng SSL/VPS staging, sandbox thanh toán VietQR/VNPay/MoMo và giải pháp giữ đường tới hạn tại gói `D` | `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc` (Mục B1–B5, B7.3, B8.1, B8.3; gói `C`, `D`, `F`) |
| Huỳnh Anh Tuấn | 2380602439 | TV3 — Phụ trách phát triển tính năng gợi ý thời trang thông minh & AI thử đồ ảo (`CatVTON`, Tư vấn size, Mix & Match, `Local AI Ollama 0₫`) (chủ trì gói `E`, hỗ trợ `D` & `F`); dự toán điện vận hành Local GPU RTX, bộ ảnh mẫu 3:4 và phân tích tài chính 3 năm (`NPV`, `ROI`, hoàn vốn) | `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc` (Mục B1–B5, B7.4, B8.2, Phần C & C1; gói `E`) |

## Dữ liệu đầu vào

Nguồn và phiên bản: `docs/BT_Trên_Lớp/BaiTap4/BT04_QuanLyChiPhi_TryVibe_nhom_3.doc` (Phiên bản v1.0 — Phần B: Mục B1–B8 & Phần C: Mục C1, GVHD: ThS. Nguyễn Mạnh Hùng), đồng bộ 100% với lịch trình Quản lý thời gian dự án Tuần 3 (`5 tuần / 25 ngày làm việc`, 8 công việc `A–H`, 6 mốc `M1 (N6)`, `M2 (N10)`, `M3 (N15–16)`, `M4 (N20)`, `M5 (N23)`, `M6 (N25)`, đường tới hạn `A–B–C–D–F–G–H` dài 25 ngày, công việc `E` có 1 ngày dự trữ).  
Giả định: Đơn vị tiền thống nhất là **triệu đồng** (làm tròn 2 chữ số thập phân cho giá trị tiền và `%`, 4 chữ số thập phân cho `CPI` và `SPI`). Phạm vi gồm trọn bộ 8 công việc `A–H` đến nghiệm thu bàn giao (chưa xét nghỉ lễ/gián đoạn ngoài dự kiến, không gồm quảng cáo trả phí sau go-live). Mỗi thành viên tham gia đủ **25 ngày công** (tổng **75 ngày công**); chi phí nhân công (`67,50 triệu đồng`) là **chi phí cơ hội quy đổi** tách bạch với **5,00 triệu đồng tiền thực chi / khấu hao thiết bị** ở Mục B3; kiến trúc 100% Local AI (`Ollama + CatVTON`) giữ phí API đám mây = `0,00 triệu đồng (0₫)`. Trong tuần 3 (`N11–N16`) khi `D` và `E` chạy song song, áp dụng quy ước kế toán chi phí (không đổi lịch gốc 25 ngày): 6 ngày của `TV1` theo dõi tiến độ, hỗ trợ kỹ thuật và rà soát `D` ngày 16 được phân bổ `4 ngày` vào `D` và `2 ngày` vào `E`; ngày 16 (ngày dự trữ của `E`), `TV3` rà soát `E` hỗ trợ liên kết được phân bổ `1 ngày` vào `D`.  
Khác biệt so với kỳ trước: Ở Bài 03 (Quản lý thời gian), nhóm mới chốt mạng công việc `A–H`, thời lượng 25 ngày, đường tới hạn `A–B–C–D–F–G–H` và dự trữ 1 ngày của `E`; sang Bài 04, nhóm xác lập chính thức **Ngân sách cơ sở (`BAC = 72,50 triệu đồng`)** tách riêng với **Dự phòng quản lý (`2,50 triệu đồng`, tổng kinh phí `75,00 triệu đồng`)**, đo lường hiệu suất thực tế **EVM tại cuối Tuần 3 (hết ngày 15)** (`PV = 43,56`, `EV = 40,24`, `AC = 44,00`, `EAC ≈ 79,27 triệu đồng`) và đánh giá hiệu quả tài chính khai thác 3 năm (`NPV ≈ +75,98 triệu đồng`, `ROI ≈ 146,67%`, hoàn vốn đơn giản `≈ 1,46 năm`).

## 1. Ước lượng (25 điểm)

So sánh COCOMO với dự toán ngày công, giải thích giả định.

| Gói | Người phụ trách | Ngày công từng người | Đơn giá | Chi khác | Tổng |
| --- | --- | --- | --- | --- | --- |
| `A` — Khảo sát và xác định phạm vi website TryVibe (`N1–N3`, 3 ngày) | TV1 (Quan Ngọc Như) · PH: TV2, TV3 | 9 công (`TV1: 3; TV2: 3; TV3: 3`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `8,10 tr`) | `0,00 tr` | `8,10 tr` |
| `B` — Phân tích yêu cầu & chức năng SRS Storefront/Admin, RBAC, xóa ảnh 15 phút (`N4–N6`, 3 ngày) | TV1 (Quan Ngọc Như) · PH: TV2, TV3 | 9 công (`TV1: 3; TV2: 3; TV3: 3`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `8,10 tr`) | `0,00 tr` | `8,10 tr` |
| `C` — Thiết kế UI/UX Quiet Luxury, CSDL PostgreSQL cô lập & kiến trúc BFF/Local AI 0₫ (`N7–N10`, 4 ngày) | TV2 (Lê Bảo) · PH: TV1, TV3 | 12 công (`TV1: 4; TV2: 4; TV3: 4`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `10,80 tr`) | `0,40 tr` *(tên miền & SSL staging)* | `11,20 tr` |
| `D` — Lập trình website bán hàng TryVibe: Storefront, Admin Portal, Sào 3D, giỏ hàng, giữ tồn Flash Sale, thanh toán & RMA (`N11–N16`, 6 ngày) | TV2 (Lê Bảo) · PH: TV1, TV3 | 11 công (`TV1: 4; TV2: 6; TV3: 1`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `10,20 tr`) | `1,00 tr` *(VPS staging `0,40` + sandbox TT `0,60`)* | `11,20 tr` |
| `E` — Phát triển gợi ý thời trang thông minh & thử đồ ảo: Mix & Match, tư vấn size, CatVTON xóa ảnh 15p & Local Ollama (`N11–N15`, 5 ngày) | TV3 (Huỳnh Anh Tuấn) · PH: TV1 | 7 công (`TV1: 2; TV2: 0; TV3: 5`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `6,00 tr`) | `1,20 tr` *(điện GPU RTX `0,70` + ảnh mẫu 3:4 `0,50`; Cloud AI `0,00`)* | `7,20 tr` |
| `F` — Tích hợp website bán hàng với gợi ý AI & thử đồ ảo: BFF `:4000`, Socket.io, Redis SHA-256 cache, thanh toán & thông báo (`N17–N20`, 4 ngày) | TV2 (Lê Bảo) · PH: TV3, TV1 | 12 công (`TV1: 4; TV2: 4; TV3: 4`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `10,80 tr`) | `0,60 tr` *(CI/test tải & sandbox Zalo ZNS)* | `11,40 tr` |
| `G` — Kiểm thử và sửa lỗi: chức năng, chịu tải Flash Sale 0% oversell, RBAC/2FA, an toàn AI, tự xóa ảnh 15p & UAT (`N21–N23`, 3 ngày) | TV1 (Quan Ngọc Như) · PH: TV2, TV3 | 9 công (`TV1: 3; TV2: 3; TV3: 3`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `8,10 tr`) | `1,30 tr` *(điện thoại test `0,80` + webcam HD & đèn `0,50`)* | `9,40 tr` |
| `H` — Hoàn thiện tài liệu vận hành, hướng dẫn sử dụng, nghiệm thu và bàn giao nền tảng TryVibe (`N24–N25`, 2 ngày) | TV1 (Quan Ngọc Như) · PH: TV2, TV3 | 6 công (`TV1: 2; TV2: 2; TV3: 2`) | `1,00 / 0,90 / 0,80` tr/ngày (Nhân công: `5,40 tr`) | `0,50 tr` *(in ấn tài liệu UAT & bàn giao)* | `5,90 tr` |
| **Tổng cộng — Ngân sách cơ sở (`BAC`)** | **3 thành viên (`25 ngày / 5 tuần`)** | **75 công (`25 / 25 / 25`)** | **BQ `0,90 tr/công` (`67,50 tr` nhân công)** | **`5,00 tr` (tiền thực chi)** | **`72,50 tr`** |
| **Dự phòng quản lý** *(theo dõi riêng ngoài `BAC`)* | TV1 (Quan Ngọc Như – PM) phê duyệt giải ngân | — | `~3,45% BAC` cho rủi ro GPU/AI & tích hợp | — | **`2,50 tr` → Tổng kinh phí: `75,00 tr`** |

Kết luận và căn cứ: Tổng ngân sách cơ sở **`BAC = 72,50 triệu đồng`** được cấu thành từ `67,50 triệu đồng` nhân công quy đổi (`75 ngày công`: TV1 `25 ngày × 1,00 = 25,00 tr`; TV2 `25 ngày × 0,90 = 22,50 tr`; TV3 `25 ngày × 0,80 = 20,00 tr`, mặt bằng thực tập sinh/junior cao cấp theo vai trò PM-BA-QA / Full-stack TS / AI Python) cộng `5,00 triệu đồng` chi phí khác thực chi (`1,50 + 1,20 + 1,30 + 1,00 + 0,00`), phân bổ vừa khít 100% vào 8 công việc `A–H` (`8,10 + 8,10 + 11,20 + 11,20 + 7,20 + 11,40 + 9,40 + 5,90 = 72,50 tr`, ví dụ gói `D = 4×1,00 + 6×0,90 + 1×0,80 + 1,00 = 11,20 tr`), không cộng trùng hai lần giữa chi phí nguồn lực và ngân sách công việc. Quỹ dự phòng quản lý `2,50 triệu đồng` nằm ngoài `BAC`, nâng tổng kinh phí dự kiến lên **`75,00 triệu đồng`**. Căn cứ: Mục B2, B3, B4 trong `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`.

### Dự toán theo COCOMO

Quy mô và căn cứ: Đối chiếu tham khảo theo mô hình **Basic COCOMO** cho phạm vi sản phẩm ở Mục B1 của `BT04` (2 cổng Web `Storefront :3000` & `Admin Portal :3001`, tầng `BFF :4000`, các nghiệp vụ danh mục/Sào 3D/giỏ hàng/giữ tồn kho Flash Sale/thanh toán/RMA và mô-đun ghép nối gợi ý thời trang + thử đồ ảo Local AI `Ollama + CatVTON`), khối lượng mã nguồn logic nghiệp vụ viết mới thuần túy (không tính mã thư viện mở, cấu hình và tài nguyên mô hình pre-trained) được ước tính ở mức giả định **`3,0 KLOC`** (`3.000` dòng lệnh logic cốt lõi).  
Hệ số đã chọn: Chế độ **Organic** của Basic COCOMO `'81` (nhóm nhỏ `3` thành viên phối hợp trực tiếp, bài toán thương mại điện tử có đặc tả SRS rõ ràng, công nghệ quen thuộc) với hệ số chuẩn **`a = 2,4`** và **`b = 1,05`** theo công thức $PM = a \times (\text{KLOC})^b$.  
Số người-tháng: $PM = 2,4 \times (3,0)^{1,05} \approx 2,4 \times 3,1698 \approx \mathbf{7,61 \text{ người-tháng}}$ *(nếu tính riêng phần lõi MVP tinh gọn `1,5 KLOC` sau khi trừ các thành phần có sẵn thì $PM = 2,4 \times (1,5)^{1,05} \approx 3,67 \text{ người-tháng}$)*.  
Cách đổi ra ngày công: Áp dụng quy ước lịch làm việc trong Mục B1 của `BT04` (`5 ngày làm việc/tuần`, tương đương **`20 ngày công / 1 người-tháng`** theo tháng chuẩn 4 tuần): $7,61 \times 20 \approx \mathbf{152,2 \text{ ngày công}}$ *(với mức `1,5 KLOC` tương ứng $3,67 \times 20 \approx 73,5 \text{ ngày công}$)*.  
Giải thích chênh lệch giữa hai cách tính: Dự toán phân rã theo công việc (`Bottom-up`) của nhóm tại `BT04` chốt **`75,00 ngày công`** (`3,75 người-tháng`), thấp hơn khoảng `50,7%` so với mức COCOMO truyền thống ở `3,0 KLOC` (`152,2 ngày công`) vì 3 lý do thực tế: (1) COCOMO `'81` giả định lập trình thủ công từ tầng thấp, trong khi dự án TryVibe tái sử dụng hệ sinh thái framework hiện đại (`Next.js`, `NestJS`, `PostgreSQL`, `Redis`) cùng trọng số mô hình mở có sẵn (`CatVTON`, `Local Ollama`) giúp rút ngắn mạnh ngày công tự code mà vẫn giữ phí Cloud AI = `0₫`; (2) đồ án chịu ràng buộc thời gian cố định (`Time-boxed 5 tuần = 25 ngày × 3 người = 75 ngày công`) với phạm vi được kiểm soát chặt theo `MoSCoW`; và (3) COCOMO chỉ phản ánh hao phí nhân sự, nên nhóm dùng dự toán `Bottom-up` (`67,50 tr` nhân công + `5,00 tr` chi phí thực chi hạ tầng GPU/sandbox/thiết bị = `BAC 72,50 tr`) làm đường cơ sở chính thức để kiểm soát EVM sát thực tế hơn.

## 2. Giá trị thu được (30 điểm)

Chốt một ngày, tính PV, EV, AC, CV, SV, CPI, SPI, EAC và giải thích.

*Thời điểm chốt đánh giá:* **Cuối tuần 3 (hết ngày 15 / 25 ngày làm việc)** · *Trạng thái khối lượng từng gói (Mục B5):* `A` (`8,10 tr`: KH `100%`, TT `100%`); `B` (`8,10 tr`: KH `100%`, TT `100%`); `C` (`11,20 tr`: KH `100%`, TT `100%`); `D` (`11,20 tr`: KH `80%`, TT `60%`); `E` (`7,20 tr`: KH `100%`, TT `85%`); `F` (`11,40 tr`: `0%`); `G` (`9,40 tr`: `0%`); `H` (`5,90 tr`: `0%`).

| Chỉ số | Phép tính | Đơn vị | Nhận xét |
| --- | --- | --- | --- |
| **`PV`** *(Giá trị kế hoạch)* | `8,10×100% + 8,10×100% + 11,20×100% + 11,20×80% + 7,20×100% + 0 + 0 + 0 = 8,10 + 8,10 + 11,20 + 8,96 + 7,20 = 43,56` | `triệu đồng` | Ngân sách kế hoạch cần hoàn thành tính đến hết ngày 15 (tương đương `60,08%` tổng `BAC = 72,50 tr`; theo lịch `A, B, C, E` xong `100%` và `D` đạt `80%`). |
| **`EV`** *(Giá trị thu được)* | `8,10×100% + 8,10×100% + 11,20×100% + 11,20×60% + 7,20×85% + 0 + 0 + 0 = 8,10 + 8,10 + 11,20 + 6,72 + 6,12 = 40,24` | `triệu đồng` | Giá trị khối lượng thực tế đã làm được hết ngày 15 (`55,50% BAC`); hụt `3,32 tr` so với kế hoạch do `D` mới đạt `60%` (thiếu `2,24 tr`) và `E` đạt `85%` (thiếu `1,08 tr`). |
| **`AC`** *(Chi phí thực tế)* | `Nhân công quy đổi 15 ngày (15,00 + 13,50 + 12,00 = 40,50) + Chi khác thực chi (C: 0,40 + D: 1,20 + E: 1,50 + cọc G: 0,40 = 3,50) = 44,00` | `triệu đồng` | Ghi nhận cùng thời điểm hết ngày 15 và cùng cơ sở tính với `BAC`; chi khác phát sinh thêm `+0,20 tr` kiểm thử sandbox thanh toán ở `D` và `+0,30 tr` điện tinh chỉnh GPU ở `E`. |
| **`CV`** *(Chênh lệch chi phí)* | `EV − AC = 40,24 − 44,00 = −3,76` | `triệu đồng` | `CV < 0` cho thấy chi phí thực tế đã bỏ ra đang vượt giá trị công việc hoàn thành **`3,76 triệu đồng`**. |
| **`SV`** *(Chênh lệch tiến độ)* | `EV − PV = 40,24 − 43,56 = −3,32` | `triệu đồng` | `SV < 0` phản ánh giá trị khối lượng hoàn thành đang thấp hơn kế hoạch **`3,32 triệu đồng`** (đơn vị tiền, không phải số ngày chậm trực tiếp). |
| **`CPI`** *(Hiệu suất chi phí)* | `EV / AC = 40,24 / 44,00 ≈ 0,9145` | `hệ số` *(lần)* | `CPI < 1`: mỗi `1,00 đồng` chi phí bỏ ra mới tạo được xấp xỉ **`0,91 đồng`** (`0,9145`) giá trị công việc hoàn thành. |
| **`SPI`** *(Hiệu suất tiến độ)* | `EV / PV = 40,24 / 43,56 ≈ 0,9238` | `hệ số` *(lần)* | `SPI < 1`: tốc độ hoàn thành khối lượng tích lũy mới đạt xấp xỉ **`92,38%`** so với kế hoạch cuối tuần 3. |
| **`EAC`** *(Dự báo tổng chi phí)* | `BAC / CPI = 72,50 / (40,24 / 44,00) ≈ 79,27` | `triệu đồng` | Giả định hiệu suất chi phí `CPI ≈ 0,9145` tiếp diễn đến hết dự án; dự báo vượt `BAC` (`72,50 tr`) **`6,77 triệu đồng`** (vượt quỹ dự phòng quản lý `2,50 tr`; chưa cộng dự phòng quản lý vào `EAC`). |

Kết luận và căn cứ: Tại cuối tuần 3 (hết ngày 15), dự án đồng thời chậm tiến độ nhẹ (`SPI ≈ 0,9238`, `SV = −3,32 triệu đồng`) và vượt chi phí (`CPI ≈ 0,9145`, `CV = −3,76 triệu đồng`). Xét trên sơ đồ mạng CPM 25 ngày: gói `D` (`N11–N16`) nằm trên đường tới hạn `A–B–C–D–F–G–H` (`dự trữ = 0 ngày`), chậm `20%` khối lượng do xung đột khóa giữ tồn kho đồng thời (`distributed locking` trên Redis/PostgreSQL) cho kịch bản Flash Sale `0% oversell` và chậm bàn giao cấu hình webhook sandbox VietQR/VNPay; trong khi gói `E` (`N11–N15`) chậm `15%` do nghẽn VRAM GPU RTX khi chạy thử đồ ảo `CatVTON` trên vải lụa/linen và tinh chỉnh cơ chế tự xóa ảnh `15 phút`, nhưng `E` vẫn còn **`1 ngày dự trữ` (ngày 16)**. Vì cả `CPI` và `SPI` đều trên `0,91` và còn `10 ngày` làm việc (`N16–N25`), nhóm hoàn toàn có khả năng hồi phục trong ngày 16 để mở khóa `F` đúng sáng ngày 17 và giữ mốc bàn giao `M6` (ngày 25) trong trần `75,00 triệu đồng`. Căn cứ: Mục B5, B6, B7, B8 trong `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`.

## 3. Tài chính (35 điểm)

Ghi căn cứ giả định, tính NPV, ROI và hoàn vốn.

*Giả định dòng tiền khai thác (Phần C):* Chi toàn bộ tổng kinh phí dự kiến **`75,00 triệu đồng`** (`BAC 72,50 tr + dự phòng quản lý 2,50 tr`) tại thời điểm `0` để phát triển & bàn giao nền tảng trong 5 tuần. Các dòng tiền `Cuối năm 1`, `Cuối năm 2`, `Cuối năm 3` là **dòng tiền thuần** sau khi đã trừ chi phí vận hành/bảo trì (hưởng lợi thế phí API Cloud AI = `0₫`), không trừ chi phí vận hành hai lần.

| Kỳ | Tiền thuần | Hệ số (`r = 10%`) | Hiện giá (`PV`) | Lũy kế *(chưa CK / có CK)* |
| --- | --- | --- | --- | --- |
| **Thời điểm `0`** *(Đầu tư ban đầu)* | `−75,00 tr` | `1,0000` *(1 / 1,1⁰)* | `−75,00 tr` *(`−75,0000`)* | `−75,00 tr` / `−75,00 tr` |
| **Cuối năm `1`** *(Mở bán, tăng chuyển đổi nhờ thử đồ ảo & tư vấn size)* | `+45,00 tr` | `0,9091` *(1 / 1,1¹)* | `+40,91 tr` *(`+40,9091`)* | `−30,00 tr` / `−34,09 tr` |
| **Cuối năm `2`** *(Khách quay lại, gợi ý Mix & Match, giảm đổi trả RMA)* | `+65,00 tr` | `0,8264` *(1 / 1,1²)* | `+53,72 tr` *(`+53,7190`)* | `+35,00 tr` / `+19,63 tr` |
| **Cuối năm `3`** *(Khai thác ổn định kho đa điểm & Flash Sale, Local AI 0₫)* | `+75,00 tr` | `0,7513` *(1 / 1,1³)* | `+56,35 tr` *(`+56,3486`)* | `+110,00 tr` / **`+75,98 tr`** |

Kết luận và căn cứ: Phương án khai thác thương mại nền tảng **Website Thời trang Thông minh TryVibe · Fashion Atelier** trong chu kỳ 3 năm đạt hiệu quả tài chính rất khả quan trên cả 3 chỉ tiêu: giá trị hiện tại thuần dương lớn (`NPV ≈ +75,98 triệu đồng > 0`), tỷ suất sinh lời đơn giản cao (`ROI ≈ 146,67%` trong 3 năm — mỗi `1,00 đồng` vốn đầu tư tạo ra khoảng `1,47 đồng` lợi nhuận thuần tích lũy) và thời gian thu hồi vốn nhanh (`≈ 1,46 năm`, dưới một nửa chu kỳ phân tích 3 năm) nhờ tối ưu tỷ lệ chuyển đổi, giảm chi phí đổi trả lệch size và tiết kiệm hoàn toàn phí gọi API AI đám mây (`0₫`). Căn cứ: Phần C và Mục C1 trong `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`.

Suất chiết khấu và căn cứ: **`r = 10%/năm`** — mức lãi suất tham chiếu phản ánh chi phí cơ hội của nguồn vốn đầu tư và mức bù rủi ro triển khai dự án thương mại điện tử thời trang tích hợp AI trong chu kỳ khai thác 3 năm.  
NPV: $\text{NPV} = -75,00 + \frac{45,00}{1,1} + \frac{65,00}{1,1^2} + \frac{75,00}{1,1^3} = -75,00 + 40,9091 + 53,7190 + 56,3486 \approx \mathbf{+75,98 \text{ triệu đồng}}$ *(tính chính xác không làm tròn trung gian; $\text{NPV} > 0 \Rightarrow$ dự án khả thi về tài chính)*.  
ROI: Tổng lợi ích dòng tiền thuần 3 năm $= 45,00 + 65,00 + 75,00 = 185,00 \text{ triệu đồng}$; vốn đầu tư ban đầu $= 75,00 \text{ triệu đồng} \Rightarrow \text{ROI}_{\text{đơn giản}} = \frac{185,00 - 75,00}{75,00} \times 100\% = \frac{110,00}{75,00} \times 100\% \approx \mathbf{146,67\%}$ *(cho kỳ 3 năm, chưa chiết khấu)*.  
Thời gian hoàn vốn: Cuối năm 1 dòng tiền lũy kế chưa chiết khấu còn âm `−30,00 triệu đồng`, năm 2 thu thuần `+65,00 triệu đồng` (lũy kế đạt `+35,00 triệu đồng`). Nếu giả định dòng tiền năm 2 thu đều trong năm, **thời gian hoàn vốn đơn giản** $= 1 + \frac{30,00}{65,00} \approx \mathbf{1,46 \text{ năm}}$ *(~1 năm 5,5 tháng)*; nếu chỉ xét tại các mốc cuối năm thì dự án **hoàn vốn vào cuối năm 2** *(tham chiếu theo dòng tiền chiết khấu 10% thu đều cũng hoàn vốn trong năm 2 tại $1 + 34,0909 / 53,7190 \approx 1,63 \text{ năm}$)*.

## 4. Công thức (10 điểm)

Đối chiếu tổng và thử thay một đầu vào.

| Ô nhập | Giá trị cũ | Giá trị mới | Kết quả |
| --- | --- | --- | --- |
| **Đối chiếu tổng chéo `BAC`** (`Nhân công B2 + Chi khác B3` so với `SUM(A:H)` ở B4) | `B2 (67,50) + B3 (5,00) = 72,50 tr` | `SUM(A:H) = 8,10 + 8,10 + 11,20 + 11,20 + 7,20 + 11,40 + 9,40 + 5,90 = 72,50 tr` | **Chênh lệch = `0,00 tr`** (khớp 100%; dự phòng quản lý `2,50 tr` tách ngoài `BAC` → Tổng kinh phí `= 75,00 tr`, đảm bảo không cộng trùng 2 lần). |
| **Thử thay `% thực tế gói D`** tại bảng EVM B5 (giả sử `D` hoàn thành đúng kế hoạch cuối ngày 15, giữ nguyên `AC = 44,00 tr`) | `60%` (`EV_D = 6,72 tr` → `Tổng EV = 40,24 tr`) | `80%` (`EV_D = 8,96 tr` → `Tổng EV = 42,48 tr`) | `CV` cải thiện từ `−3,76` lên **`−1,52 tr`**; `SV` từ `−3,32` lên **`−1,08 tr`**; `CPI` từ `0,9145` lên **`0,9655`**; `SPI` từ `0,9238` lên **`0,9752`**; dự báo `EAC` giảm mạnh từ `79,27` xuống **`75,09 tr`** (xấp xỉ trần `75,00 tr`). |
| **Thử thay `Chi phí thực tế AC`** cuối tuần 3 (giả sử kiểm soát không phát sinh `+0,50 tr` vượt chi sandbox `D` & điện GPU `E`) | `44,00 tr` | `43,50 tr` | `CV` cải thiện từ `−3,76` lên **`−3,26 tr`**; `CPI` tăng từ `0,9145` lên **`0,9251`**; dự báo `EAC` giảm từ `79,27` xuống **`78,37 tr`** (giảm `0,90 tr` chi phí dự báo cuối kỳ). |
| **Thử thay `Suất chiết khấu r`** tại bảng Tài chính Phần C (kiểm tra độ nhạy lãi suất vốn tăng thêm `+2%/năm`) | `10%/năm` | `12%/năm` | Tổng hiện giá dòng tiền thu 3 năm giảm từ `150,98 tr` xuống `145,38 tr` (`40,18 + 51,82 + 53,38`) → **`NPV` giảm từ `+75,98 tr` xuống `+70,38 tr`** (vẫn `> 0` an toàn); `ROI` đơn giản (`146,67%`) và hoàn vốn chưa chiết khấu (`1,46 năm`) không đổi. |

Kết luận và căn cứ: Các công thức liên kết bảng tính (`BAC = SUM(Nhân công) + SUM(Chi khác) = SUM(Ngân sách A..H)`, `PV = SUM(Ngân sách_i × %KH_i)`, `EV = SUM(Ngân sách_i × %TT_i)`, `CV = EV − AC`, `SV = EV − PV`, `CPI = EV / AC`, `SPI = EV / PV`, `EAC = BAC / CPI` và `NPV = CF₀ + SUM(CF_t / (1+r)^t)`) đều khớp tổng chéo `0,00` sai số. Phép thử độ nhạy chỉ ra biến số nhạy cảm nhất tại cuối tuần 3 là **`% hoàn thành thực tế của công việc D` trên đường tới hạn**: chỉ cần khắc phục xong độ trễ `20%` của `D` trong ngày 16 là `EAC` lập tức kéo về sát trần kinh phí `75,00 triệu đồng`, đồng thời dự án vẫn giữ `NPV` dương cao (`+70,38 tr`) ngay cả khi lãi suất chiết khấu tăng lên `12%/năm`. Căn cứ: Mục B4, B5, B6, B8 và Phần C1 trong `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`.

## Tệp đính kèm

- Nhom03_BT04_BaoCao.pdf *(xuất từ `BT04_QuanLyChiPhi_TryVibe_nhom_3.doc`)*
- Nhom03_BT04_DuLieu.xlsx

## Bài học và việc tiếp theo

| Bài học | Việc cần làm | Phụ trách | Hạn | Cách kiểm tra |
| --- | --- | --- | --- | --- |
| Công việc `D` nằm trên đường tới hạn (`dự trữ = 0 ngày`) nên chậm `20%` khối lượng do xung đột khóa giữ tồn kho Flash Sale & chậm webhook sandbox sẽ trực tiếp đe dọa lịch khởi công `F` và đẩy `EAC` vượt `BAC` | Dồn lực chốt hoàn thành `40%` còn lại của `D` bằng khóa Redis atomic theo mã SKU kết hợp rollback PostgreSQL và bộ giả lập webhook VietQR/VNPay; `TV3` hỗ trợ lập trình & rà soát chức năng ưu tiên song song ngay trong ngày 16 | `TV2 — Lê Bảo` *(chủ trì)*, `TV3 — Huỳnh Anh Tuấn` *(hỗ trợ)* | `18h00 Ngày 16` *(mốc `M3`)* | `TV1 (PM/QA)` kiểm thử tải kịch bản Flash Sale xác nhận `0% oversell`, luồng thanh toán/RMA chạy thông suốt và `D` đạt `100%` để mở khóa `F` đúng sáng ngày 17 |
| Xử lý thử đồ ảo `CatVTON` độ phân giải cao trên vải lụa/linen dễ gây nghẽn VRAM GPU cục bộ và tăng chi phí điện tinh chỉnh (`+0,30 tr` ở gói `E`) nếu chưa giới hạn hàng đợi & bộ nhớ đệm | Tận dụng `1 ngày dự trữ` của `E` (ngày 16) để chốt hàng đợi GPU tuần tự tối ưu VRAM, bật cache `SHA-256` trên Redis, hoàn tất tác vụ tự xóa ảnh sau `15 phút` và ưu tiên hoàn thiện vững bộ gợi ý chuẩn trước khi mở rộng nâng cao | `TV3 — Huỳnh Anh Tuấn` | `15h00 Ngày 16` | Kiểm tra log chạy thử đồ ổn định không tràn VRAM, `100%` ảnh khách hàng tự xóa đúng hạn `15 phút`, phí API Cloud AI `= 0,00 tr (0₫)` và `E` đạt `100%` |
| Nếu không khóa chặt phạm vi `MoSCoW` và không chuẩn bị sớm kịch bản test trước giai đoạn tích hợp `F` – kiểm thử `G`, chi phí thực tế dễ lấn hết quỹ dự phòng quản lý `2,50 triệu đồng` | Khởi công tích hợp `F` đúng sáng ngày 17 (`BFF :4000`, `Socket.io`, thanh toán & AI); `TV1` soạn trước bộ kịch bản test tự động & UAT của `G` trong ngày 19–20; đóng băng yêu cầu ngoài phạm vi `BT02`, tái sử dụng thiết bị test hiện có và chỉ giải ngân dự phòng khi PM duyệt | `TV1 — Quan Ngọc Như (PM)` *(kiểm soát EVM & test)*, `TV2 & TV3` *(tích hợp `F`)* | `Cuối Ngày 20` *(Checkpoint EVM mốc `M4`)* | Đo lại `PV, EV, AC` và cập nhật `AON/CPM/Gantt` cuối Tuần 4: xác nhận `F = 100%`, kéo `SPI ≥ 0,96` và `CPI ≥ 0,94`, bảo toàn mốc `M6` (Ngày 25) trong tổng kinh phí `75,00 triệu đồng` |
