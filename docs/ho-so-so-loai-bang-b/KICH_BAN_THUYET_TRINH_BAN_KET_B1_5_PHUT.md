# KỊCH BẢN THUYẾT TRÌNH 5 PHÚT — TRYVIBE FASHION STORE (v9.0)

> **Cuộc thi:** Bán kết Bảng B1 · **SBD:** `B34` · **Bộ slide Canva:** `TryVibe Fashion Store - Bán kết Bảng B1 (5 slide) - Bài thuyết trình` (`6` trang)  
> **Phương án điều phối (Phương án A):** Dùng trọn `5:00` thuyết trình 5 slide nội dung (**1, 2, 3, 4, 6**); **Slide 5** (Video Demo `3:28`) chiếu trong phần Demo 5 phút riêng ngay sau khi kết bài.  
> **Mẹo bấm Canva:** Hết Slide 4 (`3:55`), nhấn phím **`6` + `Enter`** để nhảy thẳng sang Slide 6 (tránh tự phát video sớm). Hết Slide 6 (`5:00`), nhấn phím **`←` 1 lần** để lùi về Slide 5 phát video.

| Thứ tự | Thành viên & Vai trò (Slide 1) | Slide phụ trách | Khung giờ | Số từ đọc |
| :---: | :--- | :--- | :---: | :---: |
| **1** | **Lê Bảo** (`Dev` · Nhóm trưởng) | **Slide 1 + Slide 2** | `0:00 – 1:15` (`75s`) | **223 từ** |
| **2** | **Trần Trung Hiếu** (`Dev`) | **Slide 3** | `1:15 – 2:35` (`80s`) | **232 từ** |
| **3** | **Nguyễn Hữu Hồng** (`Tester`) | **Slide 4** *(+ gợi mở Slide 5)* | `2:35 – 3:55` (`80s`) | **234 từ** |
| **4** | **Trịnh Nhựt Tường Duy** (`Tester`) | **Slide 6** *(+ mời Demo `3:28` & Q&A)* | `3:55 – 5:00` (`65s`) | **188 từ** |
| **Tổng** | **4 thành viên (`2 Dev + 2 Tester`)** | **5 slide thuyết trình + 1 slide Demo** | **`4:45 – 5:00`** | **877 từ** |

> *Tốc độ đọc chuẩn tiếng Việt tự nhiên: `175–185 âm tiết/phút` (`~4:42 – 4:58`) + `15 giây` cho 3 nhịp chuyển mic và chuyển slide = vừa khít `5:00`. Các dòng `🖱️ Thao tác` chỉ để nhìn và thực hiện, **không đọc thành tiếng**; toàn bộ chữ văn bản bên dưới là lời thoại đọc nguyên văn.*

---

## Phần 1: Kịch Bản Lời Đọc Nguyên Văn (`5:00` — 4 Thành Viên)

### Lượt 1 — Lê Bảo (`Dev` · Nhóm trưởng) · `0:00 – 1:15` (`75s`) · Slide 1 + Slide 2 (`223 từ`)

> 🖱️ **Thao tác:** Đứng trung tâm sân khấu khi **Slide 1** đang mở, nhìn đều Hội đồng, đưa tay giới thiệu lần lượt 3 thành viên và chỉ vào 4 thẻ KPI ở chân Slide 1.

Kính chào Hội đồng Giám khảo. Em là **Lê Bảo**, đại diện nhóm **B34** cùng **Trung Hiếu**, **Hữu Hồng** và **Tường Duy**. Nhóm xin giới thiệu **TryVibe Fashion Store 9.0**, nền tảng **Trợ lý Vận hành và CSKH Doanh nghiệp Đa tác tử Bảo mật Dữ liệu**.

Hệ thống gồm **2 cổng web** Storefront và Admin, **14 cổng ứng dụng** với 12 dịch vụ backend và AI, **10 cơ sở dữ liệu cô lập**, đạt **0 đồng phí Cloud AI** nhờ chạy nội bộ.

> 🖱️ **Thao tác:** Ở giây `0:30`, bấm **`→`** chuyển sang **Slide 2**. Khi đọc từng nỗi đau, chỉ dứt khoát từ cột trái sang cột phải theo đúng 3 hàng trên slide; kết đoạn bước nhẹ trao mic cho Trần Trung Hiếu.

Đi vào thực tế, bán lẻ thời trang đang vướng **3 nỗi đau** mà TryVibe giải quyết đồng bộ. Thứ nhất, mua online **sợ lệch size**, dễ bỏ giỏ và đổi trả; nhóm giải quyết bằng tư vấn size **4 vùng cơ thể** cùng **thử đồ ảo AI 0 đồng**, tự xóa ảnh sau **15 phút**. Thứ hai, **tồn kho web và showroom tách rời** khiến khách ghé quầy hết mẫu; hệ thống đồng bộ màu, size **thời gian thực**, cho **giữ mẫu 0 VNĐ** và check-in QR. Thứ ba, **CSKH 5 kênh quá tải** còn AI ngoài dễ lộ dữ liệu; TryVibe gom **bàn trực 5 kênh** với **AI cục bộ 0 đồng**, che thông tin cá nhân trên **CPU** và ẩn giá vốn theo quyền.

Em mời bạn **Trần Trung Hiếu** trình bày kiến trúc hệ thống.

---

### Lượt 2 — Trần Trung Hiếu (`Dev`) · `1:15 – 2:35` (`80s`) · Slide 3 (`232 từ`)

> 🖱️ **Thao tác:** Nhận mic, bấm **`→`** sang **Slide 3**. Quét tay chậm từ trái sang phải qua khối 1 (`Giao diện 2 cổng`) và khối 2 (`BFF Gateway :4000`).

Cảm ơn Bảo. Thưa Hội đồng, kiến trúc TryVibe đi theo triết lý **mỗi lớp một việc**, chia **4 tầng** từ giao diện đến dữ liệu.

Tầng ngoài gồm **2 cổng Next.js** là Storefront cổng **3000** và Admin Portal cổng **3001** với **12 phân hệ quản trị**. Mọi luồng đều qua **BFF Gateway cổng 4000**. Lớp này **không nối thẳng cơ sở dữ liệu** để kiểm soát tập trung luồng ra vào, xác thực **JWT RS256** và đồng bộ thời gian thực qua **Socket.io**.

