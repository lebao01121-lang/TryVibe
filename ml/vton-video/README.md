# TryVibe Option 2B — Anywear-Grade Free Cloud GPU Live Video VTON Worker (`0đ` Kaggle `T4 x2` Dual-GPU & Modal `$30/mo` Starter)

Gói triển khai **1-Click Zero-Cost Cloud GPU Video Worker (`:4029`)** thế hệ mới cho tính năng **Gương Video Động AI (`remote_gpu`)** của TryVibe — giải phóng hoàn toàn laptop 4 GB VRAM khỏi tải video thời gian thực mà **không tốn chi phí cố định (`0đ`)**, nhân đôi thông lượng khung hình trên **Dual-GPU `T4 x2` (`32 GB VRAM`)**, bảo vệ tay/điện thoại phía trước ngực và **không lưu bất kỳ khung hình người dùng nào xuống đĩa (100% Zero-PII RAM-Only)**.

---

## Tổng Quan 2 Lựa Chọn Cloud GPU Miễn Phí

| Phương án | GPU & VRAM | Hạn mức miễn phí | Cần thẻ tín dụng? | Độ phức tạp | Tệp triển khai |
| :--- | :--- | :--- | :---: | :--- | :--- |
| **1. Kaggle Free `GPU T4 x2`** *(Khuyên dùng 0đ)* | `2x NVIDIA Tesla T4` (**32 GB VRAM**, Dual-GPU Round-Robin) | **30 giờ/tuần** miễn phí liên tục | **KHÔNG (`0đ`)** | Import `.ipynb` -> bấm **Run All** | [`TryVibe_Live_Video_Worker_Kaggle_T4.ipynb`](./TryVibe_Live_Video_Worker_Kaggle_T4.ipynb) |
| **2. Modal Serverless GPU** *(Auto-Sleep 60s -> `$0`)* | `NVIDIA L40S 48 GB` / `L4 24 GB` / `A100` | **$30/tháng** Free Starter (tự ngủ về `$0` sau `60s` nghỉ) | Tùy tài khoản | Chạy 1 lệnh `modal deploy` | [`modal_deploy.py`](./modal_deploy.py) |

---

## Nâng Cấp Kiến Trúc Chuẩn Anywear Live Mirror

1. **Dual-GPU Round-Robin / Least-Busy Worker Pool (`cuda:0` + `cuda:1` trên Kaggle `T4 x2` = 32 GB VRAM)**:
   - Tự động phát hiện `torch.cuda.device_count() >= 2`, khởi tạo **2 bản sao pipeline độc lập** trên `cuda:0` và `cuda:1` với khóa riêng và bộ nhớ đệm đặc trưng trang phục (`Garment Latent Cache`) riêng, điều phối khung hình theo cơ chế **Round-Robin kết hợp Least-Busy** giúp **nhân đôi ~2x tốc độ FPS**! Tự động hạ cấp mượt về `1` replica (`cuda:0`) khi chạy trên máy đơn GPU (`Colab T4 16 GB`, `L4`, `L40S`).
2. **Theo Dõi Cơ Thể Động `SegFormer-B2` + Bảo Vệ Vật Cản Tiền Cảnh (Bàn Tay & Điện Thoại)**:
   - Nạp mô hình phân vùng ngữ nghĩa `mattmdjaga/segformer_b2_clothes` (`FP16`, ưu tiên đặt trên `cuda:1`, `< 10 ms/frame`) theo dõi chính xác thân áo/váy/quần khi người dùng bước sang trái/phải hoặc xoay vai.
   - **Foreground Hand & Phone Occlusion Guard**: Tự động khoét bảo vệ (`mask = 0`) vùng mặt (`Face=11`), tóc (`Hair=2`), kính (`Sunglasses=3`), mũ (`Hat=1`), túi/vật cầm tay (`Bag=16`), **cùng bàn tay/ngón tay và điện thoại cạnh sắc (như iPhone giơ trước ngực quay gương hoặc tay nắm ve áo)** để bàn tay và điện thoại luôn hiển thị sắc nét phía trước bộ trang phục AI!
3. **Sắc Nét 4 Bước Với `LCM-LoRA` + Chống Nhấp Nháy `Motion-Adaptive Temporal EMA`**:
   - Tích hợp `latent-consistency/lcm-lora-sdv1-5` với `LCMScheduler` (`4 steps`, `guidance_scale = 1.3`, hoặc fast-path `CFG=1.0` khi `<= 1.05`) tái tạo sắc nét đường ve áo, hàng cúc và thớ vải (tự động fallback về `DPMSolverMultistepScheduler` nếu chạy offline chưa tải LoRA).
   - **Temporal EMA thích ứng chuyển động**: Hòa trộn `~0.18` khung hình tổng hợp liền trước tại các điểm ảnh ít chuyển động (`|frame_t - frame_{t-1}| < 14`) để triệt tiêu hoàn toàn hiện tượng rung nhiễu khuếch tán khi đứng yên, đồng thời giữ `1.0` khung hình mới tại vùng đang chuyển động (không bóng ma!).
