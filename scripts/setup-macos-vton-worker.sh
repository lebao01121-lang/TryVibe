#!/usr/bin/env bash
# ============================================================================
# TryVibe — 100% 0₫ Local Apple Silicon MPS CatVTON Worker Setup (:4019)
# ============================================================================
# Creates `.project-data/vton-worker-venv` (Python 3.12 via `uv`), installs
# `services/ai-tryon-worker[mps,dev]`, keeps ALL caches/tmp strictly inside
# `.project-data/`, and verifies Apple Metal (MPS), Diffusers, CoreML ONNX,
# and local 4.7 GB CatVTON weights.
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

export PATH="$HOME/.local/bin:$HOME/.local/node/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"
if [[ "$OS_NAME" != "Darwin" || "$ARCH_NAME" != "arm64" ]]; then
  echo "[ERR] This script targets macOS Apple Silicon (Darwin arm64). Detected: ${OS_NAME} ${ARCH_NAME}." >&2
  exit 1
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "[ERR] 'uv' is not installed or not on PATH. Install uv first (e.g. curl -LsSf https://astral.sh/uv/install.sh | sh)." >&2
  exit 1
fi

PROJECT_DATA="$REPO_ROOT/.project-data"
VENV_DIR="$PROJECT_DATA/vton-worker-venv"
TMP_DIR="$PROJECT_DATA/tmp"
UV_CACHE="$PROJECT_DATA/uv-cache"
PIP_CACHE="$PROJECT_DATA/pip-cache"
AI_MODELS="$PROJECT_DATA/ai-models"

mkdir -p "$TMP_DIR" "$UV_CACHE" "$PIP_CACHE" "$AI_MODELS/huggingface" "$AI_MODELS/torch" "$AI_MODELS/cache"

export TMPDIR="$TMP_DIR"
export TEMP="$TMP_DIR"
export TMP="$TMP_DIR"
export UV_CACHE_DIR="$UV_CACHE"
export PIP_CACHE_DIR="$PIP_CACHE"
export HF_HOME="$AI_MODELS/huggingface"
export TORCH_HOME="$AI_MODELS/torch"
export XDG_CACHE_HOME="$AI_MODELS/cache"
export PYTORCH_ENABLE_MPS_FALLBACK=1

echo "========================================================================"
echo "  TryVibe — Apple Silicon MPS CatVTON Worker Setup (:4019 · 0₫ Offline)"
echo "========================================================================"
echo "  Repo Root   : $REPO_ROOT"
echo "  Venv Target : $VENV_DIR"
echo "  UV Cache    : $UV_CACHE"
echo "  Models Dir  : $AI_MODELS"
echo ""

echo "[1/3] Creating/verifying Python 3.12 virtualenv via uv..."
uv venv --python 3.12 --allow-existing "$VENV_DIR"
VENV_PYTHON="$VENV_DIR/bin/python"

if [[ ! -x "$VENV_PYTHON" ]]; then
  echo "[ERR] Virtualenv python not found at $VENV_PYTHON" >&2
  exit 1
fi

echo "[2/3] Installing services/ai-tryon-worker[mps,dev] into .project-data/vton-worker-venv..."
uv pip install --python "$VENV_PYTHON" -e "$REPO_ROOT/services/ai-tryon-worker[mps,dev]"

echo "[3/3] Running Apple Silicon MPS, Diffusers, CoreML ONNX & local CatVTON weights self-check..."
"$VENV_PYTHON" - "$REPO_ROOT" <<'PYEOF'
import os
import sys
from pathlib import Path

repo_root = Path(sys.argv[1]).resolve()
models_dir = repo_root / ".project-data" / "ai-models"

import torch
import diffusers
import peft
import accelerate
import transformers
import safetensors
import onnxruntime as ort

mps_built = bool(torch.backends.mps.is_built())
mps_avail = bool(torch.backends.mps.is_available())
print(f"  [OK] Python        : {sys.version.split()[0]}")
print(f"  [OK] PyTorch       : {torch.__version__} (mps_built={mps_built}, mps_available={mps_avail})")
print(f"  [OK] Diffusers     : {diffusers.__version__} | PEFT {peft.__version__} | Accelerate {accelerate.__version__} | Transformers {transformers.__version__}")