> 🖱️ **Thao tác:** Chỉ vào khối 3 (`12 dịch vụ Backend & AI`) và khối 4 (`Dữ liệu cô lập`), nhấn rõ cách đếm `1 + 8 + 3 = 12` dịch vụ backend và `+ 2 cổng web = 14 cổng`.

Về **12 dịch vụ backend và AI**, hệ thống gồm chính **BFF cổng 4000**, **8 microservices miền** từ 4001 đến 4008, và **3 dịch vụ AI cục bộ** cổng 4009, 4010, 4019; cộng 2 cổng web thành đúng **14 cổng ứng dụng**. Tầng dữ liệu tách thành **10 cơ sở dữ liệu PostgreSQL 16 cô lập** để sự cố một miền không ảnh hưởng miền khác. Các dịch vụ đồng bộ qua **Outbox** nhằm không mất sự kiện, chạy cùng Redis 7, RabbitMQ, MinIO, pgvector, Ollama, CatVTON và Docker.

> 🖱️ **Thao tác:** Chỉ lần lượt 3 thẻ trụ cột dưới chân Slide 3 (`Tốc độ`, `Bảo mật`, `Mở rộng`), sau đó hướng tay chuyển mic sang Nguyễn Hữu Hồng.

Nhờ vậy, nền tảng vững trên **3 trụ cột** là **Tốc độ** với webhook **dưới 50 mili-giây** và bộ nhớ đệm ảnh, **Bảo mật** với **JWT RS256 kèm 2FA**, hội thoại **AES-256-GCM** và lọc **Layer-5** ẩn giá vốn, cùng **Mở rộng** linh hoạt nhờ Outbox.

Em mời bạn **Nguyễn Hữu Hồng** trình bày các tính năng đã hoàn thiện.

---

### Lượt 3 — Nguyễn Hữu Hồng (`Tester`) · `2:35 – 3:55` (`80s`) · Slide 4 + Gợi Mở Slide 5 (`234 từ`)

> 🖱️ **Thao tác:** Nhận mic, bấm **`→`** sang **Slide 4**. Đứng tự tin theo vai trò kiểm thử viên, chỉ vào Bước 1–2 và thẻ đầu tiên (`Thử đồ ảo AI 0 VNĐ`).

Cảm ơn Hiếu. Thưa Hội đồng, từ góc độ kiểm thử, nhóm đã hoàn thiện và xác minh **3 tính năng cốt lõi** xuyên suốt **hành trình 4 bước** thực tế.

Ở **bước 1 và bước 2**, khách được tư vấn size theo **4 vùng** Vai, Ngực, Eo, Hông rồi tải ảnh lên **thử đồ ảo AI 0 VNĐ** trên máy nội bộ để hình dung dáng mặc thực tế. Nhóm kiểm thử đã kiểm chứng ảnh gốc lẫn ảnh kết quả đều **tự xóa cứng sau đúng 15 phút**, tức **900 giây**.

> 🖱️ **Thao tác:** Chỉ sang Bước 3 + thẻ 2 (`Giữ mẫu 0 VNĐ`), rồi chuyển sang Bước 4 + thẻ 3 (`Báo cáo P&L 4 tầng`).

Sang **bước 3**, khách thanh toán ngay qua **VietQR** hoặc **giữ mẫu 0 VNĐ** tại showroom gần nhất trong **24 đến 48 giờ** và **check-in mã QR**. Khi quá hạn, hệ thống **tự nhả tồn kho** giúp tránh kẹt hàng và chặn găm hàng ảo.

Tại **bước 4**, đơn chốt lập tức **tự trừ kho**, **tự xuất hóa đơn** và đổ về **báo cáo lợi nhuận P&L 4 tầng**, đi từ tổng giá trị đơn **GMV** đến **lãi đóng góp thực tế**. Qua kiểm thử phân quyền, chúng em xác nhận nhân viên thường bị ẩn hoàn toàn giá vốn, chỉ quản lý có quyền mới thấy.

> 🖱️ **Thao tác:** Nhìn về Hội đồng gợi mở phần Demo, sau đó chuyển mic sang Trịnh Nhựt Tường Duy. *(Người bấm máy chuẩn bị nhấn `6` + `Enter` để nhảy thẳng sang Slide 6).*

Trọn 4 bước này có trong **video demo 3 phút 28 giây** ở Slide 5 để chiếu ngay sau bài trình bày. Em mời bạn **Trịnh Nhựt Tường Duy** tổng kết bài thuyết trình.

---

### Lượt 4 — Trịnh Nhựt Tường Duy (`Tester`) · `3:55 – 5:00` (`65s`) · Slide 6 + Chốt Mời Demo `3:28` & Q&A (`188 từ`)

> 🖱️ **Thao tác:** Người bấm máy nhấn **`6` + `Enter`** trên Canva để nhảy thẳng sang **Slide 6** (chưa phát video ở Slide 5). Tường Duy mở lời rồi chỉ vào cột trái (`Đối tượng hưởng lợi`).

Cảm ơn Hồng. Thưa Hội đồng, toàn bộ hệ thống đã vượt qua **6 cổng kiểm định tự động** về cô lập cơ sở dữ liệu, kiến trúc và an toàn AI, vận hành với **0 đồng phí Cloud AI**.

Nhờ vậy, TryVibe phục vụ trực tiếp **hai nhóm đối tượng**. Thứ nhất là các **chuỗi thời trang nam D2C và O2O** cần tăng chuyển đổi, giảm đổi trả sai size và đồng bộ tồn kho với showroom. Thứ hai là các **doanh nghiệp cần AI riêng tư**, triển khai **Private AI ERP** trên hạ tầng nội bộ để dữ liệu không rời doanh nghiệp.

> 🖱️ **Thao tác:** Chỉ sang cột phải (`Lộ trình tiếp theo`), cuối câu chỉ mã QR góc slide, cả 4 thành viên nhóm B34 cùng cúi chào; ngay sau đó người bấm máy nhấn **`←` 1 lần** quay về **Slide 5** sẵn sàng chiếu Video Demo `3:28`.

