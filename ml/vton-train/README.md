# TryVibe Self-Hosted VTON Training & Evaluation Suite (`ml/vton-train/`)

Bộ pipeline huấn luyện và đánh giá **AI Virtual Try-On 100% Tự Chủ (Self-Hosted, 0đ, Zero Third-Party API)** dành riêng cho máy trạm TryVibe:

- **Laptop vận hành**: `Intel Core i7-12700H` · `16 GB RAM` · `NVIDIA GeForce RTX 3050 Ti Laptop GPU (4 GB VRAM)`
- **Lưu trữ**: 100% dữ liệu tạm, cache, venv, dataset, bundle, backup và model đặt trên ổ **`D:\github\TryVibe\.project-data\`** — **TUYỆT ĐỐI KHÔNG ghi file nặng lên ổ `C:`**.
- **Dataset Zero-PII chuẩn TryVibe (`512×680`)**: **`136` cặp ảnh Zero-PII** (`128 train` = `24` cặp gốc + `8` cặp biến thể màu catalog thật + `96` cặp tăng cường tư thế tự nhiên & ánh sáng phòng cân bằng 0-bias; **`8 val` giữ nguyên 100% bất biến** để benchmark công bằng).
- **Huấn luyện LoRA linh hoạt**:
  - **Phương án A (Khuyến nghị — 0đ trên Kaggle Free GPU T4/P100 hoặc Google Colab T4)**: Upload 1 file duy nhất **`tryvibe_cloud_train_bundle.zip`** (~`115 MB`), gắn trực tiếp **`VITON-HD`** (`high-resolution-viton-zalando-dataset`) bằng 1 click trên Kaggle (**0 GB tải về laptop**!), trộn chống quên **70% VITON-HD / 30% TryVibe**, huấn luyện CatVTON Self-Attention LoRA (`r=16`, `lora_alpha=32`, `512×680`) trực tiếp trên nền trọng số gốc **`zhengchong/CatVTON`** → tải DUY NHẤT 1 file **`tryvibe_catvton_lora.safetensors`** (~`3.1 MB`) về cài bằng **1 lệnh PowerShell** để chạy **100% offline trên RTX 3050 Ti 4 GB**!
  - **100% Offline trên Laptop RTX 3050 Ti 4 GB (`--preset local-4gb`)**: Pre-encode latent bằng `sd-vae-ft-mse` → xả sạch VAE trước khi nạp UNet `fp16` + `catvton-attn` + `SkipAttnProcessor` + `set_attention_slice("max")` + `gradient_checkpointing`, train LoRA `attn1` (`r=4`, `alpha=8`, `399,360` tham số, `384×512`, đỉnh VRAM `< 3.4 GB`).

---

## 1. Nguyên Tắc Bất Khả Xâm Phạm (Zero-PII Invariant)

> [!CAUTION]
> **ZERO-PII GATE**: Toàn bộ script training, đóng gói bundle và cài đặt đều tự động gọi [`zero_pii_guard.py`](./zero_pii_guard.py) trước và sau khi đọc/ghi dữ liệu. Pipeline sẽ **lập tức dừng với mã lỗi `exit 2`** nếu phát hiện bất kỳ đường dẫn, bucket hoặc metadata nào chứa:
> - `atelier-private-tryon`
> - `temp_user_images`
> - Ảnh try-on khách hàng upload, email, số điện thoại, `customer_id`, JWT/API key hoặc file `.env`.

**Nguồn dữ liệu hợp lệ duy nhất**:
1. Tài sản công khai TryVibe: `apps/storefront/public/images/seasons-vitrine`, `apps/storefront/public/images/tryon-models`, `infra/seeds/real-assets-cache/processed` (hoặc `infra/seeds/assets/processed`), `atelier-public`, `atelier-garments`.
2. Bộ dữ liệu nghiên cứu công khai: `VITON-HD` (`high-resolution-viton-zalando-dataset` / `zalando-hd-resized`), `DressCode` (trộn chống quên **70% Public / 30% TryVibe**).

---

## 2. Phương Án A (Khuyến Nghị — 0đ, 1-Click): Train CatVTON LoRA Trên Kaggle / Colab T4 → Nạp Offline RTX 3050 Ti

Quy trình này dành cho bạn khi **chưa có bộ `VITON-HD` trên laptop** — toàn bộ quá trình chỉ tốn **0đ**, không tải hàng chục GB dataset về máy, và sản phẩm cuối cùng chỉ nặng **~3.1 MB**!

### Bước A1: Đóng Gói 1 File Bundle Duy Nhất Trên Laptop (100% Zero-PII, 100% Ổ `D:`)

Mở PowerShell tại `D:\github\TryVibe` và chạy:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1
```