if not (mps_built and mps_avail):
    print("  [ERR] torch.backends.mps.is_available() is False!", file=sys.stderr)
    sys.exit(2)

# Tiny Metal compute check
x = torch.ones((16, 16), device="mps", dtype=torch.float16)
y = (x @ x).float().sum().item()
if abs(y - 4096.0) > 1.0:
    print(f"  [ERR] MPS smoke matmul returned unexpected value: {y}", file=sys.stderr)
    sys.exit(3)
if hasattr(torch.mps, "recommended_max_memory"):
    rec_mb = int(torch.mps.recommended_max_memory() // (1024 * 1024))
    print(f"  [OK] Metal Compute : PASS (recommended_max_memory={rec_mb} MB)")
else:
    print("  [OK] Metal Compute : PASS")
torch.mps.empty_cache()

providers = ort.get_available_providers()
has_coreml = "CoreMLExecutionProvider" in providers
print(f"  [OK] ONNX Runtime  : {ort.__version__} (providers={providers}, CoreML={has_coreml})")

required_checks = [
    ("sd15-inpainting/model_index.json", models_dir / "sd15-inpainting" / "model_index.json"),
    ("sd15-inpainting/unet", models_dir / "sd15-inpainting" / "unet"),
    ("sd15-inpainting/vae", models_dir / "sd15-inpainting" / "vae"),
    ("catvton-attn/model.safetensors", models_dir / "catvton-attn" / "model.safetensors"),
    ("sd-vae-ft-mse", models_dir / "sd-vae-ft-mse" / "diffusion_pytorch_model.safetensors"),
    ("segformer_b2_clothes.onnx", models_dir / "segformer-clothes" / "segformer_b2_clothes.onnx"),
    ("depth_anything_v2_vits.onnx", models_dir / "depth-anything-v2" / "depth_anything_v2_vits.onnx"),
    ("span_2x.onnx", models_dir / "upscaler" / "span_2x.onnx"),
]

missing_required = []
total_bytes = 0
for p in models_dir.rglob("*"):
    if p.is_file():
        try:
            total_bytes += p.stat().st_size
        except OSError:
            pass

for label, path in required_checks:
    exists = path.exists()
    status = "OK" if exists else "MISSING"
    print(f"  [{status}] Weight       : {label}")
    if not exists and label.startswith(("sd15-inpainting", "catvton-attn")):
        missing_required.append(label)

print(f"  [OK] Local Weights : {total_bytes / (1024 ** 3):.2f} GB in {models_dir}")
if missing_required:
    print(f"  [ERR] Missing required CatVTON weights: {missing_required}", file=sys.stderr)
    sys.exit(4)

# Verify worker readiness snapshot reports deviceBackend="mps" & weightsReady=True
sys.path.insert(0, str(repo_root / "services" / "ai-tryon-worker"))
from app.catvton_engine import CatVtonLocal4GbEngine
from app.config import WorkerSettings

settings = WorkerSettings(local_vton_models_dir=str(models_dir))
engine = CatVtonLocal4GbEngine(settings=settings)
snap = engine.inspect_readiness().to_dict()
print(
    f"  [OK] Worker Health : deviceBackend={snap['deviceBackend']} | mpsAvailable={snap['mpsAvailable']} "
    f"| weightsReady={snap['weightsReady']} | gpuName={snap['gpuName']}"
)
if snap["deviceBackend"] != "mps" or not snap["mpsAvailable"] or not snap["weightsReady"]:
    print(f"  [ERR] Unexpected readiness snapshot: {snap}", file=sys.stderr)
    sys.exit(5)
PYEOF

echo ""
echo "[PASS] TryVibe Apple Silicon MPS CatVTON Worker (:4019) is ready!"
echo "       Run './run' (or './run --tryon-dev') to auto-start VTON-GPU :4019 on Apple Silicon MPS."