Về lộ trình tiếp theo, nhóm mở rộng theo **3 bước** gồm tích hợp **Voice AI hotline** đổ thẳng về bàn trực CSKH, tinh chỉnh **QLoRA và DPO** từ lịch sử phê duyệt, và ứng dụng **GraphRAG chuỗi cung ứng** dự báo nguyên phụ liệu.

Thay mặt nhóm **B34**, em trân trọng cảm ơn Hội đồng đã lắng nghe. Sau đây nhóm kính mời Hội đồng xem **video demo 3 phút 28 giây** ở Slide 5 và bước vào phần **Hỏi đáp** ạ.

---

## Phần 2: Kịch Bản Thuyết Minh Video Demo `3:28` (Slide 5 — Phần Demo 5 Phút Riêng)

> **Tệp video nguồn:** `docs/TryVibe_Live_Demo_FullNghiepVu_1080p.mp4` (`3 phút 28 giây` / `208,1 giây` · `1920×1080 @ 30fps` · có sẵn âm thanh thuyết minh AAC stereo).  
> **Cách dùng trên sân khấu:** Sau khi kết thúc Slide 6 ở phút `5:00`, nhóm dùng khung **5 phút Demo riêng** để chiếu trọn `3:28` và còn `~1:30` đệm để mở lời dẫn, tua kiểm chứng cảnh Hội đồng quan tâm và chuyển Q&A. Nếu loa hội trường rõ, để video phát tiếng gốc và chỉ màn hình đúng mốc; nếu tắt tiếng (`Mute`) để nói sống, 3 thành viên đọc nguyên văn theo đúng kịch bản dưới đây.

### 2.1. Phân Công Sân Khấu Trong Lúc Chiếu Video

| Vai trò trên sân khấu | Thành viên | Nhiệm vụ cụ thể |
| :--- | :--- | :--- |
| **Điều khiển máy & Dẫn mở / chốt** | **Lê Bảo** (`Dev`) | Lùi về Slide 5, bấm Play/Pause, sẵn sàng mở bản MP4 dự phòng offline; đọc lời mở màn và câu chốt Q&A. |
| **Thuyết minh / Chỉ màn hình Storefront (`0:00 – 1:18`)** | **Nguyễn Hữu Hồng** (`Tester`) | Đứng cạnh màn chiếu chỉ đúng điểm sáng trên Cổng Khách hàng (`:3000`); đọc sống 4 đoạn đầu nếu tắt tiếng video. |
| **Thuyết minh / Chỉ màn hình Admin ERP (`1:20 – 3:28`)** | **Trần Trung Hiếu** (`Dev`) | Tiếp nhịp chỉ màn hình trên Cổng Quản trị (`:3001`); đọc sống 2 đoạn cuối nếu tắt tiếng video. |
| **Canh giờ & Đón câu hỏi đầu tiên** | **Trịnh Nhựt Tường Duy** (`Tester`) | Theo dõi đồng hồ `5:00` phần Demo, ra hiệu còn `30 giây` cuối video và chuẩn bị đón mic phần Hỏi – Đáp. |

### 2.2. Kịch Bản Đọc Nguyên Văn Theo Mốc Thời Gian Thực Của Video (`3:28`)

#### Mở màn — Lê Bảo (`~18 giây`, trước khi bấm Play)

> 🖱️ **Thao tác:** Đã lùi về **Slide 5**, đưa chuột sẵn lên nút Play của video.

Thưa Hội đồng, nhóm B34 xin mời quý thầy cô xem **video ghi hình thực tế dài 3 phút 28 giây** trên TryVibe v9.0 chạy cục bộ, đi trọn quy trình từ đăng nhập, giữ mẫu 0 VNĐ, thử đồ ảo AI xóa ảnh 15 phút cho đến bàn trực CSKH, kho ERP và báo cáo lợi nhuận P&L 4 tầng.

#### Mốc `0:00 – 0:16` · Đăng nhập & Khám phá Storefront (`:3000`) — Nguyễn Hữu Hồng

> 🖱️ **Thao tác:** Lê Bảo bấm **Play**. Hồng đứng bên màn chiếu, chỉ lần lượt màn hình *Đăng nhập TryVibe Fashion Store* (Email + Google/GitHub OAuth2 PKCE), thanh Mega-Menu và trang *Tất Cả Thiết Kế Nam* (`/bo-suu-tap`).

Trên màn hình là Storefront cổng 3000. Khách đăng nhập bằng một tài khoản duy nhất hỗ trợ mật khẩu và OAuth2 PKCE, sau đó duyệt 7 dòng thiết kế nam kèm bộ lọc size và phân trang chuẩn.

#### Mốc `0:16 – 0:38` · Giữ mẫu Showroom `0 VNĐ` (`/cua-hang`) — Nguyễn Hữu Hồng

> 🖱️ **Thao tác:** Chỉ ngăn kéo giỏ hàng trượt (`0:30`) rồi chỉ trang *Hệ Thống Cửa Hàng Đồ Nam & Giữ Đồ 0₫* (`0:32–0:38`), nhấn mạnh lượng tồn sống từng quận/huyện và nút đặt giữ mẫu.

Từ chi tiết sản phẩm và giỏ hàng trượt, khách mở trang hệ thống cửa hàng O2O để kiểm tra tồn kho sống theo từng màu, size tại chi nhánh gần nhất, rồi bấm **giữ mẫu 0 VNĐ** trong 24 đến 48 giờ, có mã QR check-in và tự nhả tồn khi hết hạn.

#### Mốc `0:40 – 0:52` · Tư vấn size `4 vùng` & Thử đồ ảo AI `0₫` (`/phoi-do` · `/thu-do-ai`) — Nguyễn Hữu Hồng

> 🖱️ **Thao tác:** Chỉ khung *Phân tích vóc dáng & Gợi ý size* (`0:40`, hiển thị Size L theo 4 vùng Vai–Ngực–Eo–Hông) rồi chỉ ngay hộp xác nhận `privacyConsent` tự xóa sau `15 phút` trên sân khấu thử đồ (`0:46–0:50`).