Script tự động:
1. Chạy `zero_pii_guard.py --self-test --scan-dir` & `prepare_tryvibe_vton_dataset.py --verify-only`.
2. Loại bỏ tuyệt đối `.env`, `__pycache__`, `*.pyc`, khóa bí mật và mọi đường dẫn riêng tư.
3. Tạo 1 file nén chuẩn Linux POSIX paths tại:
   - **`D:\github\TryVibe\.project-data\vton-train\tryvibe_cloud_train_bundle.zip`** (~`115 MB`, chứa đủ `ml/vton-train/*.py` + `128 train / 8 val` Zero-PII TryVibe)
   - Kèm file kiểm tra toàn vẹn `tryvibe_cloud_train_bundle.zip.sha256`.

---

### Bước A2 (Khuyên Dùng): Huấn Luyện 1-Click Trên **Kaggle Free GPU T4 / P100** (30 giờ/tuần miễn phí, 0 GB VITON-HD về máy)

Chỉ cần đúng **4 cú click**:

1. **Tạo Notebook & Bật GPU**:
   - Truy cập [Kaggle Code](https://www.kaggle.com/code) → bấm **New Notebook**.
   - Ở cột **Settings** bên phải:
     - **Accelerator**: chọn **`GPU T4 x2`** (khuyên dùng) hoặc **`GPU T4`** / **`GPU P100`**.
     - **Internet**: bật **`ON`** (để tải `booksforcharlie/stable-diffusion-inpainting`, `stabilityai/sd-vae-ft-mse` và `zhengchong/CatVTON`).
     - **Persistence** *(tùy chọn)*: chọn **`Files only`** để giữ checkpoint nếu cần nối tiếp.
2. **Gắn 2 Đầu Vào (`+ Add Input` ở cột bên phải)**:
   - **Input 1 (VITON-HD công khai)**: Bấm **`+ Add Input`** → tìm chính xác tên dataset **`high-resolution-viton-zalando-dataset`** → bấm dấu **`+`**. *(Không cần tải gì về laptop!)*
   - **Input 2 (TryVibe Bundle ~115 MB)**: Upload file **`tryvibe_cloud_train_bundle.zip`** lên Kaggle dưới dạng **Private Dataset** → bấm **`+ Add Input`** gắn vào Notebook.
3. **Import Notebook & Chạy Tự Động**:
   - Chọn `File → Import Notebook` → chọn [`ml/vton-train/notebooks/TryVibe_VTON_Train_Kaggle_T4.ipynb`](./notebooks/TryVibe_VTON_Train_Kaggle_T4.ipynb).
   - Bấm **Run All** *(hoặc **Save & Run All (Commit)** để Kaggle chạy nền an toàn kể cả khi bạn tắt máy!)*.
   - Notebook tự động: nhận diện `/kaggle/input/**`, chạy Zero-PII Gate, trộn **70% VITON-HD + 30% TryVibe** (giữ nguyên **8 cặp `val` TryVibe độc lập**), nạp đúng trọng số gốc **`zhengchong/CatVTON`** (`mix-48k-1024/attention/model.safetensors`) trước khi gắn PEFT LoRA (`r=16, lora_alpha=32, 512×680`), lưu checkpoint nối tiếp (`--resume-from-checkpoint latest`), hiển thị lưới ảnh so sánh trực quan (`[Person | Garment | Mask | Generated]`) và bảng điểm định lượng (`evaluate_vton_metrics.py`) ngay trong notebook!
4. **Tải DUY NHẤT File LoRA (~3.1 MB) Về Laptop**:
   - Mở mục **Output (`/kaggle/working/exports/`)**, tải **`tryvibe_catvton_lora.safetensors`** (và `SHA256SUMS.txt` để đối chiếu).

---

### Bước A2 (Thay Thế): Huấn Luyện Trên **Google Colab Free T4 16 GB** (Lưu Checkpoint Bền Vững Qua Google Drive)

Nếu bạn thích chạy trên Google Colab (có Google Drive giữ checkpoint tự động resume nếu phiên Colab bị ngắt):

1. Upload file **`tryvibe_cloud_train_bundle.zip`** (~`115 MB`) vào Google Drive thư mục `MyDrive/TryVibe-VTON/` *(hoặc upload trực tiếp từ trình duyệt ở Bước 3 trong notebook)*.
2. Mở [`ml/vton-train/notebooks/TryVibe_VTON_Train_Colab_T4.ipynb`](./notebooks/TryVibe_VTON_Train_Colab_T4.ipynb) trên Google Colab → chọn `Runtime → Change runtime type → T4 GPU`.
3. *(Tùy chọn trộn 70/30 VITON-HD trên Colab)*: Đặt thư mục/zip `VITON-HD` vào `MyDrive/TryVibe-VTON/VITON-HD`, **hoặc** bật `ENABLE_KAGGLE_VITON_PULL = True` ở Cell 1 và cấu hình `KAGGLE_USERNAME` / `KAGGLE_KEY` trong **Colab Secrets** *(không bao giờ dán token vào code!)*.
4. Chọn `Runtime → Run all`. Checkpoint (`checkpoint-XXXXXX/`) và file xuất (`tryvibe_catvton_lora.safetensors`, `vton-benchmark-report.json`, `val_grid_final.png`, `SHA256SUMS.txt`) tự động lưu vào `MyDrive/TryVibe-VTON-Exports/`.

---

### Bước A3: Cài Đặt LoRA Vào Laptop RTX 3050 Ti Bằng 1 Lệnh PowerShell (Tự Kiểm Tra + Tự Backup + Smoke Test Offline)

Sau khi tải **`tryvibe_catvton_lora.safetensors`** về thư mục `Downloads`, chạy đúng **1 lệnh** tại `D:\github\TryVibe`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 `
  -LoraPath "$env:USERPROFILE\Downloads\tryvibe_catvton_lora.safetensors"
```

*(Tùy chọn kiểm tra khớp mã băm từ `SHA256SUMS.txt`)*:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 `
  -LoraPath "$env:USERPROFILE\Downloads\tryvibe_catvton_lora.safetensors" `
  -ExpectedSha256 "<chuoi-sha256-tu-notebook>"
```

*(Hoặc chỉ kiểm tra không ghi đè model hiện tại)*:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 `
  -LoraPath "D:\github\TryVibe\.project-data\ai-models\tryvibe-vton-lora\tryvibe_catvton_lora.safetensors" `
  -CheckOnly -SmokeTest
```

Script `scripts/install-vton-lora.ps1` tự động làm đủ 5 việc an toàn:
1. Kiểm tra cấu trúc binary **safetensors magic header**, phạm vi offset và toàn vẹn SHA-256 (chặn ngay file tải lỗi/hỏng).
2. Kiểm tra **100% khóa `attn1`** (`unet.*.attn1.{to_q,to_k,to_v,to_out.0}`), đồng nhất rank `r` (ví dụ `r=16`), `lora_alpha` (`32`), `lora_adapter_metadata` của PEFT/Diffusers, và quét `NaN/Inf` trên từng tensor.
3. Chạy **Offline Compatibility Smoke Test** (100% offline trên ổ `D:`, 0 gọi mạng) nạp thử LoRA + `fuse_lora(0.85)` lên kiến trúc `SD 1.5 Inpainting UNet` cục bộ.
4. Tự động sao lưu bản LoRA cũ sang `D:\github\TryVibe\.project-data\vton-train\lora-backups\` trước khi cài đặt atomic vào `D:\github\TryVibe\.project-data\ai-models\tryvibe-vton-lora\tryvibe_catvton_lora.safetensors`.
5. Ghi biên nhận cài đặt Zero-PII `INSTALLED_LORA_INFO.json`.

Cuối cùng, khởi động (hoặc khởi động lại) Local GPU Worker 100% offline trên RTX 3050 Ti 4 GB:

```powershell
pnpm vton:worker
```

---

## 3. Cấu Trúc Thư Mục & Công Cụ Liên Quan

| Tệp | Chức năng chính | Chạy ở đâu |
| --- | --- | --- |
| [`pyproject.toml`](./pyproject.toml) | Khai báo môi trường GPU độc lập (`tryvibe-vton-train`), tách biệt khỏi `services/ai-tryon/.venv` | Venv riêng trên `D:` / Cloud |
| [`zero_pii_guard.py`](./zero_pii_guard.py) | Cổng chặn Zero-PII tự động (exit code 2) + bảo vệ ổ `C:` | Laptop & Cloud |
| [`prepare_tryvibe_vton_dataset.py`](./prepare_tryvibe_vton_dataset.py) | Tạo dataset Zero-PII TryVibe (`128 train / 8 val`) & trộn 70/30 với `VITON-HD` / `DressCode` (`--existing-tryvibe-dir`, `--viton-hd-dir`, `--max-public-samples`, `--public-mix-ratio`) | Laptop & Cloud |
| [`train_segformer_local_4gb.py`](./train_segformer_local_4gb.py) | Fine-tune `nvidia/mit-b0` (`SegFormer-B0`) 8 lớp vừa khít **RTX 3050 Ti 4GB** (`< 3.4 GB VRAM`) + xuất ONNX (`< 120 MB RAM`) | Laptop **RTX 3050 Ti 4GB** |
| [`train_catvton_lora.py`](./train_catvton_lora.py) | Huấn luyện **CatVTON Self-Attention LoRA** trên nền `zhengchong/CatVTON` + `sd-vae-ft-mse` (Zero CLIP, Zero ReferenceNet, `--resume-from-checkpoint latest`, `--export-val-predictions-dir`): hỗ trợ `colab-t4-512`, `colab-t4`, `rtx4090`, và `local-4gb` | **Kaggle / Colab T4 (`0đ`)** hoặc Laptop RTX 3050 Ti |
| [`evaluate_vton_metrics.py`](./evaluate_vton_metrics.py) | Benchmark định lượng qua 6 cổng nghiệm thu (`SSIM ≥ 0.86`, `ΔE ≤ 8.0`, `Ghosting ≤ 0.15`, `LPIPS ≤ 0.11`, `FID ≤ 12.0`, `CLIP-I ≥ 0.88`) | Laptop & Cloud |
| [`notebooks/TryVibe_VTON_Train_Kaggle_T4.ipynb`](./notebooks/TryVibe_VTON_Train_Kaggle_T4.ipynb) | **Notebook 1-Click Phương án A cho Kaggle Free T4/P100** (tự nhận diện `VITON-HD` + bundle, trộn 70/30, train, hiển thị lưới ảnh & bảng điểm, xuất `SHA256SUMS.txt`) | **Kaggle Free GPU (Khuyên dùng)** |
| [`notebooks/TryVibe_VTON_Train_Colab_T4.ipynb`](./notebooks/TryVibe_VTON_Train_Colab_T4.ipynb) | Notebook 1-Bundle cho Google Colab T4 16GB (tự resume checkpoint trên Google Drive, hỗ trợ kéo `VITON-HD` tùy chọn) | Google Colab Free T4 |
| [`../../scripts/package-vton-cloud-bundle.ps1`](../../scripts/package-vton-cloud-bundle.ps1) | Đóng gói `tryvibe_cloud_train_bundle.zip` (~115 MB) chuẩn Zero-PII & POSIX paths trên ổ `D:` | Laptop Windows |
| [`../../scripts/install-vton-lora.ps1`](../../scripts/install-vton-lora.ps1) | Kiểm tra safetensors/PEFT `attn1` + offline UNet fuse smoke test + tự backup + cài LoRA vào ổ `D:` | Laptop Windows |

---

## 4. Kiểm Thử Nhanh Trên Laptop (`--dry-run`, Không Cần `torch`)

Backend web `services/ai-tryon/.venv` cố ý **KHÔNG cài `torch`** để giữ RAM laptop dưới `160 MB`. Bạn có thể xác minh toàn bộ 4 pipeline ngay lập tức bằng PowerShell (mọi file tạm nằm trên `D:`):

```powershell
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"
$env:TMP  = "D:\github\TryVibe\.project-data\tmp"
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
$PY = "D:\github\TryVibe\services\ai-tryon\.venv\Scripts\python.exe"

# 1. Kiểm thử Zero-PII Dataset Builder trên ảnh thật TryVibe
& $PY ml/vton-train/prepare_tryvibe_vton_dataset.py --dry-run

# 2. Kiểm thử cấu hình + ngân sách VRAM (< 3.4 GB) cho SegFormer-B0 trên RTX 3050 Ti 4GB
& $PY ml/vton-train/train_segformer_local_4gb.py --dry-run

# 3. Kiểm thử cấu hình CatVTON Self-Attention LoRA (Colab/Kaggle T4 16GB & Local RTX 3050 Ti 4GB)
& $PY ml/vton-train/train_catvton_lora.py --preset colab-t4-512 --dry-run
& $PY ml/vton-train/train_catvton_lora.py --preset local-4gb --dry-run

# 4. Kiểm thử Benchmark định lượng (SSIM, CIE-Lab ΔE, Ghosting Score)
& $PY ml/vton-train/evaluate_vton_metrics.py --dry-run
```

---

## 5. Quy Trình Huấn Luyện Cục Bộ 100% Offline Trên Laptop RTX 3050 Ti 4 GB (Tùy Chọn)

### 5.1 Tạo Lại Bộ Dataset Zero-PII Mở Rộng Trên Laptop (`136` cặp: `128 train / 8 val`)

```powershell
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"
$env:TMP  = "D:\github\TryVibe\.project-data\tmp"
$PY = "D:\github\TryVibe\.project-data\vton-worker-venv\Scripts\python.exe"

& $PY ml/vton-train/prepare_tryvibe_vton_dataset.py `
  --width 512 --height 680 `
  --include-augmentations `
  --preserve-val-split `
  --output-dir "D:\github\TryVibe\.project-data\vton-train\dataset"
```

### 5.2 Huấn Luyện `SegFormer-B0` Trực Tiếp Trên RTX 3050 Ti 4 GB & Xuất ONNX

```powershell
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"
$env:TMP  = "D:\github\TryVibe\.project-data\tmp"
$WORKER_PY = "D:\github\TryVibe\.project-data\vton-worker-venv\Scripts\python.exe"

& $WORKER_PY ml/vton-train/train_segformer_local_4gb.py `
  --dataset-dir "D:\github\TryVibe\.project-data\vton-train\dataset" `
  --epochs 25 `
  --onnx-export-path "D:\github\TryVibe\.project-data\ai-models\segformer-clothes\segformer_b0_clothes.onnx"
```

### 5.3 Huấn Luyện Nhanh `CatVTON LoRA` 100% Offline Trên RTX 3050 Ti 4 GB (`--preset local-4gb`)

Không cần cloud hay `bitsandbytes`: preset `local-4gb` dùng sẵn `D:\github\TryVibe\.project-data\vton-worker-venv` và bộ weight offline trên ổ `D:`, pre-encode toàn bộ latent rồi **xả sạch VAE trước khi nạp UNet `fp16`**, giữ đỉnh VRAM `< 3.4 GB / 4.0 GB`:

```powershell
$env:TEMP = "D:\github\TryVibe\.project-data\tmp"
$env:TMP  = "D:\github\TryVibe\.project-data\tmp"
$env:HF_HUB_OFFLINE = "1"
$env:TRANSFORMERS_OFFLINE = "1"
$env:DIFFUSERS_OFFLINE = "1"
$WORKER_PY = "D:\github\TryVibe\.project-data\vton-worker-venv\Scripts\python.exe"

& $WORKER_PY ml/vton-train/train_catvton_lora.py `
  --preset local-4gb `
  --local-files-only `
  --dataset-dir "D:\github\TryVibe\.project-data\vton-train\dataset" `
  --max-train-steps 160 `
  --export-lora-path "D:\github\TryVibe\.project-data\vton-train\catvton-lora-runs\tryvibe_catvton_lora_local4gb.safetensors"
```

> [!IMPORTANT]
> **Quality Guard**: Luôn chạy `scripts/install-vton-lora.ps1 -LoraPath <file> -CheckOnly -SmokeTest` và đối chiếu kết quả định lượng (`evaluate_vton_metrics.py`) + lưới ảnh trực quan trước khi đưa LoRA mới vào phục vụ chính thức!

---

## 6. Ngưỡng Nghiệm Thu Sản Xuất TryVibe (`evaluate_vton_metrics.py`)

```powershell
$WORKER_PY = "D:\github\TryVibe\.project-data\vton-worker-venv\Scripts\python.exe"
& $WORKER_PY ml/vton-train/evaluate_vton_metrics.py `
  --gt-dir "D:\github\TryVibe\.project-data\vton-train\dataset\val\person" `
  --pred-dir "D:\github\TryVibe\.project-data\vton-train\val_predictions" `
  --garment-dir "D:\github\TryVibe\.project-data\vton-train\dataset\val\garment" `
  --mask-dir "D:\github\TryVibe\.project-data\vton-train\dataset\val\agnostic_mask" `
  --strict-gates
```

- `SSIM >= 0.86` (Độ tương đồng cấu trúc)
- `CIE-Lab ΔE <= 8.0` (Độ chuẩn màu sắc vải)
- `Ghosting Score <= 0.15` (Không bóng mờ viền quần áo cũ)
- `LPIPS <= 0.11` (Khoảng cách cảm nhận thị giác)
- `FID <= 12.0` (Độ chân thực phân phối ảnh)
- `CLIP-I >= 0.88` (Độ khớp ngữ nghĩa trang phục)

---

## 7. Xử Lý Sự Cố Thường Gặp

- **Lỗi `ZERO-PII GATE ABORT` (exit code 2)**: Đường dẫn hoặc manifest chứa `atelier-private-tryon`, `temp_user_images`, hoặc thông tin khách hàng. Kiểm tra lại nguồn ảnh và chỉ dùng lookbook/catalog công khai.
- **Lỗi `DISK HYGIENE GUARD`**: Đường dẫn đầu ra trên Windows trỏ nhầm vào ổ `C:`. Chuyển toàn bộ `--output-dir` / `-OutputZip` sang `D:\github\TryVibe\.project-data\vton-train\`.
- **Kaggle không thấy `VITON-HD` khi bấm Run All**: Kiểm tra cột phải **Input** đã có dataset **`high-resolution-viton-zalando-dataset`** (hoặc `zalando-hd-resized`) và **`tryvibe_cloud_train_bundle.zip`** chưa; đảm bảo **Settings → Internet = ON** để tải trọng số `zhengchong/CatVTON`.
- **Kaggle/Colab bị ngắt phiên giữa chừng**: Bật lại phiên và bấm **Run All** — `train_catvton_lora.py` truyền sẵn `--resume-from-checkpoint latest` nên tự động tiếp tục từ mốc `checkpoint-XXXXXX/` gần nhất (trên Colab checkpoint lưu thẳng trên Google Drive; trên Kaggle bật **Settings → Persistence = Files only**).
- **Tràn VRAM trên RTX 3050 Ti 4 GB khi train cục bộ**: Dùng `--preset local-4gb --local-files-only` (cho CatVTON LoRA) hoặc giữ mặc định `--width 384 --height 512 --batch-size 2 --grad-accum 8` (cho SegFormer-B0), đồng thời tắt các ứng dụng ngốn VRAM khác.
