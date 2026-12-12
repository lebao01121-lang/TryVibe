# TryVibe Self-Hosted 24GB+ GPU Real-Time Video VTON Worker (`:4029`)

Standalone FastAPI GPU inference service for **Giai đoạn 2B — 100% Self-Hosted Remote Video VTON** (`lotrinh.md`).  
Runs on any **24 GB+ VRAM NVIDIA GPU node** (RTX 4090, A100, L40S, or L4 on RunPod, Vast.ai, LAN workstation, or Google Colab Pro) with **zero third-party SaaS dependency** and **zero user-frame disk retention**.

---

## Capabilities

| Mode | Endpoint | Target Hardware | Output |
| :--- | :--- | :--- | :--- |
| **Health & Telemetry** | `GET /health` | Any host | GPU name, VRAM total/free, `webrtcReady`, `motionClipReady`, `activeSessions`, `maxStreamSeconds=40` |
| **Live WebRTC Stream Offer** | `POST /v1/video-vton/stream/offer` | `>= 20 GB` VRAM (`RTX 4090 / A100 / 2x T4`) | Real-time `aiortc` SDP answer (`StreamVTON TensorRT` / `CatVTON+TAESD`) with hard **40s** server circuit breaker |
| **Tunnel Live Frame Synthesis** | `POST /v1/video-vton/stream/{session_id}/frame` | `>= 15 GB` VRAM (`Kaggle 2x T4 / Colab T4 / Modal`) | HTTPS-tunnel friendly binary/base64 per-frame `CatVTON + TAESD` synthesis (works behind `trycloudflare.com` where UDP WebRTC ports are blocked) |
| **Live Garment Hot-Swap** | `POST /v1/video-vton/stream/{session_id}/hot-swap` | Active stream session | Swaps garment reference in-track **without dropping WebRTC/tunnel**, emits `180ms` transition token & increments `hotSwapCount` |
| **Immediate Teardown** | `DELETE /v1/video-vton/stream/{session_id}` | Active WebRTC session | Closes peer connection, drops video track, zeroizes all RAM frame/garment buffers |
| **Motion Clip Try-On (3–5s)** | `POST /v1/video-vton/motion-clip` | `>= 20 GB` VRAM | Spatiotemporal video VTON via **`CatV2TON`** (`zhengchong/CatV2TON`) or **`MagicTryOn-1.3B-Turbo`** (`Wan2.1` DiT) -> in-memory H.264 MP4 / WebM |

---

## Zero-Trust Security Guarantees

1. **Constant-Time Worker Authentication (`401 INVALID_WORKER_SECRET`)**: Every non-health endpoint verifies `X-TryOn-Worker-Secret` via `hmac.compare_digest` (fail-closed when secret is unset).
2. **Hard `40s` WebRTC Circuit Breaker (`TRYON_STREAM_MAX_SECONDS=40`)**: Server-side timer strictly clamps duration `<= 40s`, auto-closes the peer connection, drops tracks, and zeroizes memory at expiry.
3. **Strict Magic Bytes Validation**: Validates authentic JPEG/PNG/WebP images (`PIL.Image.verify()`) and MP4 (`ftyp`) / WebM (`EBML`) clips before inference.
4. **Zero Disk Retention**: All user frames and garments stay in RAM (`bytearray` / `io.BytesIO`) and are overwritten with zeros immediately on hot-swap, teardown, or clip completion.
5. **Honest Readiness (ZERO Fake 2D Paste)**: Returns `503 REMOTE_GPU_INSUFFICIENT_VRAM` on `< 20 GB` VRAM GPUs and `503 VIDEO_WEIGHTS_NOT_INSTALLED` (with download guide) when model checkpoints are missing.

---

## Downloading Model Weights (on your 24 GB+ GPU Node)

Place checkpoints inside your mounted `VIDEO_VTON_MODELS_DIR` (default `/models`):

```bash
# 1. CatV2TON (3-5s Motion Clip Try-On)
huggingface-cli download zhengchong/CatV2TON --local-dir /models/catv2ton

# 2. MagicTryOn-1.3B-Turbo (Wan2.1 DiT Motion Clip Try-On)
huggingface-cli download vivoCameraResearch/Magic-TryOn --local-dir /models/magic-tryon-1.3b-turbo

# 3. StreamVTON TensorRT FP16 engine (Live WebRTC 12-20 FPS @ 720p)
mkdir -p /models/stream-vton-trt
# Build/place unet_fp16.engine, vae_fp16.engine, stream_vton_config.json here
```