Hệ thống tư vấn size theo **4 vùng Vai, Ngực, Eo, Hông**; khi thử đồ ảo AI cục bộ 0 đồng bằng CatVTON, khách bắt buộc xác nhận riêng tư và ảnh tự xóa cứng sau đúng **15 phút**.

#### Mốc `0:54 – 1:18` · Thanh toán VietQR, Biên lai ký số & CSKH — Nguyễn Hữu Hồng

> 🖱️ **Thao tác:** Chỉ mức chiết khấu VIP `5%–15%` (`0:54`), mã VietQR đơn `#TX-2026086782` (`1:02–1:04`), *Biên lai Bán hàng & Chứng từ Thanh toán* (`1:10–1:12`) và khung chat `TryVibe AI` (`1:18`), sau đó nhường nhịp cho Trần Trung Hiếu.

Tại bước thanh toán, hệ thống tự cộng ưu đãi VIP 5 đến 15 phần trăm, tạo mã **VietQR** tự đối soát và cấp ngay biên lai điện tử ký số **HMAC-SHA256**, giúp khách tự tra cứu hành trình đơn và chat cùng TryVibe AI ngay tại chỗ.

#### Mốc `1:20 – 2:56` · Admin Portal (`:3001`) — Bàn trực CSKH & Lõi ERP — Trần Trung Hiếu

> 🖱️ **Thao tác:** Chỉ màn hình *Trung Tâm Chỉ Huy* (`1:20`), *Bàn Trực Ca Ngày* (`1:28`), thẻ cố vấn ẩn màu hổ phách **`@TryVibe AI Whisper`** (`1:36–1:44`), Đơn hàng OMS/POS (`1:52`), Mua hàng PO/GRN & MOQ (`2:00–2:08`), Tồn kho `12.688` SP với 5 rổ tồn (`2:16–2:24`), và cụm Model Studio / Khuyến mãi / Affiliate KOL / 26 tài liệu RAG (`2:32–2:56`).

Chuyển sang cổng quản trị Admin Portal cổng 3001. Đầu tiên là bàn trực ca ngày và trung tâm CSKH hợp nhất 5 kênh, nổi bật với thẻ cố vấn ẩn **TryVibe AI Whisper** chỉ nhân viên mới thấy để tra nhanh tồn kho và chính sách đổi trả. Kế tiếp là lõi vận hành ERP khép kín gồm đơn hàng đa kênh và bán tại quầy POS, quy trình thu mua PO, nhập kho GRN theo bảng giá MOQ, cùng hệ thống kho đa chi nhánh tách bạch **5 rổ tồn** chống bán âm kho, đi kèm Model Studio, khuyến mãi khóa biên lãi, Affiliate KOL và 26 tài liệu tri thức RAG.

#### Mốc `3:04 – 3:28` · Báo cáo P&L `4 tầng`, Định giá WAC & MCP Copilot (`HITL + 2FA`) — Trần Trung Hiếu

> 🖱️ **Thao tác:** Chỉ 4 thanh thác *Phân tích BI & Thác Lợi Nhuận P&L 4 Tầng* (`3:04`), bảng *Định giá Tồn kho Bình quân WAC* (`3:08–3:12`), ngăn kéo **`MCP Copilot`** vẽ biểu đồ BI SVG (`3:16–3:20`) và thẻ đề xuất chờ duyệt **`HITL + 2FA`** (`3:24–3:27`).

Cuối cùng là **Thác lợi nhuận P&L 4 tầng** từ GMV đến lãi đóng góp kèm định giá vốn **Moving WAC**, tự động ẩn 100 phần trăm giá vốn với nhân viên thường qua Layer-5. Ngăn kéo **MCP Copilot** vẽ trực tiếp biểu đồ BI dạng SVG và lập thẻ đề xuất nhập hàng, nhưng mọi lệnh thực thi đều bắt buộc quản trị phê duyệt qua **2FA**.

#### Chốt video & Mời Q&A — Lê Bảo (`~6 giây`, ngay khi video dừng ở `3:28`)

> 🖱️ **Thao tác:** Tắt chế độ toàn màn hình video (hoặc dừng gọn trên khung kết), cả 4 thành viên đứng thành hàng ngang sẵn sàng nhận câu hỏi.

Đó là trọn vẹn quy trình thực tế của TryVibe v9.0. Nhóm B34 xin trân trọng mời Hội đồng đặt câu hỏi ạ.

### 2.3. Phương Án Dự Phòng Kỹ Thuật Trên Sân Khấu

1. **Video nhúng trên Canva bị lag hoặc mất Wi-Fi hội trường:** Chép sẵn tệp `docs/TryVibe_Live_Demo_FullNghiepVu_1080p.mp4` (`66,4 MB`) ra Desktop và mở sẵn ở trạng thái Pause tại `00:00` bằng QuickTime/VLC. Nếu Canva đứng hình quá 3 giây, Lê Bảo nhấn `Alt/Cmd + Tab` phát ngay bản MP4 cục bộ toàn màn hình.
2. **Hội trường không có loa hoặc âm thanh bị rè/vọng:** Chủ động **tắt tiếng (`Mute`) video ngay**, giữ hình chạy mượt và đọc sống nguyên văn mục 2.2 (Nguyễn Hữu Hồng đọc chặng `0:00 – 1:18`, Trần Trung Hiếu nối chặng `1:20 – 3:28`).
3. **Lỗi codec/máy BTC không phát được video:** Trình chiếu nhanh bộ 5 ảnh chuẩn `1920×1080` trong `docs/ho-so-so-loai-bang-b/screenshots/` hoặc mở thẳng hệ thống sống khởi chạy sẵn cục bộ bằng `./run --local` (`http://localhost:3000` & `http://localhost:3001`) để thao tác trực tiếp 3 điểm nhấn (Thử đồ AI → Giữ mẫu `0₫` → Thác P&L 4 tầng).

---

## Phụ Lục A: Cẩm Nang Hỏi – Đáp Hội Đồng (Q&A Cheat Sheet · `2 Dev + 2 Tester`)

