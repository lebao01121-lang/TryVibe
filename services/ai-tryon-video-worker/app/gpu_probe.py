"""
Hardware & Weight Readiness Probing for TryVibe 24GB+ GPU Video VTON Worker
===========================================================================
Works cleanly WITHOUT requiring `torch`, `aiortc`, `av`, or `tensorrt` to be
installed on the local development laptop (zero heavy installs in `ai-tryon/.venv`).
"""

from __future__ import annotations

import importlib.util
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import VideoWorkerSettings

WEIGHT_DOWNLOAD_GUIDES: dict[str, dict[str, Any]] = {
    "stream_vton_trt": {
        "repo": "StreamVTON TensorRT FP16 Engine (RunPod/RTX 4090 build)",
        "targetDir": "<VIDEO_VTON_MODELS_DIR>/stream-vton-trt/",
        "expectedFiles": ["unet_fp16.engine", "vae_fp16.engine", "stream_vton_config.json"],
        "command": "python scripts/build_stream_vton_trt.py --output-dir /models/stream-vton-trt --fp16",
    },
    "catv2ton": {
        "repo": "zhengchong/CatV2TON",
        "targetDir": "<VIDEO_VTON_MODELS_DIR>/catv2ton/",
        "expectedFiles": ["model_index.json", "*.safetensors"],
        "command": "huggingface-cli download zhengchong/CatV2TON --local-dir /models/catv2ton",
    },
    "magic_tryon": {
        "repo": "vivoCameraResearch/Magic-TryOn",
        "targetDir": "<VIDEO_VTON_MODELS_DIR>/magic-tryon-1.3b-turbo/",
        "expectedFiles": ["model_index.json", "*.safetensors"],
        "command": "huggingface-cli download vivoCameraResearch/Magic-TryOn --local-dir /models/magic-tryon-1.3b-turbo",
    },
}


@dataclass(frozen=True)
class GpuHardwareInfo:
    gpu_name: str
    vram_total_mb: int
    vram_free_mb: int
    cuda_available: bool
    torch_available: bool = False
    aiortc_available: bool = False
    av_available: bool = False
    diffusers_available: bool = False
    tensorrt_available: bool = False
    gpu_count: int | None = None

    def __post_init__(self) -> None:
        if self.gpu_count is None:
            if not self.cuda_available:
                inferred = 0
            else:
                label = (self.gpu_name or "").strip()
                multi_match = re.match(r"^(\d+)x\s+", label)
                if multi_match:
                    inferred = max(1, int(multi_match.group(1)))
                elif " + " in label:
                    inferred = max(1, len([part for part in label.split(" + ") if part.strip()]))
                else:
                    inferred = 1
            object.__setattr__(self, "gpu_count", inferred)
        else:
            object.__setattr__(self, "gpu_count", max(0, int(self.gpu_count)))

    @property
    def vram_total_gb(self) -> float:
        return round(self.vram_total_mb / 1024.0, 2)

    @property
    def vram_free_gb(self) -> float:
        return round(self.vram_free_mb / 1024.0, 2)

    def meets_min_vram(self, min_vram_gb: float) -> bool:
        return self.cuda_available and self.vram_total_mb >= int(round(min_vram_gb * 1024.0))


@dataclass(frozen=True)
class WeightInventory:
    stream_vton_trt_ready: bool
    catv2ton_ready: bool
    magic_tryon_ready: bool
    catvton_taesd_ready: bool = False
    segformer_b2_ready: bool = False
    lcm_lora_ready: bool = False
    missing_weights: list[str] = field(default_factory=list)
    download_guides: dict[str, dict[str, Any]] = field(default_factory=dict)

    @property
    def supported_backends(self) -> list[str]:
        return ["stream_vton_trt", "catv2ton_clip", "magic_tryon_clip"]

    @property
    def ready_motion_backends(self) -> list[str]:
        out: list[str] = []
        if self.catv2ton_ready:
            out.append("catv2ton")
        if self.magic_tryon_ready:
            out.append("magic_tryon")
        return out