---

## Deployment Guides

### 1. LAN RTX 4090 / Local Linux Server (Docker Compose with NVIDIA Runtime)

```bash
export REMOTE_STREAM_VTON_SECRET="$(openssl rand -hex 32)"
export VIDEO_VTON_MODELS_DIR="/srv/tryvibe-models/video-vton"

docker compose -f infra/docker/docker-compose.video-gpu.yml up -d --build
curl -fsS http://127.0.0.1:4029/health
```

> Put Caddy / Nginx / Cloudflare Tunnel with TLS (`https://gpu-4090.yourdomain.com`) in front of `:4029` when connecting over LAN/WAN. TryVibe's SSRF guard allows `http://127.0.0.1:4029` (loopback / SSH tunnel) or `https://<public-gpu-node>`.

### 2. RunPod (RTX 4090 24 GB — ~$0.39/hr on-demand)

1. Push/build `services/ai-tryon-video-worker/Dockerfile` to your container registry (or clone repo on a RunPod PyTorch CUDA 12.4 pod).
2. Expose HTTP port **`4029`** in Pod Template (RunPod auto-provisions `https://<pod-id>-4029.proxy.runpod.net`).
3. Mount a Network Volume at `/models` containing `catv2ton/`, `magic-tryon-1.3b-turbo/`, and/or `stream-vton-trt/`.
4. Set Pod Environment Variables:
   - `REMOTE_STREAM_VTON_SECRET=<strong-random-hex-secret>`
   - `TRYON_STREAM_MAX_SECONDS=40`
   - `VIDEO_VTON_MIN_VRAM_GB=20.0`
   - `VIDEO_VTON_LIVE_ENGINE_MODE=stream_vton_trt`

### 3. Vast.ai (RTX 4090 / A100 24–80 GB)

1. Launch Docker instance with `nvidia/cuda:12.4` support, map port `4029`, and attach persistent storage at `/models`.
2. Either expose behind HTTPS reverse proxy OR forward securely to your laptop via SSH loopback tunnel:
   ```bash
   ssh -N -L 127.0.0.1:4029:127.0.0.1:4029 root@<vast-instance-ip> -p <vast-ssh-port>
   ```
   Then set `REMOTE_STREAM_VTON_URL=http://127.0.0.1:4029` in TryVibe `.env`.

### 4. Google Colab Pro (`L4 24 GB` / `A100 40 GB`)

1. Install dependencies in Colab cell: `pip install -e "./services/ai-tryon-video-worker[cuda]"`.
2. Download weights into `/content/models/catv2ton` (`VIDEO_VTON_MODELS_DIR=/content/models`).
3. Start `REMOTE_STREAM_VTON_SECRET=<secret> uvicorn app.main:app --host 127.0.0.1 --port 4029` and expose via `cloudflared tunnel --url http://127.0.0.1:4029` to get an `https://*.trycloudflare.com` endpoint.

---

## Wiring into TryVibe Orchestrator (`.env`)

In the TryVibe root `.env` (on your laptop/orchestrator host):

```dotenv
TRYON_LIVE_VIDEO_PROVIDER=remote_gpu
REMOTE_STREAM_VTON_URL=https://<your-gpu-node-or-runpod-proxy>
# Or via SSH loopback tunnel:
# REMOTE_STREAM_VTON_URL=http://127.0.0.1:4029
REMOTE_STREAM_VTON_SECRET=<exact-same-secret-as-gpu-worker>
TRYON_STREAM_MAX_SECONDS=40
```

When `REMOTE_STREAM_VTON_URL` is unset or the GPU node is offline, TryVibe honestly returns `503 REMOTE_STREAM_GPU_REQUIRED` and falls back gracefully to the 100% offline 4 GB CatVTON HD worker (`:4019`) without ever pasting 2D stickers.

---

## Running Contract Tests on Development Laptop (Zero Torch Required)

```powershell
$env:TEMP="D:\github\TryVibe\.project-data\tmp"
$env:TMP="D:\github\TryVibe\.project-data\tmp"
services\ai-tryon\.venv\Scripts\python.exe -m pytest `
  services/ai-tryon-video-worker/tests/test_video_worker_contract.py `
  services/ai-tryon/tests/test_remote_video_worker.py -v
```