> **Nguyên tắc trả lời trước Hội đồng:** Người trả lời chính đi thẳng vào kết luận kỹ thuật trong **30–40 giây** (`3–4 câu`), Người bổ sung chốt thêm **1 câu bằng chứng kiểm thử / số liệu thực tế** (`10–15 giây`). Tránh tranh lời hoặc giải thích vòng vo.

| # | Câu hỏi hóc búa của Hội đồng | Trả lời chính / Bổ sung | Kịch bản trả lời sắc bén (`3–4 câu`) | Bằng chứng xác minh trong mã nguồn |
| :-: | :--- | :--- | :--- | :--- |
| **Q1** | **Tách tới `10 CSDL PostgreSQL` cô lập có làm hệ thống phức tạp, khó `JOIN` báo cáo và lệch dữ liệu giữa các dịch vụ không?** | **Chính:** Lê Bảo (`Dev`)<br>**Bổ sung:** Trần Trung Hiếu (`Dev`) | **Lê Bảo:** Nhóm áp dụng chuẩn *Database-per-Service* với `10` tài khoản `svc_*` tối thiểu quyền (`NOSUPERUSER`, `REVOKE ALL FROM PUBLIC`) để cô lập tuyệt đối bán kính nổ bảo mật — nếu một miền bị lỗi hay lộ quyền, dữ liệu tài chính và định danh ở miền khác vẫn bất khả xâm phạm. Để không `JOIN` chéo DB mà vẫn đồng bộ tin cậy, mỗi dịch vụ ghi sự kiện vào bảng `outbox_events` trong cùng transaction nghiệp vụ rồi `Outbox Relay` đẩy qua RabbitMQ (kèm `processed_events(consumer_group, event_id)` chống xử lý lặp).<br>**Trần Trung Hiếu:** Còn các báo cáo tổng hợp P&L/BI không truy vấn chéo trực tiếp mà tổng hợp qua cổng BFF và bảng đối soát định sẵn nên vừa nhanh vừa không khóa giao dịch bán hàng. | `infra/sql/init-isolated-dbs.sql`<br>`packages/db-client/src/outbox.ts`<br>`scripts/verify-db-isolation.mjs` |
| **Q2** | **Trên Slide 3 ghi `8` microservices + `3` dịch vụ AI là `11`, vậy con số `12` dịch vụ backend và `14` cổng ứng dụng trên Slide 1 lấy từ đâu?** | **Chính:** Lê Bảo (`Dev`)<br>**Bổ sung:** Trịnh Nhựt Tường Duy (`Tester`) | **Lê Bảo:** Con số `12` dịch vụ backend trên hệ thống gồm: **`1` cổng BFF Gateway (`:4000`) + `8` microservices miền DDD (`:4001–:4008`: auth, catalog, media, inventory, cart, order-rma, payment-promo, notify-review) + `3` dịch vụ/worker Local AI (`:4009` ai-tryon, `:4010` mcp-copilot, `:4019` CatVTON worker)** — tổng tròn **`12`** tiến trình backend. Cộng thêm **`2` cổng giao diện Web** (`Storefront :3000` và `Admin Portal :3001`) tạo thành chính xác **`14` cổng ứng dụng** quản lý tập trung qua một lệnh `./run`.<br>**Trịnh Nhựt Tường Duy:** Nhóm có lệnh `./run --status` và `./run --smoke-test` tự động kiểm tra đủ `14/14` cổng trả `HTTP 200 OK` trước mỗi lần nghiệm thu. | `scripts/run.mjs` (`MANAGED_APP_PORTS`)<br>`scripts/verify-bff-local-ai.mjs` |
| **Q3** | **Tự chạy `Local AI 0₫` (`Ollama` + `CatVTON`) trên máy phổ thông (`4 GB VRAM` hoặc `Apple Silicon 16 GB`) có bị tràn RAM hay treo hệ thống khi vừa chat vừa thử đồ không?** | **Chính:** Trần Trung Hiếu (`Dev`)<br>**Bổ sung:** Lê Bảo (`Dev`) | **Trần Trung Hiếu:** Nhóm giải bài toán phần cứng biên bằng 3 lớp điều phối tài nguyên: (1) dùng **1 bản Ollama hợp nhất** (`qwen3.5:4b`) kèm `OllamaPriorityQueue` (`P0` chat → `P3` học nền) và ép toàn bộ embedding `nomic-embed-text`, OCR, khử PII chạy **100% trên CPU (`0 MB VRAM`)**; (2) CatVTON worker `:4019` chạy `float16`, giới hạn trần `4 GB VRAM` (`LOW_VRAM_THRESHOLD_MB = 4608` / `MPS_STAGING_VRAM_CAP_MB = 4096`), tự xả VRAM khi nhàn rỗi và khi có job GPU thì `OllamaModelClient` không nạp model, chatbot tạm trả lời theo luật; (3) trên máy không có CUDA, `./run` tự bỏ qua mượt `:4019` hoặc đấu GPU ngoài qua `REMOTE_STREAM_VTON_URL` mà không crash.<br>**Lê Bảo:** Ngoài ra, bộ nhớ đệm `SHA-256` (`tryon:v2:<sha256>`) trên Redis và kho tổ hợp dựng sẵn giúp lần thử trùng lặp trả kết quả tức thì không cần gọi lại GPU. | `services/ai-tryon-worker/app/catvton_engine.py`<br>`packages/ai-harness/src/layer1-models/ollama-client.ts`<br>`packages/ai-harness/src/layer1-models/ollama-priority-queue.ts`<br>`apps/mcp-copilot/src/adaptive-model-router.ts` |
| **Q4** | **Làm sao chứng minh ảnh thử đồ của khách thực sự bị xóa sau `15 phút` (`900s`) và ảnh CCCD/biên lai khách gửi nhầm trong chat không bị lộ PII?** | **Chính:** Nguyễn Hữu Hồng (`Tester`)<br>**Bổ sung:** Trần Trung Hiếu (`Dev`) | **Nguyễn Hữu Hồng:** Trước khi tải ảnh thử đồ, chốt `PrivacyConsentAndRoomAuthGuard` bắt buộc cờ `privacyConsent: true` và mọi ảnh riêng tư bị cách ly vào bucket `atelier-private-tryon` (chặn tuyệt đối khỏi pipeline train qua `zero_pii_guard.py`). Tác vụ nền `TryOnAutoPurgeTask` quét mỗi `60 giây`, sau đúng `900 giây` (`15 phút`) sẽ xóa cứng object trên MinIO, xóa cache Redis và xóa trắng PII (`ip_address`, `sha256_hash`, `user_id`) trong `tryon_db`. Với chat CSKH, pipeline `100% CPU` (`RapidOCR` + `OpenCV` + `YuNet`) xóa EXIF, quét đủ 4 góc `0°/90°/180°/270°` (có thoát sớm ở `0°`) để phủ mờ toàn bộ mặt thẻ CCCD gửi nhầm ngay trên RAM và che SĐT/STK trên biên lai.<br>**Trần Trung Hiếu:** Thứ tự xóa trong `auto_purge.py` luôn xác nhận MinIO đã xóa xong trước khi xóa khóa DB để không bao giờ để sót file mồ côi. | `services/ai-tryon/app/tasks/auto_purge.py`<br>`services/ai-tryon/app/security/vton_security_shield.py`<br>`ml/vton-train/zero_pii_guard.py`<br>`services/ai-tryon/app/services/receipt_forensics.py` |
| **Q5** | **Làm sao đảm bảo nhân viên thường hoặc kẻ tấn công dùng Prompt Injection không móc được giá vốn (`WAC/COGS`), và AI không tự ý sửa dữ liệu DB?** | **Chính:** Lê Bảo (`Dev`)<br>**Bổ sung:** Nguyễn Hữu Hồng (`Tester`) | **Lê Bảo:** Hệ thống khóa chặt bằng **3 chốt chặn đồng thời**: thứ nhất, `apps/mcp-copilot` (`:4010`) tuân thủ bất biến **`transactionalDbConnections === 0`** — chỉ đọc `rag_vector_db`, mọi truy vấn nghiệp vụ phải đi qua BFF `:4000` bằng chính JWT của người gọi (`Caller JWT Pass-Through`); thứ hai, hàm đệ quy **`redactRestrictedFields` (Layer-5)** dùng chung ở cả BFF và AI Harness tự động cắt sạch mọi trường giá vốn (`weightedAvgCostVnd`, `cogs`, `grossProfitVnd`, `gmroi`...) với `ORDER_STAFF`, `CATALOG_AI_OPERATOR` và `CUSTOMER`; thứ ba, mọi công cụ quản trị đều ở chế độ **Chỉ Đề Xuất (`Propose-Only`)**, bắt buộc `SUPER_ADMIN` phê duyệt kèm **`2FA`**.<br>**Nguyễn Hữu Hồng:** Em đã kiểm chứng tự động qua bộ test `stage5-layer5-redaction.spec.ts` và `stage9b-layer5-redaction.spec.ts`: cả tấn công Prompt Injection lẫn API trả về cho `ORDER_STAFF` đều đạt `0` trường giá vốn bị lọt. | `apps/mcp-copilot/src/server.ts`<br>`packages/ai-harness/src/layer5-authz/authz.ts`<br>`packages/contracts/src/rbac.ts`<br>`apps/bff/src/common/sanitize.ts`<br>`apps/admin-portal/src/components/tabs/ReportsReconciliationTab.tsx` |
| **Q6** | **Nếu 100 người cùng bấm mua Flash Sale hoặc đối thủ cố tình đặt giữ mẫu `0 VNĐ` để khóa sạch kho Showroom thì hệ thống chống đỡ thế nào?** | **Chính:** Trần Trung Hiếu (`Dev`)<br>**Bổ sung:** Nguyễn Hữu Hồng (`Tester`) | **Trần Trung Hiếu:** Với đơn mua và Flash Sale, `inventory (:4004)` khóa tồn kho hai tầng nguyên tử: tầng nhanh qua **Redis Lua Script (`ATELIER_LUA_RESERVE`)** chặn tràn ngay ở RAM, tiếp nối bằng transaction PostgreSQL **`SELECT ... FOR UPDATE`** kèm điều kiện `available_qty >= qty` nên không thể âm kho. Riêng nghiệp vụ **Giữ mẫu `0 VNĐ` (`RESERVE_IN_STORE`)**, nhóm cài sẵn **5 luật `Anti-Hoarding`** cứng trong hợp đồng dữ liệu: tối đa `2` đơn giữ mở/SĐT, tối đa `3` SKU/đơn, cấm giữ hàng Flash Sale, cấm giữ chiếc tồn cuối cùng (chi nhánh phải còn `>= 2` chiếc), và tự động khóa quyền giữ `7 ngày` nếu bỏ hẹn `NO_SHOW` từ `2` lần trong `30 ngày`.<br>**Nguyễn Hữu Hồng:** Ngoài ra `ReservationExpiryWorker` quét định kỳ mỗi `60 giây` để tự thu hồi đơn giữ quá hạn `24–48h` và trả ngay số lượng về tồn khả dụng. | `services/inventory/src/services/inventory.service.ts`<br>`services/order-rma/src/services/in-store-reservation.service.ts`<br>`services/order-rma/src/services/reservation-expiry.worker.ts`<br>`packages/contracts/src/omnichannel-o2o-v10.ts` |
| **Q7** | **Webhook từ `5 kênh` đổ về cùng lúc khi AI cục bộ mất vài giây suy luận thì làm sao không bị sàn cắt timeout, làm sao chống giả mạo và lộ hội thoại?** | **Chính:** Trần Trung Hiếu (`Dev`)<br>**Bổ sung:** Trịnh Nhựt Tường Duy (`Tester`) | **Trần Trung Hiếu:** Cổng Webhook tại BFF áp dụng mẫu **`ACK-First < 50 ms`**: xác thực chữ ký **`HMAC-SHA256`** bằng `crypto.timingSafeEqual` trên raw body (cửa sổ chống phát lại `<= 300s`), chống trùng lặp qua `Redis SET NX` (`24h`), giới hạn tốc độ bằng Redis Lua token-bucket rồi trả `HTTP 200 OK` tức thì trước khi đẩy vào bộ gom tin trượt **`1,8 giây`** (`InboundCoalescerService`) xử lý bất đồng bộ. Toàn bộ tin nhắn lưu đĩa được mã hóa **`AES-256-GCM` + `HKDF-SHA256`** (kèm `AAD` chống hạ cấp tin `INTERNAL_WHISPER`), nối chuỗi băm toàn vẹn `HMAC-SHA256` và tìm kiếm bằng `Blind Index`.<br>**Trịnh Nhựt Tường Duy:** Để chống trục lợi hoàn tiền xuyên sàn, hệ thống kết hợp chỉ mục `8-Band LSH pHash` với `Blind Index` giúp phát hiện cụm biên lai/STK hoàn tiền trùng xuyên sàn trong `< 1 ms` (theo tài liệu đo kiểm hồ sơ Bảng B) và xuất Hồ sơ Pháp chứng ký số có mã QR kiểm định độc lập. | `apps/bff/src/omnichannel/omnichannel-webhooks.controller.ts`<br>`apps/bff/src/omnichannel/omnichannel-signature.service.ts`<br>`apps/bff/src/omnichannel/inbound-coalescer.service.ts`<br>`apps/bff/src/omnichannel/webhook-guard.service.ts`<br>`packages/ai-harness/src/crypto/chat-crypto.ts`<br>`apps/mcp-copilot/src/fraud-ring-and-dossier.service.ts` |
| **Q8** | **Nhóm có `2 Dev` và `2 Tester` — quy trình kiểm thử và bộ công cụ tự động của `2 Tester` được tổ chức ra sao để chứng minh hệ thống không chỉ "chạy thử cho đẹp"?** | **Chính:** Trịnh Nhựt Tường Duy (`Tester`)<br>**Bổ sung:** Nguyễn Hữu Hồng (`Tester`) | **Trịnh Nhựt Tường Duy:** Hai Tester không chỉ bấm tay trên giao diện mà xây dựng quy trình kiểm định tự động khép kín chạy qua một lệnh **`./run --verify`** gồm **6 cổng kiểm định offline**: `eval:ai` (`62` kịch bản đánh giá 8 tầng an toàn AI), `verify:ui` (giao diện & phân trang), `verify:db` (cô lập `10` DB `svc_*` & Outbox), `verify:arch` (BFF `0` DB trực tiếp & Local AI `0₫`), `verify:model-styling` và `git:check-safe` (chống lộ khóa bí mật), cộng thêm `verify:vton-selfhosted` và `./run --smoke-test`. Kho mã nguồn hiện có **`312` tệp kiểm thử tự động** (`Vitest` + `Pytest`, đạt **`1.646` test case `100% PASS`** theo hồ sơ nghiệm thu Bảng B).<br>**Nguyễn Hữu Hồng:** Em phụ trách trực tiếp các kịch bản kiểm thử bảo mật thực chiến: thu hồi quyền phiên trả ngay **`HTTP 403 PERMISSION_REVOKED`**, kiểm tra che `100%` giá vốn Layer-5 cho `ORDER_STAFF`, thử ảnh CCCD xoay `180°` và kiểm thử hành trình E2E giữ mẫu `0₫` – đổi size – P&L. | `scripts/run.mjs` (`handleVerify`)<br>`package.json`<br>`packages/ai-harness/evals/run-eval.ts`<br>`scripts/verify-ui-atelier.mjs`<br>`scripts/verify-vton-selfhosted.mjs`<br>`apps/bff/src/security/auth-permissions-realtime-bff.spec.ts`<br>`apps/bff/src/security/stage5-layer5-redaction.spec.ts` |
| **Q9** | **So với các phần mềm bán hàng sẵn có như Haravan, Sapo hay tích hợp ChatGPT/Cloud AI thì TryVibe khác biệt ở đâu và bán cho ai?** | **Chính:** Lê Bảo (`Dev`)<br>**Bổ sung:** Trịnh Nhựt Tường Duy (`Tester`) | **Lê Bảo:** Các nền tảng phổ thông như Haravan/Sapo giải tốt phần bán hàng và kho cơ bản, nhưng **không tích hợp phòng thử đồ ảo AI cục bộ + tư vấn size giải phẫu `4 vùng`** và nếu doanh nghiệp muốn dùng AI CSKH/BI phải trả phí thuê bao Cloud API hàng tháng đồng thời đẩy dữ liệu khách hàng, giá vốn lên máy chủ bên thứ ba. TryVibe khác biệt ở mô hình **tất cả trong một, `0₫` phí Cloud AI và chủ quyền dữ liệu 100%**: hợp nhất Thử đồ AI tự xóa `15 phút`, Giữ mẫu O2O `0 VNĐ` chống găm hàng, CSKH 5 kênh mã hóa `AES-256-GCM` và ERP tính giá vốn `Moving WAC` – P&L `4 tầng` bảo vệ bằng Layer-5.<br>**Trịnh Nhựt Tường Duy:** Sản phẩm hướng tới hai tệp khách hàng rõ ràng như Slide 6: các chuỗi thời trang nam D2C/O2O cần tăng chuyển đổi – giảm hoàn đơn sai size, và doanh nghiệp vừa cần gói **On-Premise Private AI ERP** cài trên hạ tầng nội bộ để tuân thủ quy định bảo vệ dữ liệu cá nhân. | `docs/ho-so-so-loai-bang-b/THUYET_MINH_HOC_THUAT_CHUAN_BANG_B.txt`<br>`docs/DAC_TA_TOAN_DIEN_TRYVIBE_v10.md`<br>`docs/NOI_DUNG_SLIDE_THUYET_TRINH_TRYVIBE_13_SLIDES.md` |