def _has_module(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _probe_nvidia_smi() -> tuple[str, int, int, bool] | None:
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        lines = [ln.strip() for ln in proc.stdout.strip().splitlines() if ln.strip()]
        if not lines:
            return None
        names: list[str] = []
        total_mb = 0
        free_mb = 0
        for ln in lines:
            parts = [p.strip() for p in ln.split(",")]
            if len(parts) < 3:
                continue
            names.append(parts[0] or "NVIDIA GPU")
            total_mb += int(float(parts[1]))
            free_mb += int(float(parts[2]))
        if not names:
            return None
        if len(names) > 1:
            unique_names = list(dict.fromkeys(names))
            label = f"{len(names)}x {unique_names[0]}" if len(unique_names) == 1 else " + ".join(names)
        else:
            label = names[0]
        return label, total_mb, free_mb, True
    except Exception:
        return None


def probe_gpu_hardware() -> GpuHardwareInfo:
    """Probe CUDA GPU name/VRAM via `torch.cuda` if present (aggregating multi-GPU e.g. 2x T4), else `nvidia-smi`, else CPU."""
    torch_avail = _has_module("torch")
    aiortc_avail = _has_module("aiortc")
    av_avail = _has_module("av")
    diffusers_avail = _has_module("diffusers")
    trt_avail = _has_module("tensorrt")

    if torch_avail:
        try:
            import torch  # type: ignore[import-not-found]

            if torch.cuda.is_available():
                dev_count = max(1, int(torch.cuda.device_count()))
                names: list[str] = []
                total_mb = 0
                free_mb = 0
                for idx in range(dev_count):
                    props = torch.cuda.get_device_properties(idx)
                    dev_total = int(props.total_memory // (1024 * 1024))
                    names.append(str(props.name))
                    total_mb += dev_total
                    try:
                        free_bytes, _ = torch.cuda.mem_get_info(idx)
                        free_mb += int(free_bytes // (1024 * 1024))
                    except Exception:
                        free_mb += dev_total
                if dev_count > 1:
                    unique_names = list(dict.fromkeys(names))
                    gpu_label = (
                        f"{dev_count}x {unique_names[0]}"
                        if len(unique_names) == 1
                        else " + ".join(names)
                    )
                else:
                    gpu_label = names[0]
                return GpuHardwareInfo(
                    gpu_name=gpu_label,
                    vram_total_mb=total_mb,
                    vram_free_mb=free_mb,
                    cuda_available=True,
                    torch_available=True,
                    aiortc_available=aiortc_avail,
                    av_available=av_avail,
                    diffusers_available=diffusers_avail,
                    tensorrt_available=trt_avail,
                    gpu_count=dev_count,
                )
        except Exception:
            pass

    smi = _probe_nvidia_smi()
    if smi is not None:
        name, total_mb, free_mb, cuda_ok = smi
        return GpuHardwareInfo(
            gpu_name=name,
            vram_total_mb=total_mb,
            vram_free_mb=free_mb,
            cuda_available=cuda_ok,
            torch_available=torch_avail,
            aiortc_available=aiortc_avail,
            av_available=av_avail,
            diffusers_available=diffusers_avail,
            tensorrt_available=trt_avail,
        )

    return GpuHardwareInfo(
        gpu_name="CPU (No CUDA GPU detected)",
        vram_total_mb=0,
        vram_free_mb=0,
        cuda_available=False,
        torch_available=torch_avail,
        aiortc_available=aiortc_avail,
        av_available=av_avail,
        diffusers_available=diffusers_avail,
        tensorrt_available=trt_avail,
        gpu_count=0,
    )


def _dir_has_any_pattern(directory: Path, patterns: tuple[str, ...]) -> bool:
    if not directory.is_dir():
        return False
    for pattern in patterns:
        if any(directory.glob(pattern)):
            return True
    return False


def inspect_model_weights(settings: VideoWorkerSettings) -> WeightInventory:
    """Inspect local model directory for StreamVTON TRT / CatVTON+TAESD, CatV2TON, and MagicTryOn checkpoints."""
    trt_dir_ready = _dir_has_any_pattern(
        settings.stream_vton_trt_dir,
        ("*.engine", "*.plan", "stream_vton_config.json"),
    )
    catvton_attn_ready = _dir_has_any_pattern(
        settings.catvton_dir,
        ("*.safetensors", "**/*.safetensors", "*.bin", "**/*.bin"),
    )
    taesd_ready = _dir_has_any_pattern(
        settings.taesd_dir,
        ("*.safetensors", "diffusion_pytorch_model.bin", "config.json"),
    )
    sd15_unet_ready = _dir_has_any_pattern(
        settings.sd15_inpaint_dir,
        ("model_index.json", "unet/config.json", "config.json"),
    )
    catvton_taesd_ok = bool(catvton_attn_ready and taesd_ready and sd15_unet_ready)
    stream_ready = bool(trt_dir_ready or catvton_taesd_ok)
    segformer_b2_ready = _dir_has_any_pattern(
        settings.segformer_b2_dir,
        ("*.safetensors", "**/*.safetensors", "*.bin", "**/*.bin", "config.json"),
    )
    lcm_lora_ready = _dir_has_any_pattern(
        settings.lcm_lora_dir,
        ("*.safetensors", "**/*.safetensors", "*.bin", "**/*.bin"),
    )
    catv2ton_ready = _dir_has_any_pattern(
        settings.catv2ton_dir,
        ("model_index.json", "*.safetensors", "**/*.safetensors"),
    )
    magic_ready = _dir_has_any_pattern(
        settings.magic_tryon_dir,
        ("model_index.json", "*.safetensors", "**/*.safetensors"),
    )

    missing: list[str] = []
    guides: dict[str, dict[str, Any]] = {}
    if not stream_ready:
        missing.append(f"stream_vton_trt ({settings.stream_vton_trt_dir})")
        guides["stream_vton_trt"] = WEIGHT_DOWNLOAD_GUIDES["stream_vton_trt"]
    if not catv2ton_ready:
        missing.append(f"catv2ton ({settings.catv2ton_dir})")
        guides["catv2ton"] = WEIGHT_DOWNLOAD_GUIDES["catv2ton"]
    if not magic_ready:
        missing.append(f"magic_tryon ({settings.magic_tryon_dir})")
        guides["magic_tryon"] = WEIGHT_DOWNLOAD_GUIDES["magic_tryon"]

    return WeightInventory(
        stream_vton_trt_ready=stream_ready,
        catv2ton_ready=catv2ton_ready,
        magic_tryon_ready=magic_ready,
        catvton_taesd_ready=catvton_taesd_ok,
        segformer_b2_ready=segformer_b2_ready,
        lcm_lora_ready=lcm_lora_ready,
        missing_weights=missing,
        download_guides=guides,
    )