4. **Stage 2B Cloud Neural I2V Catwalk (`0đ` · `POST /v1/video-vton/animate-still`) & Tự Động Nạp TryVibe LoRA (`tryvibe_catvton_lora.safetensors`)**:
   - **Auto-Discovery TryVibe LoRA**: Khi đính kèm Dataset chứa `tryvibe_catvton_lora.safetensors` vào `/kaggle/input/**` (hoặc đặt biến môi trường `VIDEO_VTON_LORA_PATH`), worker `:4029` tự động hòa trộn trọng số LoRA độc quyền TryVibe lên CatVTON UNet (tương thích song song với `LCM-LoRA`, fallback an toàn nếu chưa đính kèm) và báo cáo `tryvibeLoraLoaded: true` trên `GET /health`.
   - **Stage 2B Cloud Neural I2V Catwalk**: Bật `ENABLE_CLOUD_I2V_CATWALK = True` trong Cell 3 của Kaggle Notebook để tải `SVD-XT FP16` (`stabilityai/stable-video-diffusion-img2vid-xt-1-1`, CPU offload, yêu cầu `>= 14 GB` VRAM -> chạy mượt trên Kaggle `T4 x2` / Modal L4) vào `/tmp/tryvibe-models/svd-xt` (**`0 byte`** chạm `/kaggle/working`). Endpoint `POST /v1/video-vton/animate-still` chạy chung trên **cùng 1 đường hầm HTTPS `cloudflared`**, tạo video catwalk AI MP4/WebP thật 100% trong RAM (`io.BytesIO`, zeroize trong `finally:`) và tự động mở chip tùy chọn **"🎬 Video AI Thật (Cloud 0đ)"** trên Storefront khi `cloudI2vReady: true` (giữ **2.5D Offline 0₫** làm chế độ mặc định tức thì!).
5. **Telemetry Chi Tiết Trên `GET /health` & Kết Nối Nóng Không Cần Khởi Động Lại `./run`**:
   - Endpoint `/health` báo cáo trực tiếp `gpuCount`, `dualGpuActive`, `occlusionMaskReady`, `lcmLoraLoaded`, `tryvibeLoraLoaded`, `cloudI2vReady` bên cạnh `gpuName`, `vramTotalGb`, `frameTunnelReady`.
   - Hỗ trợ **1-Click Copy & Paste khối `.env` trực tiếp vào Admin Portal (`:3001` → `AI Ops & Health`)** để áp dụng nóng ngay lập tức mà **không cần tắt/bật lại `./run`**.
6. **Cam Kết Bảo Mật Zero-Trust & Zero-PII (`0 byte` lưu ổ đĩa)**:
   - Xác thực khóa bí mật `X-TryOn-Worker-Secret` hằng thời gian (`hmac.compare_digest`, fail-closed).
   - Cầu dao ngắt phiên cứng **40 giây** (`TRYON_STREAM_MAX_SECONDS=40`) tự động đóng phiên và ghi đè `0x00` (`zeroize_buffer` + `.zero_()`) lên toàn bộ bộ đệm khung hình, latent cả 2 GPU và bộ đệm Temporal EMA trong RAM. Tuyệt đối **0 byte** chạm `/kaggle/working`.

---

## Cách 1: Chạy Miễn Phí `0đ` Trên Kaggle `GPU T4 x2` (`32 GB VRAM`, Không Cần Thẻ)