---

## Phụ Lục B: Bộ `Speaker Notes` Rút Gọn Cho 6 Trang Canva

> Nhóm có thể copy-paste trực tiếp từng khối dưới đây vào mục **Ghi chú (Notes)** của 6 trang Canva để dùng chế độ *Presenter View* khi thi.

### Slide 1 (`1 · bia`) — Lê Bảo (`0:00 – 0:30`)
```text
Chào Hội đồng! Nhóm B34 (Lê Bảo, Trần Trung Hiếu - Dev; Nguyễn Hữu Hồng, Trịnh Nhựt Tường Duy - Tester).
Giới thiệu TryVibe Fashion Store 9.0: Nền tảng Trợ lý Vận hành & CSKH Doanh nghiệp Đa tác tử Bảo mật Dữ liệu.
Nhấn 4 KPI chân slide: 2 cổng web (Storefront/Admin) · 14 cổng ứng dụng (12 dịch vụ backend & AI) · 10 CSDL cô lập · 0₫ Cloud AI (chạy nội bộ).
-> Bấm sang Slide 2 ở 0:30.
```

### Slide 2 (`2 · van-de-giai-phap`) — Lê Bảo (`0:30 – 1:15`)
```text
3 nỗi đau -> 3 lời giải đồng bộ:
1. Mua online sợ lệch size -> Tư vấn size 4 vùng cơ thể + Thử đồ ảo AI 0₫, tự xóa ảnh sau 15 phút.
2. Kho web & showroom tách rời -> Đồng bộ màu, size thời gian thực + Giữ mẫu 0 VNĐ, check-in QR.
3. CSKH 5 kênh quá tải, AI ngoài dễ lộ dữ liệu -> Bàn trực 5 kênh + AI cục bộ 0₫, che thông tin cá nhân trên CPU, ẩn giá vốn theo quyền.
-> Chuyển mic: "Em xin mời bạn Trần Trung Hiếu trình bày kiến trúc hệ thống."
```

### Slide 3 (`3 · kien-truc`) — Trần Trung Hiếu (`1:15 – 2:35`)
```text
Triết lý "Mỗi lớp một việc" (quét trái -> phải):
- 2 cổng Next.js: Storefront :3000 & Admin :3001 (12 phân hệ quản trị).
- BFF :4000: Không nối thẳng CSDL (kiểm soát tập trung mọi luồng), JWT RS256, Socket.io.
- Diễn giải rõ 12 dịch vụ backend & AI = BFF :4000 + 8 microservices (:4001–:4008) + 3 AI cục bộ (:4009, :4010, :4019) -> + 2 web = 14 cổng ứng dụng.
- 10 PostgreSQL 16 cô lập (lỗi một miền không lan) + Outbox (không mất sự kiện) + Redis 7, RabbitMQ, MinIO, pgvector, Ollama, CatVTON, Docker.
- 3 trụ cột: Tốc độ (<50ms webhook, cache ảnh) · Bảo mật (RS256+2FA, AES-256-GCM, Layer-5 ẩn giá vốn) · Mở rộng (Outbox).
-> Chuyển mic: "Em xin mời bạn Nguyễn Hữu Hồng trình bày các tính năng đã hoàn thiện."
```

### Slide 4 (`4 · demo`) — Nguyễn Hữu Hồng (`2:35 – 3:55`)
```text
Góc độ kiểm thử — 3 tính năng cốt lõi theo hành trình 4 bước:
- Bước 1 & 2: Tư vấn size 4 vùng (Vai-Ngực-Eo-Hông) -> Thử đồ ảo AI 0 VNĐ nội bộ; đã kiểm chứng tự xóa cứng sau 15 phút (900 giây).
- Bước 3: Thanh toán VietQR hoặc Giữ mẫu 0 VNĐ tại showroom gần nhất (24–48 giờ, check-in QR, quá hạn tự nhả tồn & chặn găm hàng ảo).
- Bước 4: Tự trừ kho, tự xuất hóa đơn -> Báo cáo lợi nhuận P&L 4 tầng (GMV -> lãi đóng góp thực tế); đã kiểm thử ẩn giá vốn với nhân viên thường.
-> Gợi mở video 3:28 ở Slide 5. Chuyển mic: "Em xin mời bạn Trịnh Nhựt Tường Duy tổng kết bài thuyết trình."
-> LƯU Ý BẤM SLIDE: Nhấn 6 + Enter nhảy thẳng sang Slide 6!
```