1. Truy cập [https://www.kaggle.com/code](https://www.kaggle.com/code) → bấm **New Notebook**.
2. Chọn `File → Import Notebook` → tải tệp **`ml/vton-video/TryVibe_Live_Video_Worker_Kaggle_T4.ipynb`** lên.
3. Mở cột **Settings** bên phải:
   - **Accelerator**: chọn **`GPU T4 x2`** (`2x Tesla T4 = 32 GB VRAM` để kích hoạt `dualGpuActive: true`).
   - **Internet**: bật **`ON`** (để tải trọng số vào `/tmp/tryvibe-models` và mở đường hầm `cloudflared`).
4. Bấm **Run All** (chạy tuần tự 4 ô từ Cell 1 → Cell 4, mất khoảng ~1.5–2 phút):
   - **Cell 1**: Kiểm tra `nvidia-smi` xác nhận `2x Tesla T4` (~32 GB VRAM) & vùng nhớ tạm `/tmp`.
   - **Cell 2**: Cài đặt `fastapi`, `uvicorn`, `aiortc`, `diffusers`, `accelerate`, `transformers`, `peft` và binary `cloudflared`.
   - **Cell 3**: Tải trọn bộ 5 gói trọng số mở (`zhengchong/CatVTON`, `madebyollin/taesd`, `booksforcharlie/stable-diffusion-inpainting`, `mattmdjaga/segformer_b2_clothes`, `latent-consistency/lcm-lora-sdv1-5`) vào `/tmp/tryvibe-models` (**`0 byte`** ghi vào `/kaggle/working`).
   - **Cell 4**: Khởi chạy TryVibe Dual-GPU Video Worker `:4029` + `cloudflared tunnel` và in sẵn khối 4 dòng `.env`:

```dotenv
TRYON_LIVE_VIDEO_PROVIDER=remote_gpu
REMOTE_STREAM_VTON_URL=https://xxxx-xxxx.trycloudflare.com
REMOTE_STREAM_VTON_SECRET=<chuoi-hex-bi-mat-sinh-tu-dong-trong-cell-4>
TRYON_STREAM_MAX_SECONDS=40
```

5. **Áp Dụng Nóng 1-Click Không Cần Khởi Động Lại `./run`**:
   - Sao chép nguyên khối 4 dòng `.env` được in ở Cell 4.
   - Mở **Admin Portal (`http://localhost:3001`) → mục `AI Ops & Health`**, dán trực tiếp khối `.env` vào khung cấu hình Remote GPU và bấm lưu/kiểm tra kết nối — hệ thống nhận ngay `dualGpuActive: true`, `occlusionMaskReady: true`, `lcmLoraLoaded: true` mà **không cần khởi động lại `./run`**!
   - *(Tùy chọn)* Bạn cũng có thể dán vào tệp `.env` gốc của dự án nếu muốn lưu cho lần chạy sau.

---

## Cách 2: Triển Khai Serverless 1 Lệnh Trên Modal (`$30/tháng` Free Starter, Tự Ngủ Sau `60s`)

Modal cung cấp **$30/tháng tín dụng miễn phí** và tự động đưa GPU về trạng thái ngủ (`0 container = $0.00/giờ`) ngay sau **60 giây không có người thử đồ**:

```powershell
# 1. Cài đặt Modal CLI (chỉ cần chạy 1 lần, luôn trỏ TEMP sang ổ D: trên Windows)
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"; $env:TMP = "D:\github\TryVibe\.project-data\tmp"; New-Item -ItemType Directory -Force $env:TEMP | Out-Null
pip install modal
modal setup

# 2. Tạo khóa bí mật dùng chung giữa TryVibe và Modal Worker
modal secret create tryvibe-video-worker-secret REMOTE_STREAM_VTON_SECRET=<chuoi-ngau-nhien-64-ky-tu-hex>

# 3. (Tùy chọn) Tải sẵn trọng số CatVTON + TAESD + SegFormer-B2 + LCM-LoRA vào Modal Volume bằng CPU ($0 tốn GPU)
modal run ml/vton-video/modal_deploy.py

# 4. Triển khai endpoint HTTPS chính thức (tự động ngủ về $0 sau 60s nhàn rỗi!)
modal deploy ml/vton-video/modal_deploy.py
```

Sau khi `modal deploy` hoàn tất, sao chép khối `.env` sau và **dán trực tiếp vào Admin Portal (`http://localhost:3001` → `AI Ops & Health`)** không cần khởi động lại `./run`:

```dotenv
TRYON_LIVE_VIDEO_PROVIDER=remote_gpu
REMOTE_STREAM_VTON_URL=https://<workspace>--tryvibe-live-video-vton-worker-serve.modal.run
REMOTE_STREAM_VTON_SECRET=<cung-gia-tri-da-tao-o-buoc-2>
TRYON_STREAM_MAX_SECONDS=40
```

---

## Kiểm Tra Nhanh Telemetry `/health` Từ Laptop (`PowerShell`)

```powershell
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"; $env:TMP = "D:\github\TryVibe\.project-data\tmp"; New-Item -ItemType Directory -Force $env:TEMP | Out-Null

# Xác nhận gpuCount, dualGpuActive, occlusionMaskReady, lcmLoraLoaded (không cần header bí mật cho /health)
Invoke-RestMethod -Uri "<REMOTE_STREAM_VTON_URL>/health" | ConvertTo-Json -Depth 4
```