### Slide 5 (`5 · video-demo`) — Phần Demo 5 Phút Riêng
```text
[CHỈ CHIẾU TRONG PHẦN DEMO RIÊNG SAU KHI KẾT THÚC SLIDE 6]
Lời mở (Lê Bảo ~15s): Video ghi hình thực tế 3:28 chạy cục bộ 0₫.
Mốc khớp MP4 (Hồng phụ trách 0:00–1:18 · Hiếu phụ trách 1:20–3:28):
- 0:00–0:16: Đăng nhập OAuth2 PKCE & Storefront (:3000)
- 0:16–0:38: Giữ mẫu Showroom 0 VNĐ (/cua-hang)
- 0:40–0:52: Tư vấn size 4 vùng & Thử đồ ảo AI tự xóa 15 phút
- 0:54–1:18: Chiết khấu VIP, VietQR, Biên lai ký số HMAC & CSKH AI
- 1:20–2:56: Admin Portal (:3001) CSKH @TryVibe AI Whisper, OMS/POS, PO/GRN, Kho 5 rổ
- 3:04–3:28: Báo cáo P&L 4 tầng, WAC & MCP Copilot HITL + 2FA
-> Hết video (3:28): Lê Bảo chốt mời Q&A.
```

### Slide 6 (`6 · ket-thuc`) — Trịnh Nhựt Tường Duy (`3:55 – 5:00`)
```text
Khẳng định sẵn sàng: vượt qua 6 cổng kiểm định tự động (./run --verify), vận hành 0₫ phí Cloud AI.
- 2 nhóm đối tượng hưởng lợi: Chuỗi thời trang nam D2C/O2O & Doanh nghiệp cần AI riêng tư (Private AI ERP trên hạ tầng nội bộ).
- Lộ trình 3 bước: (1) Voice AI hotline -> bàn trực CSKH; (2) QLoRA & DPO từ lịch sử phê duyệt; (3) GraphRAG chuỗi cung ứng dự báo nguyên phụ liệu.
- Cảm ơn Hội đồng (chỉ mã QR) -> Mời xem Video Demo 3:28 ở Slide 5 & Hỏi đáp.
-> Sau khi cúi chào: bấm phím mũi tên trái (<-) về Slide 5 phát video.
```
