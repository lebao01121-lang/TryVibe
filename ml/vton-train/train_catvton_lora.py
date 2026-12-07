#!/usr/bin/env python3
"""
TryVibe Fashion Atelier — CatVTON Self-Attention LoRA Training Pipeline.

Architecture (Zero CLIP, Zero ReferenceNet — ultra-lightweight for 4 GB VRAM offline inference):
  - Backbone: Stable Diffusion 1.5 Inpainting (`booksforcharlie/stable-diffusion-inpainting`
    or `runwayml/stable-diffusion-inpainting`, 9-channel UNet input) + official CatVTON VAE
    (`stabilityai/sd-vae-ft-mse` with graceful fallback to base model VAE).
  - Spatial Person-Garment Concatenation along Height (`concat_dim = -2`, matching official
    `zhengchong/CatVTON` & `services/ai-tryon-worker/app/catvton_engine.py`, configurable via `--concat-dim`):
      * Target image:        concat([person, garment], dim=concat_dim)          -> [B, 3, 2H, W]
      * Agnostic condition:  concat([person_agnostic, garment], dim=concat_dim) -> [B, 3, 2H, W]
      * Inpainting mask:     concat([mask, zeros_like(mask)], dim=concat_dim)   -> [B, 1, 2H, W]
      * Cross-attention (`attn2`) bypassed with `SkipAttnProcessor` (zero CLIP encoder in VRAM!).
  - Trainable Parameters (PEFT LoRA):
      * ONLY UNet Self-Attention (`attn1`) layers: `attn1.to_q`, `attn1.to_k`, `attn1.to_v`, `attn1.to_out.0`
      * Presets:
          - `colab-t4` (Google Colab / Kaggle T4 16 GB, 0đ): r=16, lora_alpha=32, fp16, 8-bit AdamW
          - `rtx4090`  (RTX 4090 24 GB):                     r=32, lora_alpha=32, bf16, 8-bit AdamW
  - Anti-Ghosting Mask Augmentation:
      * Random morphological mask dilation (12–32 px)
      * 30% Bounding-Box mask dropout (erases tight old-garment contour memory!)
      * 10% Garment condition dropout (enables sharp CFG guidance during offline inference)
  - Validation Grid every 500 steps (`[Person | Garment | Mask | Generated]`).
  - Portable Output: Single `tryvibe_catvton_lora.safetensors` (~80–150 MB) drop-in ready for
    `D:\\github\\TryVibe\\.project-data\\ai-models\\tryvibe-vton-lora\\tryvibe_catvton_lora.safetensors`
    on the user's laptop RTX 3050 Ti 4 GB!

Supports `--dry-run` without requiring `torch`, `diffusers`, `peft`, or `bitsandbytes` installed.
"""

from __future__ import annotations

import argparse
import gc
import importlib.util
import json
import math
import os
import random
import sys
import time
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from zero_pii_guard import (  # noqa: E402
    DEFAULT_VTON_TRAIN_ROOT,
    REPO_ROOT,
    ZeroPIIViolationError,
    assert_path_zero_pii,
    ensure_d_drive_safe_output,
    run_self_test as run_zero_pii_self_test,
    scan_directory_zero_pii,
)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

DEFAULT_BASE_MODEL = "booksforcharlie/stable-diffusion-inpainting"
DEFAULT_VAE_MODEL = "stabilityai/sd-vae-ft-mse"
DEFAULT_CATVTON_ATTN_REPO = "zhengchong/CatVTON"
DEFAULT_CATVTON_ATTN_PATH = "mix-48k-1024/attention/model.safetensors"
DEFAULT_LOCAL_MODELS_DIR = REPO_ROOT / ".project-data" / "ai-models"
DEFAULT_LOCAL_SD15_DIR = DEFAULT_LOCAL_MODELS_DIR / "sd15-inpainting"
DEFAULT_LOCAL_VAE_DIR = DEFAULT_LOCAL_MODELS_DIR / "sd-vae-ft-mse"
DEFAULT_LOCAL_CATVTON_CKPT = DEFAULT_LOCAL_MODELS_DIR / "catvton-attn" / "model.safetensors"
DEFAULT_DATASET_DIR = DEFAULT_VTON_TRAIN_ROOT / "dataset"
DEFAULT_DRY_RUN_DATASET_DIR = DEFAULT_VTON_TRAIN_ROOT / "dry-run-dataset"
DEFAULT_OUTPUT_DIR = DEFAULT_VTON_TRAIN_ROOT / "catvton-lora-runs"
DEFAULT_EXPORT_LORA_PATH = (
    REPO_ROOT
    / ".project-data"
    / "ai-models"
    / "tryvibe-vton-lora"
    / "tryvibe_catvton_lora.safetensors"
)

# CatVTON trains ONLY UNet Self-Attention (`attn1`) layers — zero CLIP, zero ReferenceNet!
CATVTON_LORA_TARGET_MODULES: list[str] = [
    "attn1.to_q",
    "attn1.to_k",
    "attn1.to_v",
    "attn1.to_out.0",
]
# PEFT regex matching ONLY self-attention projections inside UNet transformer blocks
CATVTON_LORA_TARGET_REGEX = r".*\.attn1\.(to_q|to_k|to_v|to_out\.0)$"

# SD 1.5 UNet self-attention dimension summary (16 transformer blocks across down/mid/up)
SD15_ATTN1_PROJECTION_SHAPES: list[tuple[int, int]] = (
    [(320, 320)] * 4 * 5  # 5 blocks @ dim 320 (4 projections each)
    + [(640, 640)] * 4 * 5  # 5 blocks @ dim 640
    + [(1280, 1280)] * 4 * 6  # 6 blocks @ dim 1280 (incl. mid block)
)


@dataclass
class CatVTONLoRAConfig:
    preset: str = "colab-t4"
    base_model: str = DEFAULT_BASE_MODEL
    vae_model: str = DEFAULT_VAE_MODEL
    catvton_ckpt: str = ""
    catvton_attn_repo: str = DEFAULT_CATVTON_ATTN_REPO
    catvton_attn_path: str = DEFAULT_CATVTON_ATTN_PATH
    concat_dim: int = -2
    width: int = 768
    height: int = 1024
    lora_r: int = 16
    lora_alpha: int = 32
    lora_dropout: float = 0.05
    mixed_precision: str = "fp16"
    batch_size: int = 1
    grad_accum: int = 8
    max_train_steps: int = 4000
    learning_rate: float = 1e-4
    weight_decay: float = 1e-2
    warmup_steps: int = 200
    gradient_checkpointing: bool = True
    use_8bit_adam: bool = True
    preencode_latents: bool = False
    local_files_only: bool = False
    mask_dilation_min: int = 12
    mask_dilation_max: int = 32
    box_dropout_prob: float = 0.30
    cond_dropout_prob: float = 0.10
    use_mask_weighted_loss: bool = True
    mask_loss_weight: float = 1.0
    context_loss_weight: float = 0.15
    garment_loss_weight: float = 0.05
    snr_gamma: float = 5.0
    category_balance: bool = True
    val_every_steps: int = 500
    val_guidance_scale: float = 2.5
    val_num_steps: int = 25
    save_every_steps: int = 1000
    resume_from_checkpoint: str = ""
    export_val_predictions_dir: str = ""
    seed: int = 42


PRESETS: dict[str, dict[str, Any]] = {
    "local-4gb": {
        "gpu_name": "NVIDIA GeForce RTX 3050 Ti Laptop GPU (4 GB VRAM, 100% Offline)",
        "vram_total_gb": 4.0,
        "vram_ceiling_gb": 3.4,
        "lora_r": 4,
        "lora_alpha": 8,
        "lora_dropout": 0.05,
        "mixed_precision": "fp16",
        "width": 384,
        "height": 512,
        "batch_size": 1,
        "grad_accum": 4,
        "learning_rate": 3e-5,
        "max_train_steps": 160,
        "warmup_steps": 20,
        "val_every_steps": 0,
        "save_every_steps": 0,
        "gradient_checkpointing": True,
        "use_8bit_adam": False,
        "preencode_latents": True,
        "local_files_only": True,
    },
    "colab-t4": {
        "gpu_name": "Google Colab / Kaggle NVIDIA Tesla T4 (16 GB VRAM, 0đ)",
        "vram_total_gb": 16.0,
        "vram_ceiling_gb": 14.8,
        "lora_r": 16,
        "lora_alpha": 32,
        "lora_dropout": 0.05,
        "mixed_precision": "fp16",
        "width": 768,
        "height": 1024,
        "batch_size": 1,
        "grad_accum": 8,
        "learning_rate": 1e-4,
        "max_train_steps": 4000,
        "warmup_steps": 200,
        "val_every_steps": 500,
        "save_every_steps": 1000,
        "gradient_checkpointing": True,
        "use_8bit_adam": True,
        "preencode_latents": False,
        "local_files_only": False,
    },
    "colab-t4-512": {
        "gpu_name": "Google Colab / Kaggle NVIDIA Tesla T4 (16 GB VRAM, 4GB-worker aligned 512x680)",
        "vram_total_gb": 16.0,
        "vram_ceiling_gb": 14.8,
        "lora_r": 16,
        "lora_alpha": 32,
        "lora_dropout": 0.05,
        "mixed_precision": "fp16",
        "width": 512,
        "height": 680,
        "batch_size": 2,
        "grad_accum": 4,
        "learning_rate": 1e-4,
        "max_train_steps": 4000,
        "warmup_steps": 200,
        "val_every_steps": 500,
        "save_every_steps": 1000,
        "gradient_checkpointing": True,
        "use_8bit_adam": True,
        "preencode_latents": False,
        "local_files_only": False,
    },
    "colab-t4-576": {
        "gpu_name": "Google Colab / Kaggle NVIDIA Tesla T4 (16 GB VRAM, RTX 3050 Ti high-detail 576x768 parity)",
        "vram_total_gb": 16.0,
        "vram_ceiling_gb": 14.8,
        "lora_r": 16,
        "lora_alpha": 32,
        "lora_dropout": 0.05,
        "mixed_precision": "fp16",
        "width": 576,
        "height": 768,
        "batch_size": 2,
        "grad_accum": 2,
        "learning_rate": 1e-4,
        "max_train_steps": 700,
        "warmup_steps": 70,
        "val_every_steps": 350,
        "save_every_steps": 350,
        "gradient_checkpointing": True,
        "use_8bit_adam": True,
        "preencode_latents": False,
        "local_files_only": False,
    },
    "rtx4090": {
        "gpu_name": "NVIDIA GeForce RTX 4090 (24 GB VRAM)",
        "vram_total_gb": 24.0,
        "vram_ceiling_gb": 22.0,
        "lora_r": 32,
        "lora_alpha": 32,
        "lora_dropout": 0.05,
        "mixed_precision": "bf16",
        "width": 768,
        "height": 1024,
        "batch_size": 2,
        "grad_accum": 4,
        "learning_rate": 1e-4,
        "max_train_steps": 4000,
        "warmup_steps": 200,
        "val_every_steps": 500,
        "save_every_steps": 1000,
        "gradient_checkpointing": True,
        "use_8bit_adam": True,
        "preencode_latents": False,
        "local_files_only": False,
    },
}


KNOWN_VTON_CATEGORIES: tuple[str, ...] = ("UPPER", "LOWER", "OVERALL", "OUTERWEAR", "AO_DAI")


def compute_vton_weighted_diffusion_loss(
    model_pred: Any,
    noise: Any,
    mask_lat: Any,
    timesteps: Any,
    alphas_cumprod: Any,
    *,
    concat_dim: int = -2,
    mask_weight: float = 1.0,
    context_weight: float = 0.15,
    garment_weight: float = 0.05,
    snr_gamma: float = 5.0,
) -> Any:
    """
    Mask-Weighted + Min-SNR-gamma diffusion loss for CatVTON spatial person|garment concatenation:
      - Person half: `mask_weight` where `mask_lat >= 0.5` (synthesized garment region) and
        `context_weight` where `mask_lat < 0.5` (unmasked background/body context).
      - Garment half: `garment_weight` (discarded at inference, avoids wasting 50% of gradient).
      - Normalized spatially per sample by total pixel weight so loss scale stays comparable to
        standard unweighted MSE (zero LR recalibration surprise).
      - Optional Min-SNR-gamma weighting (`clamp(snr, max=snr_gamma) / snr`) for epsilon-prediction
        when `snr_gamma > 0`, stabilizing texture & lighting convergence across noise timesteps.

    Accepts either person-half `mask_lat` (`[B, 1, H, W]`) or already-concatenated `mask_latents`
    (`[B, 1, 2H, W]` for `concat_dim=-2`, or `[B, 1, H, 2W]` for `concat_dim=-1`).
    """
    import torch  # type: ignore[import-not-found]

    pred_f = model_pred.float()
    noise_f = noise.float()
    if pred_f.shape != noise_f.shape:
        raise ValueError(f"Shape mismatch: model_pred {tuple(pred_f.shape)} vs noise {tuple(noise_f.shape)}")
    if pred_f.ndim != 4:
        raise ValueError(f"Expected 4D latent tensors [B, C, H, W], got shape {tuple(pred_f.shape)}")

    dim = concat_dim if concat_dim >= 0 else pred_f.ndim + concat_dim
    if dim not in (2, 3):
        raise ValueError(f"concat_dim must refer to spatial H (-2/2) or W (-1/3), got {concat_dim}")
    if pred_f.shape[dim] % 2 != 0:
        raise ValueError(f"Spatial dimension {dim} ({pred_f.shape[dim]}) must be even for person|garment split.")
    half_len = pred_f.shape[dim] // 2

    mask_t = mask_lat.to(device=pred_f.device, dtype=torch.float32)
    if mask_t.ndim == 3:
        mask_t = mask_t.unsqueeze(1)
    if mask_t.ndim != 4:
        raise ValueError(f"Expected 3D or 4D mask_lat tensor, got shape {tuple(mask_t.shape)}")
    if mask_t.shape[1] > 1:
        mask_t = mask_t[:, :1]

    if mask_t.shape[dim] == pred_f.shape[dim]:
        person_mask = mask_t.narrow(dim, 0, half_len)
    elif mask_t.shape[dim] == half_len:
        person_mask = mask_t
    else:
        raise ValueError(
            f"mask_lat size along dim {dim} ({mask_t.shape[dim]}) must match either "
            f"person half ({half_len}) or full concat ({pred_f.shape[dim]})."
        )

    other_spatial_dim = 3 if dim == 2 else 2
    if person_mask.shape[other_spatial_dim] != pred_f.shape[other_spatial_dim]:
        raise ValueError(
            f"mask_lat spatial size along dim {other_spatial_dim} ({person_mask.shape[other_spatial_dim]}) "
            f"does not match model_pred ({pred_f.shape[other_spatial_dim]})."
        )

    mask_bin = (person_mask >= 0.5).to(dtype=torch.float32)
    person_weights = mask_bin * float(mask_weight) + (1.0 - mask_bin) * float(context_weight)
    garment_weights = torch.full_like(person_weights, float(garment_weight))
    spatial_weights = torch.cat([person_weights, garment_weights], dim=dim)  # [B, 1, H_tot, W_tot]

    sq_err = (pred_f - noise_f).pow(2)
    weighted_se = (sq_err * spatial_weights).sum(dim=(1, 2, 3))
    weight_denom = (spatial_weights.sum(dim=(1, 2, 3)) * float(pred_f.shape[1])).clamp(min=1e-6)
    per_sample_loss = weighted_se / weight_denom

    if float(snr_gamma) > 0.0:
        t_idx = timesteps.to(device=pred_f.device, dtype=torch.long)
        alphas_t = alphas_cumprod.to(device=pred_f.device, dtype=torch.float32)[t_idx]
        alphas_t = alphas_t.clamp(min=1e-6, max=1.0 - 1e-6)
        snr = alphas_t / (1.0 - alphas_t)
        snr_weight = torch.clamp(snr, max=float(snr_gamma)) / snr.clamp(min=1e-6)
        per_sample_loss = per_sample_loss * snr_weight

    return per_sample_loss.mean()


def compute_category_balanced_sample_weights(
    records: list[dict[str, Any]],
    *,
    enable_category_balance: bool = True,
    min_category_scale: float = 0.5,
    max_category_boost: float = 4.0,
) -> tuple[list[float], dict[str, Any]]:
    """
    Combine per-record domain/sample weight (`sampling_weight` or `sample_weight`) with
    clamped inverse-sqrt category frequency balancing across `UPPER/LOWER/OVERALL/OUTERWEAR/AO_DAI`
    so rare TryVibe categories (such as `AO_DAI`, `OUTERWEAR`, `LOWER`) get healthy training
    exposure without extreme memorization.
    """
    if not records:
        return [], {
            "category_balance_active": False,
            "category_counts": {},
            "category_multipliers": {},
            "effective_category_shares": {},
            "effective_domain_shares": {},
        }

    base_weights: list[float] = []
    categories: list[str] = []
    for rec in records:
        raw_w = rec.get("sampling_weight", rec.get("sample_weight", 1.0))
        base_weights.append(max(1e-4, float(raw_w if raw_w is not None else 1.0)))
        cat = str(rec.get("category") or "UPPER").upper().strip() or "UPPER"
        categories.append(cat)

    cat_counts = Counter(categories)
    if enable_category_balance and len(cat_counts) > 1:
        raw_inv_sqrt = {cat: 1.0 / math.sqrt(float(cnt)) for cat, cnt in cat_counts.items()}
        mean_raw = sum(raw_inv_sqrt[cat] * cnt for cat, cnt in cat_counts.items()) / float(len(records))
        cat_multipliers = {
            cat: round(
                min(max_category_boost, max(min_category_scale, raw_inv_sqrt[cat] / max(mean_raw, 1e-9))),
                6,
            )
            for cat in sorted(cat_counts.keys())
        }
        balance_active = True
    else:
        cat_multipliers = {cat: 1.0 for cat in sorted(cat_counts.keys())}
        balance_active = False

    combined_weights = [
        max(1e-4, bw * cat_multipliers[cat]) for bw, cat in zip(base_weights, categories)
    ]

    total_mass = max(sum(combined_weights), 1e-9)
    cat_mass: dict[str, float] = {}
    domain_mass: dict[str, float] = {}
    for rec, cat, w in zip(records, categories, combined_weights):
        cat_mass[cat] = cat_mass.get(cat, 0.0) + w
        dom = "public_benchmark" if rec.get("domain") == "public_benchmark" else "tryvibe"
        domain_mass[dom] = domain_mass.get(dom, 0.0) + w

    summary = {
        "category_balance_active": balance_active,
        "category_counts": {k: int(cat_counts[k]) for k in sorted(cat_counts.keys())},
        "category_multipliers": cat_multipliers,
        "effective_category_shares": {
            k: round(cat_mass[k] / total_mass, 4) for k in sorted(cat_mass.keys())
        },
        "effective_domain_shares": {
            k: round(domain_mass[k] / total_mass, 4) for k in sorted(domain_mass.keys())
        },
    }
    return combined_weights, summary


def apply_anti_ghosting_mask_augmentation(
    mask_u8: np.ndarray,
    dilation_min: int = 12,
    dilation_max: int = 32,
    box_dropout_prob: float = 0.30,
    rng: random.Random | None = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """
    CatVTON anti-ghosting mask augmentation:
      1. Random morphological dilation (12–32 px) so boundary pixels around old sleeves/collars
         are cleanly repainted instead of clinging to old silhouettes.
      2. 30% Bounding-Box mask dropout: replaces tight garment silhouette with its expanded
         axis-aligned bounding box so the diffusion model never memorizes old garment edges!
    """
    r = rng or random.Random()
    binary = (mask_u8 >= 127).astype(np.uint8) * 255
    aug_mode = "dilated_silhouette"

    # Random dilation radius in [dilation_min, dilation_max]
    dil_px = r.randint(max(1, dilation_min), max(dilation_min, dilation_max))
    k_size = dil_px if dil_px % 2 == 1 else dil_px + 1
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
    dilated = cv2.dilate(binary, kernel, iterations=1)

    if r.random() < box_dropout_prob:
        ys, xs = np.where(dilated >= 127)
        if len(xs) > 0 and len(ys) > 0:
            h, w = dilated.shape[:2]
            pad_x = r.randint(4, 16)
            pad_y = r.randint(4, 16)
            x1 = max(0, int(xs.min()) - pad_x)
            y1 = max(0, int(ys.min()) - pad_y)
            x2 = min(w - 1, int(xs.max()) + pad_x)
            y2 = min(h - 1, int(ys.max()) + pad_y)
            box_mask = np.zeros_like(dilated)
            cv2.rectangle(box_mask, (x1, y1), (x2, y2), 255, thickness=-1)
            dilated = box_mask
            aug_mode = "box_dropout"

    return dilated, {"mode": aug_mode, "dilation_px": dil_px}


def estimate_catvton_lora_vram_and_size(cfg: CatVTONLoRAConfig) -> dict[str, Any]:
    """
    Compute analytical LoRA parameter count, portable `.safetensors` file size,
    and GPU VRAM budget for CatVTON SD1.5 Inpainting (Zero CLIP, Zero ReferenceNet).
    """
    preset_meta = PRESETS.get(cfg.preset, PRESETS["colab-t4"])
    # Exact parameter count for UNet attn1 LoRA projections (A: in_dim x r, B: r x out_dim)
    attn1_lora_params = sum((in_d * cfg.lora_r) + (cfg.lora_r * out_d) for in_d, out_d in SD15_ATTN1_PROJECTION_SHAPES)
    fp16_safetensors_mb = round((attn1_lora_params * 2.0) / (1024 ** 2), 2)
    fp32_safetensors_mb = round((attn1_lora_params * 4.0) / (1024 ** 2), 2)

    # VRAM breakdown (GB):
    # - SD1.5 Inpainting UNet frozen weights in fp16/bf16 (~860M params * 2B = 1.66 GB)
    # - Frozen VAE encoder in fp16 (~83M params * 2B = 0.17 GB; 0.0 GB when preencode_latents=True!)
    # - ZERO CLIP Text Encoder (saves ~0.48 GB!)
    # - ZERO ReferenceNet (saves ~1.72 GB!)
    unet_frozen_gb = 1.66 if cfg.preencode_latents else 1.62
    vae_frozen_gb = 0.0 if cfg.preencode_latents else 0.17
    lora_weights_and_grads_gb = (attn1_lora_params * 8.0) / float(1024 ** 3)
    optimizer_bytes_per_param = 2.5 if cfg.use_8bit_adam else 8.0
    optimizer_gb = (attn1_lora_params * optimizer_bytes_per_param) / float(1024 ** 3)

    # Spatial concat latent shape: [B, 4, 2*H/8, W/8] for concat_dim=-2 (or [B, 4, H/8, 2*W/8] for -1)
    latent_h = (cfg.height * 2) // 8 if cfg.concat_dim == -2 else cfg.height // 8
    latent_w = cfg.width // 8 if cfg.concat_dim == -2 else (cfg.width * 2) // 8
    latent_scale = (latent_h * latent_w) / float(((1024 * 2) // 8) * (768 // 8))

    # Empirical UNet activation footprint with spatial 2x self-attention at B=1, 768x1024 fp16
    act_per_sample_gb = 6.4 * latent_scale
    if cfg.gradient_checkpointing:
        act_per_sample_gb *= 0.48
    if cfg.preencode_latents:
        # set_attention_slice("max") trims self-attention peak workspace cleanly on 4 GB GPUs
        act_per_sample_gb *= 0.72
    if cfg.mixed_precision == "no":
        act_per_sample_gb *= 1.85
    activations_gb = act_per_sample_gb * cfg.batch_size

    # VAE encoding spike is 0 during UNet stage when latents are pre-encoded & VAE unloaded
    vae_act_gb = 0.0 if cfg.preencode_latents else (1.25 * latent_scale * cfg.batch_size)
    cuda_overhead_gb = 0.65 if cfg.preencode_latents else 1.15

    estimated_peak_gb = (
        unet_frozen_gb
        + vae_frozen_gb
        + lora_weights_and_grads_gb
        + optimizer_gb
        + activations_gb
        + vae_act_gb
        + cuda_overhead_gb
    )

    ceiling = float(preset_meta["vram_ceiling_gb"])
    _, catvton_attn_source = _resolve_catvton_attn_checkpoint(cfg, allow_download=False)
    spatial_res_label = (
        f"{cfg.width}x{cfg.height * 2} (vertical concat_dim=-2: person {cfg.width}x{cfg.height} / garment {cfg.width}x{cfg.height})"
        if cfg.concat_dim == -2
        else f"{cfg.width * 2}x{cfg.height} (horizontal concat_dim=-1: person {cfg.width}x{cfg.height} | garment {cfg.width}x{cfg.height})"
    )
    return {
        "preset": cfg.preset,
        "target_gpu": preset_meta["gpu_name"],
        "vae_model": cfg.vae_model or f"{cfg.base_model}/vae",
        "catvton_attn_base": catvton_attn_source,
        "concat_dim": cfg.concat_dim,
        "spatial_concat_resolution": spatial_res_label,
        "latent_concat_shape": [cfg.batch_size, 9, latent_h, latent_w],
        "architecture_flags": {
            "clip_text_encoder_loaded": False,
            "referencenet_loaded": False,
            "catvton_pretrained_attn_loaded": catvton_attn_source != "disabled",
            "vae_preencoded_and_unloaded": cfg.preencode_latents,
            "attention_slicing_max": cfg.preencode_latents,
            "local_files_only": cfg.local_files_only,
            "trainable_scope": "unet_attn1_self_attention_lora_only",
        },
        "lora_params": {
            "rank": cfg.lora_r,
            "alpha": cfg.lora_alpha,
            "effective_scaling": round(float(cfg.lora_alpha) / float(max(1, cfg.lora_r)), 4),
            "dropout": cfg.lora_dropout,
            "trainable_param_count": attn1_lora_params,
            "lora_safetensors_fp16_mb": fp16_safetensors_mb,
            "lora_safetensors_fp32_mb": fp32_safetensors_mb,
            "portable_bundle_target_range_mb": f"ultra-compact pure attn1-LoRA fp16 (~{fp16_safetensors_mb:.2f} MB)",
            "estimated_export_mb": fp16_safetensors_mb,
        },
        "vram_breakdown_gb": {
            "unet_frozen": round(unet_frozen_gb, 3),
            "vae_frozen": round(vae_frozen_gb, 3),
            "lora_weights_grads": round(lora_weights_and_grads_gb, 4),
            "optimizer": round(optimizer_gb, 4),
            "unet_activations": round(activations_gb, 3),
            "vae_encoding_buffer": round(vae_act_gb, 3),
            "cuda_overhead": round(cuda_overhead_gb, 3),
        },
        "estimated_peak_vram_gb": round(estimated_peak_gb, 2),
        "vram_ceiling_gb": ceiling,
        "fits_target_gpu": estimated_peak_gb < ceiling,
    }


def inspect_zero_pii_manifest(dataset_dir: Path) -> dict[str, Any]:
    """Validate dataset directory and manifest against Zero-PII rules."""
    assert_path_zero_pii(dataset_dir, context="catvton_dataset_dir")
    if not dataset_dir.exists():
        return {
            "exists": False,
            "dataset_dir": str(dataset_dir),
            "zero_pii_verified": True,
            "note": "Dataset not materialized yet; run prepare_tryvibe_vton_dataset.py before GPU training.",
        }

    scan = scan_directory_zero_pii(dataset_dir)
    manifest_path = dataset_dir / "dataset-manifest.json"
    metadata_path = dataset_dir / "metadata.jsonl"
    manifest_data: dict[str, Any] = {}
    if manifest_path.exists():
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not manifest_data.get("zero_pii_verified", False):
            raise ZeroPIIViolationError(
                f"Manifest {manifest_path} is missing `zero_pii_verified: true`. Re-build via prepare_tryvibe_vton_dataset.py!"
            )

    record_count = 0
    if metadata_path.exists():
        record_count = sum(1 for line in metadata_path.read_text(encoding="utf-8").splitlines() if line.strip())

    return {
        "exists": True,
        "dataset_dir": str(dataset_dir),
        "manifest_found": manifest_path.exists(),
        "metadata_records": record_count,
        "zero_pii_verified": True,
        "zero_pii_scan": scan,
    }


class _CatVtonSkipAttnProcessor:
    """Official CatVTON attn2 bypass processor: eliminates cross-attention & CLIP dependency."""

    def __call__(
        self,
        attn: Any,
        hidden_states: Any,
        encoder_hidden_states: Any = None,
        attention_mask: Any = None,
        temb: Any = None,
        *args: Any,
        **kwargs: Any,
    ) -> Any:
        return hidden_states


def _load_rgb_array(path: Path, width: int, height: int) -> np.ndarray:
    from PIL import Image

    with Image.open(path) as im:
        arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
    if arr.shape[1] != width or arr.shape[0] != height:
        arr = cv2.resize(arr, (width, height), interpolation=cv2.INTER_AREA)
    return arr


def _load_mask_array(path: Path, width: int, height: int) -> np.ndarray:
    from PIL import Image

    with Image.open(path) as im:
        arr = np.asarray(im.convert("L"), dtype=np.uint8)
    if arr.shape[1] != width or arr.shape[0] != height:
        arr = cv2.resize(arr, (width, height), interpolation=cv2.INTER_NEAREST)
    return (arr >= 127).astype(np.uint8) * 255


def _find_checkpoint_file_in_dir(target: Path) -> Path | None:
    if target.is_file() and target.suffix.lower() in (".safetensors", ".bin", ".pt"):
        return target
    if not target.is_dir():
        return None
    for pattern in ("model.safetensors", "*.safetensors", "*attention*.bin", "*.bin", "*.pt"):
        matches = sorted(target.rglob(pattern))
        if matches:
            return matches[0]
    return None


def _resolve_catvton_attn_checkpoint(
    cfg: CatVTONLoRAConfig,
    *,
    allow_download: bool,
) -> tuple[Path | None, str]:
    """
    Resolve official `zhengchong/CatVTON` pretrained self-attention weights (`model.safetensors`)
    for BOTH local laptop and cloud Kaggle/Colab training so LoRA always trains directly on top
    of the EXACT same CatVTON base weights loaded by `services/ai-tryon-worker/app/catvton_engine.py`:
      1. Explicit `--catvton-ckpt <file-or-dir>`
      2. Local `.project-data/ai-models/catvton-attn/model.safetensors` if present
      3. HuggingFace Hub `hf_hub_download(cfg.catvton_attn_repo, cfg.catvton_attn_path)`
         (default `zhengchong/CatVTON` -> `mix-48k-1024/attention/model.safetensors`)
    """
    if cfg.catvton_ckpt:
        ckpt_p = Path(cfg.catvton_ckpt)
        assert_path_zero_pii(ckpt_p, context="catvton_ckpt")
        resolved = _find_checkpoint_file_in_dir(ckpt_p)
        if resolved is not None:
            return resolved, f"local:{resolved}"
        if allow_download:
            raise FileNotFoundError(
                f"--catvton-ckpt not found or contains no .safetensors/.bin checkpoint: {ckpt_p}"
            )
        return None, f"local_missing:{ckpt_p}"

    if cfg.catvton_attn_repo and cfg.catvton_attn_path:
        if (
            cfg.catvton_attn_repo == DEFAULT_CATVTON_ATTN_REPO
            and cfg.catvton_attn_path == DEFAULT_CATVTON_ATTN_PATH
            and DEFAULT_LOCAL_CATVTON_CKPT.is_file()
        ):
            assert_path_zero_pii(DEFAULT_LOCAL_CATVTON_CKPT, context="local_catvton_ckpt")
            return DEFAULT_LOCAL_CATVTON_CKPT, f"local:{DEFAULT_LOCAL_CATVTON_CKPT}"

        hub_label = f"hf://{cfg.catvton_attn_repo}/{cfg.catvton_attn_path}"
        if not allow_download:
            return None, hub_label
        if importlib.util.find_spec("huggingface_hub") is None:
            raise RuntimeError(
                f"Cannot download official CatVTON base weights ({hub_label}): `huggingface_hub` is not installed. "
                "Install `huggingface_hub>=0.25.0` or pass a local `--catvton-ckpt`."
            )
        from huggingface_hub import hf_hub_download  # type: ignore[import-not-found]

        downloaded = hf_hub_download(
            repo_id=cfg.catvton_attn_repo,
            filename=cfg.catvton_attn_path,
            local_files_only=cfg.local_files_only,
        )
        ckpt_path = Path(downloaded)
        assert_path_zero_pii(ckpt_path, context="hf_catvton_attn_ckpt")
        return ckpt_path, hub_label

    return None, "disabled"


def _inject_official_catvton_ckpt(unet: Any, ckpt_path: Path) -> tuple[int, int]:
    """
    Load pretrained `zhengchong/CatVTON` self-attention weights into UNet `attn1` blocks
    BEFORE attaching TryVibe LoRA (matches `services/ai-tryon-worker/app/catvton_engine.py` 1:1).
    Returns `(loaded_tensor_count, attn1_block_count)`.
    """
    import torch  # type: ignore[import-not-found]

    assert_path_zero_pii(ckpt_path, context="inject_catvton_ckpt")
    if ckpt_path.suffix.lower() == ".safetensors":
        from safetensors.torch import load_file as load_safetensors  # type: ignore[import-not-found]

        attn_state = load_safetensors(str(ckpt_path), device="cpu")
    else:
        attn_state = torch.load(str(ckpt_path), map_location="cpu", weights_only=True)

    state_dict = attn_state.get("state_dict", attn_state) if isinstance(attn_state, dict) else {}
    if not state_dict:
        raise RuntimeError(f"Empty or unreadable CatVTON attention checkpoint: {ckpt_path}")

    first_key = next(iter(state_dict.keys()), "")
    if first_key and first_key.split(".", 1)[0].isdigit():
        prefixes = sorted({int(k.split(".", 1)[0]) for k in state_dict.keys()})
        attn1_modules = [
            (name, mod)
            for name, mod in unet.named_modules()
            if name.endswith(".attn1") and hasattr(mod, "to_q")
        ]
        if len(prefixes) == len(attn1_modules):
            loaded = 0
            for prefix, (mod_name, mod) in zip(prefixes, attn1_modules):
                sub_sd = {
                    k.split(".", 1)[1]: v
                    for k, v in state_dict.items()
                    if k.startswith(f"{prefix}.")
                }
                if (
                    "to_q.weight" in sub_sd
                    and tuple(sub_sd["to_q.weight"].shape) != tuple(mod.to_q.weight.shape)
                ):
                    raise RuntimeError(
                        f"CatVTON attention shape mismatch at {mod_name}: "
                        f"{tuple(sub_sd['to_q.weight'].shape)} vs {tuple(mod.to_q.weight.shape)}"
                    )
                mod.load_state_dict(sub_sd, strict=True)
                loaded += len(sub_sd)
            if loaded == 0:
                raise RuntimeError(f"Failed to load any tensors from CatVTON checkpoint: {ckpt_path}")
            return loaded, len(attn1_modules)

    unet.load_state_dict(state_dict, strict=False)
    return len(state_dict), 0


def _export_unet_lora_safetensors(
    unet: Any,
    dest: Path,
    cfg: CatVTONLoRAConfig,
    *,
    vae_loaded_from: str,
    catvton_attn_source: str,
    step_num: int,
    warm_started_from: str = "",
) -> float:
    """
    Atomically export single diffusers-compatible `tryvibe_catvton_lora.safetensors`
    (`unet.*.attn1.{to_q,to_k,to_v,to_out.0}.lora.{down,up}.weight`) with embedded universal PEFT
    `lora_adapter_metadata` so `StableDiffusionInpaintPipeline.load_lora_weights()` + `fuse_lora()`
    on the laptop RTX 3050 Ti restores the EXACT trained `r` & `lora_alpha` scaling (`alpha / r`)!
    """
    import torch  # type: ignore[import-not-found]
    from diffusers.utils import convert_state_dict_to_diffusers  # type: ignore[import-not-found]
    from peft.utils import get_peft_model_state_dict  # type: ignore[import-not-found]
    from safetensors.torch import save_file  # type: ignore[import-not-found]

    dest.parent.mkdir(parents=True, exist_ok=True)
    diffusers_lora = convert_state_dict_to_diffusers(get_peft_model_state_dict(unet))
    lora_state = {
        (k if k.startswith("unet.") else f"unet.{k}"): v.detach().cpu().to(torch.float16).contiguous()
        for k, v in diffusers_lora.items()
    }
    if not lora_state:
        raise RuntimeError("No PEFT LoRA tensors found on UNet when exporting safetensors!")

    # Universal PEFT LoraConfig subset compatible across peft 0.12 -> 0.22+ and diffusers >= 0.30
    adapter_metadata = {
        "unet.bias": "none",
        "unet.fan_in_fan_out": False,
        "unet.lora_alpha": int(cfg.lora_alpha),
        "unet.lora_dropout": float(cfg.lora_dropout),
        "unet.peft_type": "LORA",
        "unet.r": int(cfg.lora_r),
        "unet.target_modules": CATVTON_LORA_TARGET_REGEX,
    }
    metadata = {
        "format": "pt",
        "lora_adapter_metadata": json.dumps(adapter_metadata, indent=2, sort_keys=True),
        "tryvibe_vton_arch": "catvton_sd15_inpaint_self_attn_lora",
        "tryvibe_format": "diffusers_unet_lora_v1",
        "preset": cfg.preset,
        "base_model": cfg.base_model,
        "vae_model": vae_loaded_from,
        "catvton_attn_base": catvton_attn_source,
        "concat_dim": str(int(cfg.concat_dim)),
        "lora_rank": str(cfg.lora_r),
        "lora_alpha": str(cfg.lora_alpha),
        "lora_dropout": str(cfg.lora_dropout),
        "target_modules": ",".join(CATVTON_LORA_TARGET_MODULES),
        "resolution": f"{cfg.width}x{cfg.height}",
        "step": str(step_num),
        "warm_started_from": str(warm_started_from or ""),
        "mask_weighted_loss": "true" if cfg.use_mask_weighted_loss else "false",
        "mask_loss_weight": str(float(cfg.mask_loss_weight)),
        "context_loss_weight": str(float(cfg.context_loss_weight)),
        "garment_loss_weight": str(float(cfg.garment_loss_weight)),
        "snr_gamma": str(float(cfg.snr_gamma)),
        "zero_clip": "true",
        "zero_referencenet": "true",
        "zero_pii_verified": "true",
    }
    tmp_dest = dest.with_suffix(dest.suffix + ".tmp")
    save_file(lora_state, str(tmp_dest), metadata=metadata)
    os.replace(tmp_dest, dest)
    return round(dest.stat().st_size / (1024 ** 2), 2)


def _load_lora_safetensors_into_peft_unet(unet: Any, lora_path: Path) -> int:
    """
    Restore exported diffusers `unet.*.lora.{down,up}.weight` (or raw PEFT `lora_A/lora_B`)
    tensors directly into an UNet that already has PEFT LoRA adapter `'default'` attached.
    """
    from safetensors.torch import load_file as load_safetensors  # type: ignore[import-not-found]

    assert_path_zero_pii(lora_path, context="resume_lora_safetensors")
    raw_sd = load_safetensors(str(lora_path), device="cpu")
    unet_params = dict(unet.named_parameters())

    loaded = 0
    for raw_key, tensor in raw_sd.items():
        k = raw_key
        for prefix in ("unet.", "base_model.model."):
            if k.startswith(prefix):
                k = k[len(prefix) :]
        candidates = [
            k,
            k.replace(".lora.down.weight", ".lora_A.default.weight").replace(".lora.up.weight", ".lora_B.default.weight"),
            k.replace(".lora_A.weight", ".lora_A.default.weight").replace(".lora_B.weight", ".lora_B.default.weight"),
        ]
        matched_name = next((c for c in candidates if c in unet_params), None)
        if matched_name is None:
            continue
        target_param = unet_params[matched_name]
        if tuple(target_param.shape) != tuple(tensor.shape):
            raise RuntimeError(
                f"Resume LoRA shape mismatch at {matched_name}: checkpoint has {tuple(tensor.shape)} "
                f"but current UNet expects {tuple(target_param.shape)} (check --lora-r matches checkpoint!)."
            )
        target_param.data.copy_(tensor.to(device=target_param.device, dtype=target_param.dtype))
        loaded += 1

    if loaded == 0:
        raise RuntimeError(f"Loaded 0 matching LoRA tensors from {lora_path} into UNet!")
    return loaded


def _find_latest_checkpoint(output_dir: Path) -> Path | None:
    """Find highest-step `checkpoint-XXXXXX` directory inside `output_dir`."""
    if not output_dir.is_dir():
        return None
    best_step = -1
    best_dir: Path | None = None
    for entry in output_dir.iterdir():
        if not entry.is_dir() or not entry.name.startswith("checkpoint-"):
            continue
        suffix = entry.name[len("checkpoint-") :]
        if not suffix.isdigit():
            continue
        if not (entry / "lora_weights.safetensors").is_file():
            continue
        step_val = int(suffix)
        if step_val > best_step:
            best_step = step_val
            best_dir = entry
    return best_dir


def _save_training_checkpoint(
    unet: Any,
    optimizer: Any,
    lr_scheduler: Any,
    output_dir: Path,
    cfg: CatVTONLoRAConfig,
    *,
    global_step: int,
    last_loss: float,
    ema_loss: float | None,
    vae_loaded_from: str,
    catvton_attn_source: str,
    scaler: Any = None,
    warm_started_from: str = "",
) -> tuple[Path, Path]:
    """
    Save compact, crash-safe resumable checkpoint (`checkpoint-XXXXXX/` ~15 MB: LoRA weights +
    optimizer/scheduler/RNG state — never duplicates the 3.4 GB frozen UNet!) PLUS standalone
    portable `.safetensors` files (`tryvibe_catvton_lora_step_XXXXXX.safetensors` & `latest`).
    """
    import torch  # type: ignore[import-not-found]

    ckpt_dir = output_dir / f"checkpoint-{global_step:06d}"
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    lora_ckpt = ckpt_dir / "lora_weights.safetensors"
    _export_unet_lora_safetensors(
        unet,
        lora_ckpt,
        cfg,
        vae_loaded_from=vae_loaded_from,
        catvton_attn_source=catvton_attn_source,
        step_num=global_step,
        warm_started_from=warm_started_from,
    )

    step_export = output_dir / f"tryvibe_catvton_lora_step_{global_step:06d}.safetensors"
    latest_export = output_dir / "tryvibe_catvton_lora_latest.safetensors"
    _export_unet_lora_safetensors(
        unet,
        step_export,
        cfg,
        vae_loaded_from=vae_loaded_from,
        catvton_attn_source=catvton_attn_source,
        step_num=global_step,
        warm_started_from=warm_started_from,
    )
    _export_unet_lora_safetensors(
        unet,
        latest_export,
        cfg,
        vae_loaded_from=vae_loaded_from,
        catvton_attn_source=catvton_attn_source,
        step_num=global_step,
        warm_started_from=warm_started_from,
    )

    trainer_state: dict[str, Any] = {
        "global_step": int(global_step),
        "last_loss": float(last_loss),
        "ema_loss": float(ema_loss) if ema_loss is not None else None,
        "warm_started_from": str(warm_started_from or ""),
        "optimizer_state_dict": optimizer.state_dict(),
        "lr_scheduler_state_dict": lr_scheduler.state_dict(),
        "rng_python": random.getstate(),
        "rng_numpy": np.random.get_state(),
        "rng_torch": torch.get_rng_state(),
    }
    if scaler is not None:
        trainer_state["scaler_state_dict"] = scaler.state_dict()
    tmp_state = ckpt_dir / "trainer_state.pt.tmp"
    torch.save(trainer_state, str(tmp_state))
    os.replace(tmp_state, ckpt_dir / "trainer_state.pt")

    meta = {
        "global_step": int(global_step),
        "last_loss": round(float(last_loss), 6),
        "ema_loss": round(float(ema_loss), 6) if ema_loss is not None else None,
        "preset": cfg.preset,
        "lora_r": cfg.lora_r,
        "lora_alpha": cfg.lora_alpha,
        "resolution": f"{cfg.width}x{cfg.height}",
        "catvton_attn_base": catvton_attn_source,
        "warm_started_from": str(warm_started_from or ""),
        "mask_weighted_loss": bool(cfg.use_mask_weighted_loss),
        "snr_gamma": float(cfg.snr_gamma),
        "saved_at": datetime.now(timezone.utc).isoformat(),
    }
    (ckpt_dir / "checkpoint_meta.json").write_text(
        json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return ckpt_dir, step_export


def _maybe_resume_from_checkpoint(
    resume_spec: str,
    output_dir: Path,
    unet: Any,
    optimizer: Any,
    lr_scheduler: Any,
    *,
    scaler: Any = None,
) -> tuple[int, float, float | None, str | None]:
    """
    Resume training cleanly from:
      - `"latest"` (auto-detects highest `checkpoint-*` inside `output_dir`; starts at step 0 if none exists)
      - A `checkpoint-XXXXXX` directory (restores LoRA weights + optimizer + lr_scheduler + step + RNG)
      - A `.safetensors` LoRA file (warm-starts LoRA weights into UNet at step 0)
    Returns `(global_step, last_loss, ema_loss, resumed_source_label)`.
    """
    if not resume_spec or not resume_spec.strip():
        return 0, 0.0, None, None

    import torch  # type: ignore[import-not-found]

    spec = resume_spec.strip()
    if spec.lower() == "latest":
        ckpt_dir = _find_latest_checkpoint(output_dir)
        if ckpt_dir is None:
            print(
                f"[resume] --resume-from-checkpoint=latest requested, no checkpoint-* found in {output_dir}; starting at step 0.",
                file=sys.stderr,
                flush=True,
            )
            return 0, 0.0, None, None
        target = ckpt_dir
    else:
        target = Path(spec)
        assert_path_zero_pii(target, context="resume_from_checkpoint")
        if not target.exists():
            raise FileNotFoundError(f"--resume-from-checkpoint target does not exist: {target}")

    if target.is_file() and target.suffix.lower() == ".safetensors":
        from safetensors import safe_open  # type: ignore[import-not-found]

        source_meta: dict[str, str] = {}
        try:
            with safe_open(str(target), framework="pt", device="cpu") as sf:
                source_meta = dict(sf.metadata() or {})
        except Exception:
            source_meta = {}

        n_loaded = _load_lora_safetensors_into_peft_unet(unet, target)
        # Guarantee optimizer state starts cleanly at step 0 on warm-start
        inner_opt = getattr(optimizer, "optimizer", optimizer)
        if hasattr(inner_opt, "state") and isinstance(inner_opt.state, dict):
            inner_opt.state.clear()
        elif hasattr(optimizer, "state") and isinstance(optimizer.state, dict):
            optimizer.state.clear()

        source_step = source_meta.get("step", "unknown")
        source_preset = source_meta.get("preset", "unknown")
        source_res = source_meta.get("resolution", "unknown")
        active_lr = (
            float(inner_opt.param_groups[0]["lr"])
            if getattr(inner_opt, "param_groups", None)
            else 0.0
        )
        print(
            f"[warm-start] Warm-started {n_loaded} LoRA tensors from {target} "
            f"(source_step={source_step}, source_preset={source_preset}, source_resolution={source_res}, "
            f"lr={active_lr:.2e}; optimizer cleanly reset at global_step=0).",
            file=sys.stderr,
            flush=True,
        )
        return 0, 0.0, None, f"warm_start:{target}"

    lora_file = target / "lora_weights.safetensors"
    if not lora_file.is_file():
        raise FileNotFoundError(f"Checkpoint directory {target} is missing lora_weights.safetensors.")

    n_loaded = _load_lora_safetensors_into_peft_unet(unet, lora_file)
    global_step = 0
    last_loss = 0.0
    ema_loss: float | None = None

    state_file = target / "trainer_state.pt"
    if state_file.is_file():
        state = torch.load(str(state_file), map_location="cpu", weights_only=False)
        global_step = int(state.get("global_step", 0))
        last_loss = float(state.get("last_loss", 0.0))
        ema_loss = float(state["ema_loss"]) if state.get("ema_loss") is not None else None
        if "optimizer_state_dict" in state:
            try:
                optimizer.load_state_dict(state["optimizer_state_dict"])
            except Exception as opt_exc:
                print(
                    f"[resume][WARN] Could not restore optimizer state ({opt_exc}); continuing with restored LoRA weights at step {global_step}.",
                    file=sys.stderr,
                    flush=True,
                )
        if "lr_scheduler_state_dict" in state:
            try:
                lr_scheduler.load_state_dict(state["lr_scheduler_state_dict"])
            except Exception as sched_exc:
                print(
                    f"[resume][WARN] Could not restore lr_scheduler state ({sched_exc}); advancing scheduler to step {global_step}.",
                    file=sys.stderr,
                    flush=True,
                )
        if scaler is not None and "scaler_state_dict" in state:
            try:
                scaler.load_state_dict(state["scaler_state_dict"])
            except Exception:
                pass
        if "rng_python" in state:
            try:
                random.setstate(state["rng_python"])
            except Exception:
                pass
        if "rng_numpy" in state:
            try:
                np.random.set_state(state["rng_numpy"])
            except Exception:
                pass
        if "rng_torch" in state:
            try:
                torch.set_rng_state(state["rng_torch"])
            except Exception:
                pass

    print(
        f"[resume] Resumed {n_loaded} LoRA tensors + trainer state from {target} at global_step={global_step}.",
        file=sys.stderr,
        flush=True,
    )
    return global_step, last_loss, ema_loss, f"checkpoint:{target}"


def _restore_unmasked_soft_composite(
    orig_person_rgb: np.ndarray,
    synth_person_rgb: np.ndarray,
    mask_u8: np.ndarray,
) -> np.ndarray:
    """
    Single-pass feathered unmasked face/hair/background restore mirroring
    `services/ai-tryon-worker/app/catvton_engine.py::restore_face_and_upscale_clean_webp`
    so validation predictions faithfully reflect offline laptop inference output.
    """
    mask_f = (mask_u8 >= 127).astype(np.float32)
    soft_alpha = cv2.GaussianBlur(mask_f, (11, 11), sigmaX=2.5)
    soft_alpha = np.where(mask_f > 0.5, np.maximum(soft_alpha, 0.85), soft_alpha * 0.5)
    soft_alpha = np.clip(soft_alpha, 0.0, 1.0)[:, :, None]
    blended = synth_person_rgb.astype(np.float32) * soft_alpha + orig_person_rgb.astype(np.float32) * (1.0 - soft_alpha)
    return np.clip(blended, 0.0, 255.0).astype(np.uint8)


def _run_catvton_lora_local_4gb(
    cfg: CatVTONLoRAConfig,
    dataset_dir: Path,
    output_dir: Path,
    export_lora_path: Path,
) -> dict[str, Any]:
    """
    Ultra-low-VRAM 100% offline CatVTON Self-Attention LoRA trainer for RTX 3050 Ti 4 GB VRAM:
      1. Pre-encodes all training images/agnostic/masks to latents via `sd-vae-ft-mse` (fp16),
         then COMPLETELY UNLOADS VAE (`del vae; gc.collect(); torch.cuda.empty_cache()`) BEFORE UNet.
      2. Loads `sd15-inpainting` UNet directly in fp16 (~1.66 GB), injects `catvton-attn` weights,
         applies `set_attention_slice("max")` + `_CatVtonSkipAttnProcessor` on `attn2` +
         `enable_gradient_checkpointing()`.
      3. Wraps ONLY `attn1` (`to_q, to_k, to_v, to_out.0`) with PEFT LoRA (`r=4, alpha=8, dropout=0.05`,
         fp32 trainable adapters only ~1.6 MB) and trains with pure PyTorch `AdamW` +
         `torch.amp.GradScaler("cuda")` at `384x512` (latent `48x64`, `batch_size=1, grad_accum=4`).
      4. Keeps peak VRAM safely `< 3.4 GB / 4.0 GB` and exports `tryvibe_catvton_lora.safetensors`
         directly compatible with `CatVtonLocal4GbEngine`.
    """
    required_pkgs = ("torch", "diffusers", "peft", "safetensors")
    missing = [pkg for pkg in required_pkgs if importlib.util.find_spec(pkg) is None]
    if missing:
        raise RuntimeError(
            f"Missing GPU training packages for local-4gb: {missing}. "
            "Run with D:\\github\\TryVibe\\.project-data\\vton-worker-venv\\Scripts\\python.exe."
        )

    if cfg.local_files_only:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ["DIFFUSERS_OFFLINE"] = "1"
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True,max_split_size_mb:64")

    import torch  # type: ignore[import-not-found]
    import torch.nn.functional as F  # type: ignore[import-not-found]
    from diffusers import (  # type: ignore[import-not-found]
        AutoencoderKL,
        DDPMScheduler,
        UNet2DConditionModel,
    )
    from diffusers.models.attention_processor import AttnProcessor2_0  # type: ignore[import-not-found]
    from peft import LoraConfig  # type: ignore[import-not-found]

    started = time.perf_counter()
    metadata_path = dataset_dir / "metadata.jsonl"
    if not metadata_path.exists():
        raise FileNotFoundError(f"Missing {metadata_path}. Build dataset with prepare_tryvibe_vton_dataset.py first.")

    all_records = [
        json.loads(line)
        for line in metadata_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    train_records = [r for r in all_records if r.get("split", "train") == "train"]
    if not train_records:
        raise RuntimeError("No training samples found in metadata.jsonl.")

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = device.type == "cuda"
    weight_dtype = torch.float16 if use_amp else torch.float32

    torch.manual_seed(cfg.seed)
    np.random.seed(cfg.seed)
    random.seed(cfg.seed)
    prep_rng = random.Random(cfg.seed)

    if use_amp:
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    # ------------------------------------------------------------------
    # Stage 1: Pre-encode all training latents with sd-vae-ft-mse, then UNLOAD VAE!
    # ------------------------------------------------------------------
    vae_loaded_from = cfg.vae_model or f"{cfg.base_model}/vae"
    if cfg.vae_model:
        vae = AutoencoderKL.from_pretrained(
            cfg.vae_model,
            torch_dtype=weight_dtype,
            local_files_only=cfg.local_files_only,
        )
    else:
        vae = AutoencoderKL.from_pretrained(
            cfg.base_model,
            subfolder="vae",
            torch_dtype=weight_dtype,
            local_files_only=cfg.local_files_only,
        )
    vae.requires_grad_(False)
    vae.eval()
    if hasattr(vae, "enable_slicing"):
        vae.enable_slicing()
    if hasattr(vae, "enable_tiling"):
        vae.enable_tiling()
    vae.to(device=device, dtype=weight_dtype)
    scaling_factor = float(getattr(vae.config, "scaling_factor", 0.18215))

    def _to_norm_tensor_4d(img_rgb: np.ndarray) -> Any:
        arr = (img_rgb.astype(np.float32) / 127.5 - 1.0).transpose(2, 0, 1)
        return torch.from_numpy(arr).unsqueeze(0).to(device=device, dtype=weight_dtype)

    train_weights, category_sampling_summary = compute_category_balanced_sample_weights(
        train_records,
        enable_category_balance=cfg.category_balance,
    )
    use_weighted_sampler = (
        len(train_weights) > 1 and (max(train_weights) / max(min(train_weights), 1e-9)) > 1.01
    )
    sampler_mode = (
        "category_balanced_weighted"
        if category_sampling_summary.get("category_balance_active")
        else ("metadata_sampling_weight" if use_weighted_sampler else "uniform")
    )
    cached_latents: list[dict[str, Any]] = []
    cached_weights: list[float] = []
    with torch.inference_mode():
        for rec, rec_weight in zip(train_records, train_weights):
            person_base = _load_rgb_array(dataset_dir / rec["person"], cfg.width, cfg.height)
            garment_base = _load_rgb_array(dataset_dir / rec["garment"], cfg.width, cfg.height)
            mask_base = _load_mask_array(dataset_dir / rec["agnostic_mask"], cfg.width, cfg.height)

            # Encode 2 deterministic anti-ghosting views per sample (orig + hflip with dilation/box dropout)
            views = [
                (False, max(6, cfg.mask_dilation_min // 2), max(12, cfg.mask_dilation_max // 2), 0.15),
                (True, cfg.mask_dilation_min, cfg.mask_dilation_max, cfg.box_dropout_prob),
            ]
            for do_flip, d_min, d_max, box_p in views:
                if do_flip:
                    p_img = np.ascontiguousarray(person_base[:, ::-1, :])
                    g_img = np.ascontiguousarray(garment_base[:, ::-1, :])
                    m_img = np.ascontiguousarray(mask_base[:, ::-1])
                else:
                    p_img = person_base
                    g_img = garment_base
                    m_img = mask_base

                aug_mask, _ = apply_anti_ghosting_mask_augmentation(
                    m_img,
                    dilation_min=d_min,
                    dilation_max=d_max,
                    box_dropout_prob=box_p,
                    rng=prep_rng,
                )

                p_t = _to_norm_tensor_4d(p_img)
                g_t = _to_norm_tensor_4d(g_img)
                m_t = torch.from_numpy((aug_mask.astype(np.float32) / 255.0)[None, None, :, :]).to(
                    device=device, dtype=weight_dtype
                )
                # Match CatVtonLocal4GbEngine exact agnostic masking in [-1, 1] space
                a_t = p_t * (m_t < 0.5).to(dtype=weight_dtype)

                p_lat = (vae.encode(p_t).latent_dist.mode() * scaling_factor).detach().cpu().to(torch.float16)
                a_lat = (vae.encode(a_t).latent_dist.mode() * scaling_factor).detach().cpu().to(torch.float16)
                g_lat = (vae.encode(g_t).latent_dist.mode() * scaling_factor).detach().cpu().to(torch.float16)
                m_lat = F.interpolate(m_t.float(), size=p_lat.shape[-2:], mode="nearest").detach().cpu().to(torch.float16)

                cached_latents.append(
                    {
                        "person_lat": p_lat[0],
                        "agnostic_lat": a_lat[0],
                        "garment_lat": g_lat[0],
                        "mask_lat": m_lat[0],
                    }
                )
                cached_weights.append(float(rec_weight))

    vae_peak_alloc_mb = int(torch.cuda.max_memory_allocated() // (1024 * 1024)) if use_amp else 0

    # STRICT 4 GB HYGIENE: Completely unload VAE BEFORE loading UNet!
    vae.to("cpu")
    del vae
    gc.collect()
    if use_amp:
        torch.cuda.empty_cache()
        if hasattr(torch.cuda, "ipc_collect"):
            torch.cuda.ipc_collect()
    vram_after_vae_unload_mb = int(torch.cuda.memory_allocated() // (1024 * 1024)) if use_amp else 0
    print(
        f"[local-4gb] Pre-encoded {len(cached_latents)} latent views from {len(train_records)} train pairs "
        f"(VAE peak={vae_peak_alloc_mb} MiB -> after VAE unload={vram_after_vae_unload_mb} MiB).",
        file=sys.stderr,
        flush=True,
    )

    # ------------------------------------------------------------------
    # Stage 2: Load fp16 UNet + CatVTON attn1 + SkipAttnProcessor + PEFT LoRA
    # ------------------------------------------------------------------
    noise_scheduler = DDPMScheduler.from_pretrained(
        cfg.base_model,
        subfolder="scheduler",
        local_files_only=cfg.local_files_only,
    )
    unet = UNet2DConditionModel.from_pretrained(
        cfg.base_model,
        subfolder="unet",
        torch_dtype=weight_dtype,
        local_files_only=cfg.local_files_only,
    )

    catvton_ckpt_path, catvton_attn_source = _resolve_catvton_attn_checkpoint(
        cfg,
        allow_download=not cfg.local_files_only,
    )
    catvton_loaded_tensors = 0
    catvton_loaded_blocks = 0
    if catvton_ckpt_path is not None:
        catvton_loaded_tensors, catvton_loaded_blocks = _inject_official_catvton_ckpt(unet, catvton_ckpt_path)
        print(
            f"[local-4gb] Loaded {catvton_loaded_tensors} CatVTON pretrained self-attention tensors "
            f"across {catvton_loaded_blocks} attn1 blocks ({catvton_attn_source}).",
            file=sys.stderr,
            flush=True,
        )

    # Configure ultra-low-VRAM attention processors:
    # Call set_attention_slice("max") as baseline fallback, then upgrade attn1 to PyTorch 2.x SDPA
    # (AttnProcessor2_0: O(N) Flash/MemEfficient attention, avoids O(N^2) fp32 softmax backward blowup
    # on 6144-token spatial concat!) and bypass attn2 with SkipAttnProcessor (Zero CLIP).
    if hasattr(unet, "set_attention_slice"):
        unet.set_attention_slice("max")
    attn_procs = dict(unet.attn_processors)
    for proc_name in list(attn_procs.keys()):
        if proc_name.endswith("attn2.processor"):
            attn_procs[proc_name] = _CatVtonSkipAttnProcessor()
        elif proc_name.endswith("attn1.processor") and hasattr(F, "scaled_dot_product_attention"):
            attn_procs[proc_name] = AttnProcessor2_0()
    unet.set_attn_processor(attn_procs)

    unet.requires_grad_(False)
    if cfg.gradient_checkpointing:
        unet.enable_gradient_checkpointing()

    lora_config = LoraConfig(
        r=cfg.lora_r,
        lora_alpha=cfg.lora_alpha,
        lora_dropout=cfg.lora_dropout,
        init_lora_weights="gaussian",
        target_modules=CATVTON_LORA_TARGET_REGEX,
    )
    unet.add_adapter(lora_config)
    unet.to(device=device)

    # Keep ALL frozen UNet base weights strictly in fp16 (~1.66 GB), cast ONLY trainable LoRA params
    # (~1.6 MB) to fp32 so torch.amp.GradScaler("cuda") unscales gradients cleanly!
    trainable_params: list[Any] = []
    for param in unet.parameters():
        if param.requires_grad:
            param.data = param.data.to(dtype=torch.float32)
            trainable_params.append(param)
        elif use_amp and param.dtype != weight_dtype:
            param.data = param.data.to(dtype=weight_dtype)
    trainable_param_count = sum(int(p.numel()) for p in trainable_params)

    optimizer = torch.optim.AdamW(
        trainable_params,
        lr=cfg.learning_rate,
        weight_decay=cfg.weight_decay,
    )

    def lr_lambda(step: int) -> float:
        if step < cfg.warmup_steps:
            return float(step + 1) / float(max(1, cfg.warmup_steps))
        progress = float(step - cfg.warmup_steps) / float(max(1, cfg.max_train_steps - cfg.warmup_steps))
        return max(0.05, 0.5 * (1.0 + math.cos(math.pi * min(1.0, progress))))

    lr_scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lr_lambda)
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp)

    output_dir.mkdir(parents=True, exist_ok=True)
    global_step, last_loss, ema_loss, resumed_from = _maybe_resume_from_checkpoint(
        cfg.resume_from_checkpoint,
        output_dir,
        unet,
        optimizer,
        lr_scheduler,
        scaler=scaler,
    )
    warm_started_from = ""
    if isinstance(resumed_from, str) and resumed_from.startswith("warm_start:"):
        warm_started_from = resumed_from[len("warm_start:") :]
    elif isinstance(resumed_from, str) and resumed_from.startswith("checkpoint:"):
        ckpt_meta_file = Path(resumed_from[len("checkpoint:") :]) / "checkpoint_meta.json"
        if ckpt_meta_file.is_file():
            try:
                warm_started_from = str(
                    json.loads(ckpt_meta_file.read_text(encoding="utf-8")).get("warm_started_from", "")
                )
            except Exception:
                warm_started_from = ""

    if use_amp:
        torch.cuda.reset_peak_memory_stats()

    concat_dim = int(cfg.concat_dim)
    unet.train()
    optimizer.zero_grad(set_to_none=True)

    micro_step = 0
    accum_loss = 0.0
    initial_loss: float | None = last_loss if global_step > 0 else None
    loss_curve: list[dict[str, Any]] = []
    indices = list(range(len(cached_latents)))
    train_rng = random.Random(cfg.seed + 1337)

    while global_step < cfg.max_train_steps:
        if use_weighted_sampler:
            epoch_indices = train_rng.choices(indices, weights=cached_weights, k=len(indices))
        else:
            train_rng.shuffle(indices)
            epoch_indices = indices
        for sample_idx in epoch_indices:
            item = cached_latents[sample_idx]
            p_lat = item["person_lat"].unsqueeze(0).to(device=device, dtype=weight_dtype)
            a_lat = item["agnostic_lat"].unsqueeze(0).to(device=device, dtype=weight_dtype)
            g_lat = item["garment_lat"].unsqueeze(0).to(device=device, dtype=weight_dtype)
            m_lat = item["mask_lat"].unsqueeze(0).to(device=device, dtype=weight_dtype)

            # 10% Garment condition dropout in latent space (matches CatVtonLocal4GbEngine CFG uncond!)
            if train_rng.random() < cfg.cond_dropout_prob:
                g_cond_lat = torch.zeros_like(g_lat)
            else:
                g_cond_lat = g_lat

            target_concat = torch.cat([p_lat, g_lat], dim=concat_dim)
            cond_concat = torch.cat([a_lat, g_cond_lat], dim=concat_dim)
            mask_concat = torch.cat([m_lat, torch.zeros_like(m_lat)], dim=concat_dim)

            noise = torch.randn_like(target_concat)
            timesteps = torch.randint(
                0,
                noise_scheduler.config.num_train_timesteps,
                (target_concat.shape[0],),
                device=device,
            ).long()
            noisy_latents = noise_scheduler.add_noise(target_concat, noise, timesteps)

            # 9-channel SD 1.5 Inpainting input: [noisy(4) | mask(1) | cond(4)]
            unet_input = torch.cat([noisy_latents, mask_concat, cond_concat], dim=1)
            if cfg.gradient_checkpointing:
                unet_input.requires_grad_(True)

            with torch.amp.autocast("cuda", dtype=torch.float16, enabled=use_amp):
                model_pred = unet(
                    unet_input,
                    timesteps,
                    encoder_hidden_states=None,
                ).sample
                if cfg.use_mask_weighted_loss:
                    loss = compute_vton_weighted_diffusion_loss(
                        model_pred,
                        noise,
                        m_lat,
                        timesteps,
                        noise_scheduler.alphas_cumprod,
                        concat_dim=concat_dim,
                        mask_weight=cfg.mask_loss_weight,
                        context_weight=cfg.context_loss_weight,
                        garment_weight=cfg.garment_loss_weight,
                        snr_gamma=cfg.snr_gamma,
                    )
                elif cfg.snr_gamma > 0.0:
                    loss = compute_vton_weighted_diffusion_loss(
                        model_pred,
                        noise,
                        m_lat,
                        timesteps,
                        noise_scheduler.alphas_cumprod,
                        concat_dim=concat_dim,
                        mask_weight=1.0,
                        context_weight=1.0,
                        garment_weight=1.0,
                        snr_gamma=cfg.snr_gamma,
                    )
                else:
                    loss = F.mse_loss(model_pred.float(), noise.float(), reduction="mean")

            scaled_loss = loss / float(cfg.grad_accum)
            scaler.scale(scaled_loss).backward()
            accum_loss += float(loss.detach().item())
            micro_step += 1

            if micro_step % cfg.grad_accum == 0:
                scaler.unscale_(optimizer)
                torch.nn.utils.clip_grad_norm_(trainable_params, 1.0)
                scaler.step(optimizer)
                scaler.update()
                lr_scheduler.step()
                optimizer.zero_grad(set_to_none=True)

                global_step += 1
                step_loss = accum_loss / float(cfg.grad_accum)
                accum_loss = 0.0
                last_loss = step_loss
                if initial_loss is None:
                    initial_loss = step_loss
                ema_loss = step_loss if ema_loss is None else (0.9 * ema_loss + 0.1 * step_loss)

                if global_step == 1 or global_step == 10 or global_step % 20 == 0 or global_step == cfg.max_train_steps:
                    cur_peak_alloc = int(torch.cuda.max_memory_allocated() // (1024 * 1024)) if use_amp else 0
                    cur_peak_res = int(torch.cuda.max_memory_reserved() // (1024 * 1024)) if use_amp else 0
                    point = {
                        "step": global_step,
                        "loss": round(step_loss, 6),
                        "ema_loss": round(ema_loss, 6),
                        "lr": round(float(lr_scheduler.get_last_lr()[0]), 8),
                        "peak_vram_alloc_mb": cur_peak_alloc,
                        "peak_vram_reserved_mb": cur_peak_res,
                    }
                    loss_curve.append(point)
                    print(
                        f"[local-4gb] step {global_step:03d}/{cfg.max_train_steps} "
                        f"loss={step_loss:.5f} ema={ema_loss:.5f} lr={point['lr']:.2e} "
                        f"peak_vram_alloc={cur_peak_alloc}MiB reserved={cur_peak_res}MiB",
                        file=sys.stderr,
                        flush=True,
                    )

                if cfg.save_every_steps > 0 and global_step % cfg.save_every_steps == 0:
                    _save_training_checkpoint(
                        unet,
                        optimizer,
                        lr_scheduler,
                        output_dir,
                        cfg,
                        global_step=global_step,
                        last_loss=last_loss,
                        ema_loss=ema_loss,
                        vae_loaded_from=vae_loaded_from,
                        catvton_attn_source=catvton_attn_source,
                        scaler=scaler,
                        warm_started_from=warm_started_from,
                    )

                if global_step >= cfg.max_train_steps:
                    break

    peak_alloc_mb = int(torch.cuda.max_memory_allocated() // (1024 * 1024)) if use_amp else 0
    peak_reserved_mb = int(torch.cuda.max_memory_reserved() // (1024 * 1024)) if use_amp else 0

    final_size_mb = _export_unet_lora_safetensors(
        unet,
        export_lora_path,
        cfg,
        vae_loaded_from=vae_loaded_from,
        catvton_attn_source=catvton_attn_source,
        step_num=global_step,
        warm_started_from=warm_started_from,
    )

    # Cleanly release UNet, optimizer, scaler & cached latents from GPU/RAM
    unet.to("cpu")
    del unet, optimizer, lr_scheduler, scaler, cached_latents, trainable_params
    gc.collect()
    if use_amp:
        torch.cuda.empty_cache()
        if hasattr(torch.cuda, "ipc_collect"):
            torch.cuda.ipc_collect()
    vram_after_train_unload_mb = int(torch.cuda.memory_allocated() // (1024 * 1024)) if use_amp else 0
    elapsed_sec = round(time.perf_counter() - started, 2)

    run_summary = {
        "status": "TRAINED_AND_EXPORTED",
        "preset": cfg.preset,
        "local_files_only": cfg.local_files_only,
        "resolution": f"{cfg.width}x{cfg.height}",
        "latent_shape": [cfg.batch_size, 9, (cfg.height * 2) // 8 if concat_dim == -2 else cfg.height // 8, cfg.width // 8 if concat_dim == -2 else (cfg.width * 2) // 8],
        "train_records": len(train_records),
        "preencoded_views": len(train_records) * 2,
        "weighted_sampler_active": use_weighted_sampler,
        "weighted_sampler_mode": sampler_mode,
        "category_sampling": category_sampling_summary,
        "trainable_param_count": trainable_param_count,
        "lora_r": cfg.lora_r,
        "lora_alpha": cfg.lora_alpha,
        "global_step": global_step,
        "resumed_from": resumed_from,
        "warm_started_from": warm_started_from or None,
        "loss_config": {
            "use_mask_weighted_loss": cfg.use_mask_weighted_loss,
            "mask_loss_weight": cfg.mask_loss_weight,
            "context_loss_weight": cfg.context_loss_weight,
            "garment_loss_weight": cfg.garment_loss_weight,
            "snr_gamma": cfg.snr_gamma,
        },
        "initial_loss": round(float(initial_loss or 0.0), 6),
        "final_loss": round(last_loss, 6),
        "ema_loss": round(float(ema_loss or 0.0), 6),
        "loss_curve": loss_curve,
        "vae_model": vae_loaded_from,
        "concat_dim": concat_dim,
        "catvton_attn_base": catvton_attn_source,
        "catvton_ckpt_tensors_loaded": catvton_loaded_tensors,
        "catvton_ckpt_blocks_loaded": catvton_loaded_blocks,
        "used_8bit_adam": False,
        "vram_stats_mb": {
            "vae_stage_peak_allocated_mb": vae_peak_alloc_mb,
            "after_vae_unload_allocated_mb": vram_after_vae_unload_mb,
            "unet_stage_peak_allocated_mb": peak_alloc_mb,
            "unet_stage_peak_reserved_mb": peak_reserved_mb,
            "after_train_unload_allocated_mb": vram_after_train_unload_mb,
        },
        "training_seconds": elapsed_sec,
        "export_lora_path": str(export_lora_path),
        "export_lora_size_mb": final_size_mb,
    }
    summary_path = output_dir / "local-4gb-train-summary.json"
    summary_path.write_text(json.dumps(run_summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return run_summary


def run_catvton_lora_training(
    cfg: CatVTONLoRAConfig,
    dataset_dir: Path,
    output_dir: Path,
    export_lora_path: Path,
) -> dict[str, Any]:
    """
    Full PyTorch + Diffusers (>=0.30) + PEFT training loop for CatVTON Self-Attention LoRA.
    Routes `local-4gb` (or `preencode_latents=True`) to the ultra-low-VRAM 4 GB offline path,
    and `colab-t4` / `colab-t4-512` / `rtx4090` to the Accelerate mixed-precision loop.
    Loads official `zhengchong/CatVTON` pretrained self-attention weights BEFORE attaching PEFT LoRA,
    uses 100% inference-aligned latent concatenation & CFG dropout, supports crash-safe checkpoints
    + `--resume-from-checkpoint`, and exports diffusers-native `unet.*` LoRA safetensors with exact
    `r`/`lora_alpha` metadata directly loadable by `services/ai-tryon-worker/app/catvton_engine.py`.
    """
    if cfg.preencode_latents or cfg.preset == "local-4gb":
        return _run_catvton_lora_local_4gb(cfg, dataset_dir, output_dir, export_lora_path)

    required_pkgs = ("torch", "diffusers", "peft", "accelerate", "safetensors")
    missing = [pkg for pkg in required_pkgs if importlib.util.find_spec(pkg) is None]
    if missing:
        raise RuntimeError(
            f"Missing GPU training packages: {missing}. "
            "Run on Google Colab / Kaggle T4 (see notebooks/TryVibe_VTON_Train_Kaggle_T4.ipynb) "
            "or run with `--dry-run` on the laptop."
        )

    import torch  # type: ignore[import-not-found]
    import torch.nn.functional as F  # type: ignore[import-not-found]
    from accelerate import Accelerator  # type: ignore[import-not-found]
    from diffusers import (  # type: ignore[import-not-found]
        AutoencoderKL,
        DDIMScheduler,
        DDPMScheduler,
        UNet2DConditionModel,
    )
    from diffusers.models.attention_processor import AttnProcessor2_0  # type: ignore[import-not-found]
    from peft import LoraConfig  # type: ignore[import-not-found]
    from PIL import Image
    from torch.utils.data import DataLoader, Dataset, WeightedRandomSampler  # type: ignore[import-not-found]

    started = time.perf_counter()
    metadata_path = dataset_dir / "metadata.jsonl"
    if not metadata_path.exists():
        raise FileNotFoundError(f"Missing {metadata_path}. Build dataset with prepare_tryvibe_vton_dataset.py first.")

    all_records = [
        json.loads(line)
        for line in metadata_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    train_records = [r for r in all_records if r.get("split", "train") == "train"]
    val_records = [r for r in all_records if r.get("split") == "val"] or train_records[: max(1, min(8, len(train_records)))]
    if not train_records:
        raise RuntimeError("No training samples found in metadata.jsonl.")

    accelerator = Accelerator(
        gradient_accumulation_steps=cfg.grad_accum,
        mixed_precision=cfg.mixed_precision,
    )
    weight_dtype = (
        torch.bfloat16
        if cfg.mixed_precision == "bf16"
        else (torch.float16 if cfg.mixed_precision == "fp16" else torch.float32)
    )

    torch.manual_seed(cfg.seed)
    np.random.seed(cfg.seed)
    random.seed(cfg.seed)

    class _RuntimeCatVTONDataset(Dataset):  # type: ignore[misc]
        def __init__(self, records: list[dict[str, Any]], augment: bool) -> None:
            self.records = records
            self.augment = augment

        def __len__(self) -> int:
            return len(self.records)

        def __getitem__(self, idx: int) -> dict[str, Any]:
            rec = self.records[idx]
            person = _load_rgb_array(dataset_dir / rec["person"], cfg.width, cfg.height)
            garment = _load_rgb_array(dataset_dir / rec["garment"], cfg.width, cfg.height)
            mask = _load_mask_array(dataset_dir / rec["agnostic_mask"], cfg.width, cfg.height)

            if self.augment:
                if random.random() < 0.5:
                    person = np.ascontiguousarray(person[:, ::-1, :])
                    garment = np.ascontiguousarray(garment[:, ::-1, :])
                    mask = np.ascontiguousarray(mask[:, ::-1])
                mask, _ = apply_anti_ghosting_mask_augmentation(
                    mask,
                    dilation_min=cfg.mask_dilation_min,
                    dilation_max=cfg.mask_dilation_max,
                    box_dropout_prob=cfg.box_dropout_prob,
                )

            # Normalize images to [-1, 1] and mask to [0, 1]
            def to_norm_tensor(img: np.ndarray) -> Any:
                return torch.from_numpy((img.astype(np.float32) / 127.5 - 1.0).transpose(2, 0, 1))

            mask_f = (mask.astype(np.float32) / 255.0)[None, :, :]
            sample_name = Path(rec["person"]).name
            return {
                "sample_name": sample_name,
                "person": to_norm_tensor(person),
                "garment": to_norm_tensor(garment),
                "mask": torch.from_numpy(mask_f),
            }

    # Combine per-record `sampling_weight` with bounded inverse-sqrt category frequency balancing
    # across UPPER/LOWER/OVERALL/OUTERWEAR/AO_DAI so minority categories get healthy gradient exposure!
    train_weights, category_sampling_summary = compute_category_balanced_sample_weights(
        train_records,
        enable_category_balance=cfg.category_balance,
    )
    use_weighted_sampler = (
        len(train_weights) > 1 and (max(train_weights) / max(min(train_weights), 1e-9)) > 1.01
    )
    sampler_mode = (
        "category_balanced_weighted"
        if category_sampling_summary.get("category_balance_active")
        else ("metadata_sampling_weight" if use_weighted_sampler else "uniform")
    )
    train_dataset = _RuntimeCatVTONDataset(train_records, augment=True)
    if use_weighted_sampler:
        sampler = WeightedRandomSampler(
            weights=torch.as_tensor(train_weights, dtype=torch.double),
            num_samples=len(train_records),
            replacement=True,
            generator=torch.Generator().manual_seed(cfg.seed),
        )
        train_loader = DataLoader(
            train_dataset,
            batch_size=cfg.batch_size,
            sampler=sampler,
            shuffle=False,
            num_workers=0,
            pin_memory=(accelerator.device.type == "cuda"),
            drop_last=False,
        )
        dom_shares = category_sampling_summary.get("effective_domain_shares", {})
        cat_shares = category_sampling_summary.get("effective_category_shares", {})
        print(
            f"[CatVTON] Active WeightedRandomSampler ({sampler_mode}, {len(train_records)} train pairs -> "
            f"domains={dom_shares}, categories={cat_shares}).",
            file=sys.stderr,
            flush=True,
        )
    else:
        # Use num_workers=0 so local Dataset class never triggers PicklingError on spawn/Windows or Colab
        train_loader = DataLoader(
            train_dataset,
            batch_size=cfg.batch_size,
            shuffle=True,
            num_workers=0,
            pin_memory=(accelerator.device.type == "cuda"),
            drop_last=False,
        )

    val_all_dataset = _RuntimeCatVTONDataset(val_records, augment=False)
    val_grid_dataset = _RuntimeCatVTONDataset(val_records[:4], augment=False)

    # Load ONLY SD 1.5 Inpainting UNet + Official CatVTON VAE (sd-vae-ft-mse) — ZERO CLIP, ZERO ReferenceNet!
    noise_scheduler = DDPMScheduler.from_pretrained(
        cfg.base_model,
        subfolder="scheduler",
        local_files_only=cfg.local_files_only,
    )
    val_scheduler = DDIMScheduler.from_config(noise_scheduler.config)

    vae_loaded_from = f"{cfg.base_model}/vae"
    if cfg.vae_model:
        try:
            vae = AutoencoderKL.from_pretrained(cfg.vae_model, local_files_only=cfg.local_files_only)
            vae_loaded_from = cfg.vae_model
        except Exception as vae_exc:
            print(
                f"[WARN] Could not load --vae-model={cfg.vae_model!r} ({vae_exc}); "
                f"falling back to {cfg.base_model}/vae.",
                file=sys.stderr,
            )
            vae = AutoencoderKL.from_pretrained(
                cfg.base_model, subfolder="vae", local_files_only=cfg.local_files_only
            )
    else:
        vae = AutoencoderKL.from_pretrained(
            cfg.base_model, subfolder="vae", local_files_only=cfg.local_files_only
        )

    unet = UNet2DConditionModel.from_pretrained(
        cfg.base_model,
        subfolder="unet",
        local_files_only=cfg.local_files_only,
    )

    # CRITICAL PARITY: Load official `zhengchong/CatVTON` pretrained self-attention weights into UNet
    # BEFORE attaching TryVibe PEFT LoRA so cloud LoRA trains directly on top of the EXACT laptop base!
    catvton_ckpt_path, catvton_attn_source = _resolve_catvton_attn_checkpoint(
        cfg,
        allow_download=not cfg.local_files_only,
    )
    catvton_loaded_tensors = 0
    catvton_loaded_blocks = 0
    if catvton_ckpt_path is not None:
        catvton_loaded_tensors, catvton_loaded_blocks = _inject_official_catvton_ckpt(unet, catvton_ckpt_path)
        print(
            f"[CatVTON] Loaded {catvton_loaded_tensors} pretrained self-attention tensors "
            f"across {catvton_loaded_blocks} attn1 blocks from {catvton_attn_source}.",
            file=sys.stderr,
            flush=True,
        )

    # Bypass cross-attention (attn2) so spatial garment concat drives attn1 cleanly (Zero CLIP, matches worker 1:1)
    attn_procs = dict(unet.attn_processors)
    for proc_name in list(attn_procs.keys()):
        if proc_name.endswith("attn2.processor"):
            attn_procs[proc_name] = _CatVtonSkipAttnProcessor()
        elif proc_name.endswith("attn1.processor"):
            attn_procs[proc_name] = AttnProcessor2_0()
    unet.set_attn_processor(attn_procs)

    vae.requires_grad_(False)
    unet.requires_grad_(False)
    vae.to(accelerator.device, dtype=weight_dtype)
    if hasattr(vae, "enable_slicing"):
        vae.enable_slicing()
    if hasattr(vae, "enable_tiling"):
        vae.enable_tiling()

    if cfg.gradient_checkpointing:
        unet.enable_gradient_checkpointing()

    # Attach Diffusers-native PEFT LoRA ONLY to UNet Self-Attention (`attn1`) layers!
    # Using `unet.add_adapter()` (diffusers >= 0.30) avoids `base_model.model.` key wrapping so
    # `StableDiffusionInpaintPipeline.load_lora_weights()` loads 100% of trained layers cleanly!
    lora_config = LoraConfig(
        r=cfg.lora_r,
        lora_alpha=cfg.lora_alpha,
        lora_dropout=cfg.lora_dropout,
        init_lora_weights="gaussian",
        target_modules=CATVTON_LORA_TARGET_REGEX,
    )
    unet.add_adapter(lora_config)

    # Cast frozen UNet base weights to weight_dtype (fp16/bf16, saves ~1.7 GB VRAM on T4) while
    # keeping ONLY trainable PEFT LoRA parameters in fp32 for clean GradScaler unscaling!
    trainable_params: list[Any] = []
    for param in unet.parameters():
        if param.requires_grad:
            param.data = param.data.to(dtype=torch.float32)
            trainable_params.append(param)
        elif weight_dtype != torch.float32:
            param.data = param.data.to(dtype=weight_dtype)
    trainable_param_count = sum(int(p.numel()) for p in trainable_params)

    # 8-bit AdamW via bitsandbytes if requested & installed, else graceful fallback to standard AdamW
    optimizer_cls: Any = torch.optim.AdamW
    used_8bit = False
    if cfg.use_8bit_adam and importlib.util.find_spec("bitsandbytes") is not None:
        try:
            import bitsandbytes as bnb  # type: ignore[import-not-found]

            optimizer_cls = bnb.optim.AdamW8bit
            used_8bit = True
        except Exception as bnb_exc:
            print(
                f"[WARN] bitsandbytes AdamW8bit unavailable ({bnb_exc}); falling back to torch.optim.AdamW.",
                file=sys.stderr,
            )

    optimizer = optimizer_cls(trainable_params, lr=cfg.learning_rate, weight_decay=cfg.weight_decay)

    def lr_lambda(step: int) -> float:
        if step < cfg.warmup_steps:
            return float(step + 1) / float(max(1, cfg.warmup_steps))
        progress = float(step - cfg.warmup_steps) / float(max(1, cfg.max_train_steps - cfg.warmup_steps))
        return max(0.05, 0.5 * (1.0 + math.cos(math.pi * min(1.0, progress))))

    lr_scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lr_lambda)
    unet, optimizer, train_loader, lr_scheduler = accelerator.prepare(
        unet, optimizer, train_loader, lr_scheduler
    )

    output_dir.mkdir(parents=True, exist_ok=True)
    val_grid_dir = output_dir / "val_grids"
    val_pred_dir = Path(cfg.export_val_predictions_dir) if cfg.export_val_predictions_dir else (output_dir / "val_predictions")

    # Optional crash-safe resume from checkpoint directory, `"latest"`, or `.safetensors` warm-start
    global_step, last_loss, ema_loss, resumed_from = _maybe_resume_from_checkpoint(
        cfg.resume_from_checkpoint,
        output_dir,
        accelerator.unwrap_model(unet),
        optimizer,
        lr_scheduler,
    )
    warm_started_from = ""
    if isinstance(resumed_from, str) and resumed_from.startswith("warm_start:"):
        warm_started_from = resumed_from[len("warm_start:") :]
    elif isinstance(resumed_from, str) and resumed_from.startswith("checkpoint:"):
        ckpt_meta_file = Path(resumed_from[len("checkpoint:") :]) / "checkpoint_meta.json"
        if ckpt_meta_file.is_file():
            try:
                warm_started_from = str(
                    json.loads(ckpt_meta_file.read_text(encoding="utf-8")).get("warm_started_from", "")
                )
            except Exception:
                warm_started_from = ""

    concat_dim = int(cfg.concat_dim)
    scaling_factor = float(getattr(vae.config, "scaling_factor", 0.18215))

    def run_validation_inference(
        step_num: int,
        grid_dir: Path,
        pred_dir: Path,
        *,
        all_val: bool = False,
        grid_filename: str | None = None,
    ) -> tuple[Path, int]:
        """
        Run deterministic CFG DDIM (eta=0.0) validation inference matching `catvton_engine.py` 1:1:
          - Separate VAE encode (`agnostic = person * (mask < 0.5)`, `garment`)
          - Latent-space CFG (`uncond = [agnostic_lat, zeros]` vs `cond = [agnostic_lat, garment_lat]`)
          - Single-pass soft-feathered unmasked face/background restore
          - Writes individual PNGs to `pred_dir/<sample_name>` for `evaluate_vton_metrics.py`
            AND saves `[Person | Garment | Mask | Generated]` comparison grid PNG.
        """
        grid_dir.mkdir(parents=True, exist_ok=True)
        pred_dir.mkdir(parents=True, exist_ok=True)
        unwrapped = accelerator.unwrap_model(unet)
        unwrapped.eval()
        val_scheduler.set_timesteps(max(1, int(cfg.val_num_steps)), device=accelerator.device)
        do_cfg = float(cfg.val_guidance_scale) > 1.0
        target_ds = val_all_dataset if all_val else val_grid_dataset
        rows: list[np.ndarray] = []

        with torch.inference_mode():
            for sample_idx, sample in enumerate(target_ds):
                p_t = sample["person"].unsqueeze(0).to(accelerator.device, dtype=weight_dtype)
                g_t = sample["garment"].unsqueeze(0).to(accelerator.device, dtype=weight_dtype)
                m_t = sample["mask"].unsqueeze(0).to(accelerator.device, dtype=weight_dtype)
                a_t = p_t * (m_t < 0.5).to(dtype=weight_dtype)

                a_lat = vae.encode(a_t).latent_dist.mode() * scaling_factor
                g_lat = vae.encode(g_t).latent_dist.mode() * scaling_factor
                m_lat = F.interpolate(m_t.float(), size=a_lat.shape[-2:], mode="nearest").to(dtype=weight_dtype)

                cond_concat = torch.cat([a_lat, g_lat], dim=concat_dim)
                uncond_concat = torch.cat([a_lat, torch.zeros_like(g_lat)], dim=concat_dim)
                mask_concat = torch.cat([m_lat, torch.zeros_like(m_lat)], dim=concat_dim)

                gen = torch.Generator(device="cpu").manual_seed(int(cfg.seed) + sample_idx)
                latents = torch.randn(cond_concat.shape, generator=gen, dtype=torch.float32).to(
                    device=accelerator.device, dtype=weight_dtype
                )
                latents = latents * float(val_scheduler.init_noise_sigma)

                with accelerator.autocast():
                    for t in val_scheduler.timesteps:
                        latent_in = val_scheduler.scale_model_input(latents, t)
                        if do_cfg:
                            uncond_in = torch.cat([latent_in, mask_concat, uncond_concat], dim=1)
                            noise_uncond = unwrapped(uncond_in, t, encoder_hidden_states=None).sample
                            cond_in = torch.cat([latent_in, mask_concat, cond_concat], dim=1)
                            noise_cond = unwrapped(cond_in, t, encoder_hidden_states=None).sample
                            noise_pred = noise_uncond + float(cfg.val_guidance_scale) * (noise_cond - noise_uncond)
                        else:
                            cond_in = torch.cat([latent_in, mask_concat, cond_concat], dim=1)
                            noise_pred = unwrapped(cond_in, t, encoder_hidden_states=None).sample
                        latents = val_scheduler.step(noise_pred, t, latents, eta=0.0).prev_sample

                person_latents = latents.split(latents.shape[concat_dim] // 2, dim=concat_dim)[0]
                decoded = vae.decode(person_latents.to(dtype=weight_dtype) / scaling_factor).sample
                raw_synth_np = (
                    ((decoded[0].float().clamp(-1, 1) + 1.0) * 127.5)
                    .permute(1, 2, 0)
                    .cpu()
                    .numpy()
                    .astype(np.uint8)
                )
                p_np = (((sample["person"].clamp(-1, 1) + 1.0) * 127.5).permute(1, 2, 0).numpy()).astype(np.uint8)
                g_np = (((sample["garment"].clamp(-1, 1) + 1.0) * 127.5).permute(1, 2, 0).numpy()).astype(np.uint8)
                m_u8 = (sample["mask"][0].numpy() * 255.0).astype(np.uint8)
                gen_np = _restore_unmasked_soft_composite(p_np, raw_synth_np, m_u8)

                Image.fromarray(gen_np, mode="RGB").save(pred_dir / sample["sample_name"], format="PNG")
                if sample_idx < 8:
                    m_np = np.repeat(m_u8[:, :, None], 3, axis=2)
                    rows.append(np.concatenate([p_np, g_np, m_np, gen_np], axis=1))

        grid_img = np.concatenate(rows, axis=0)
        grid_path = grid_dir / (grid_filename or f"step_{step_num:06d}.png")
        Image.fromarray(grid_img, mode="RGB").save(grid_path, format="PNG")
        unwrapped.train()
        return grid_path, len(target_ds)

    saved_grids: list[str] = []
    saved_checkpoints: list[str] = []
    loss_curve: list[dict[str, Any]] = []
    initial_loss: float | None = last_loss if global_step > 0 else None

    if accelerator.device.type == "cuda":
        torch.cuda.reset_peak_memory_stats()

    unet.train()
    while global_step < cfg.max_train_steps:
        for batch in train_loader:
            with accelerator.accumulate(unet):
                person = batch["person"].to(accelerator.device, dtype=weight_dtype)
                garment = batch["garment"].to(accelerator.device, dtype=weight_dtype)
                mask = batch["mask"].to(accelerator.device, dtype=weight_dtype)
                # Exact parity with catvton_engine.py: mask person in [-1, 1] space
                agnostic = person * (mask < 0.5).to(dtype=weight_dtype)

                with torch.no_grad():
                    person_lat = vae.encode(person).latent_dist.sample() * scaling_factor
                    garment_lat = vae.encode(garment).latent_dist.mode() * scaling_factor
                    agnostic_lat = vae.encode(agnostic).latent_dist.mode() * scaling_factor

                    # 10% Garment condition dropout IN LATENT SPACE (exact match with catvton_engine.py CFG!)
                    if cfg.cond_dropout_prob > 0.0:
                        drop_mask = torch.rand(person_lat.shape[0], device=person_lat.device) < cfg.cond_dropout_prob
                        garment_cond_lat = torch.where(
                            drop_mask[:, None, None, None],
                            torch.zeros_like(garment_lat),
                            garment_lat,
                        )
                    else:
                        garment_cond_lat = garment_lat

                    # Spatial concatenation along concat_dim (-2 vertical matching official CatVTON & local worker)
                    latents = torch.cat([person_lat, garment_lat], dim=concat_dim)
                    cond_latents = torch.cat([agnostic_lat, garment_cond_lat], dim=concat_dim)
                    mask_lat = F.interpolate(mask.float(), size=person_lat.shape[-2:], mode="nearest").to(dtype=weight_dtype)
                    mask_latents = torch.cat([mask_lat, torch.zeros_like(mask_lat)], dim=concat_dim)

                noise = torch.randn_like(latents)
                bsz = latents.shape[0]
                timesteps = torch.randint(
                    0,
                    noise_scheduler.config.num_train_timesteps,
                    (bsz,),
                    device=latents.device,
                ).long()
                noisy_latents = noise_scheduler.add_noise(latents, noise, timesteps)

                # 9-channel SD 1.5 Inpainting input: [noisy(4) | mask(1) | cond(4)]
                unet_input = torch.cat([noisy_latents, mask_latents, cond_latents], dim=1)
                if cfg.gradient_checkpointing:
                    unet_input.requires_grad_(True)

                with accelerator.autocast():
                    model_pred = unet(
                        unet_input,
                        timesteps,
                        encoder_hidden_states=None,
                    ).sample
                    if cfg.use_mask_weighted_loss:
                        loss = compute_vton_weighted_diffusion_loss(
                            model_pred,
                            noise,
                            mask_lat,
                            timesteps,
                            noise_scheduler.alphas_cumprod,
                            concat_dim=concat_dim,
                            mask_weight=cfg.mask_loss_weight,
                            context_weight=cfg.context_loss_weight,
                            garment_weight=cfg.garment_loss_weight,
                            snr_gamma=cfg.snr_gamma,
                        )
                    elif cfg.snr_gamma > 0.0:
                        loss = compute_vton_weighted_diffusion_loss(
                            model_pred,
                            noise,
                            mask_lat,
                            timesteps,
                            noise_scheduler.alphas_cumprod,
                            concat_dim=concat_dim,
                            mask_weight=1.0,
                            context_weight=1.0,
                            garment_weight=1.0,
                            snr_gamma=cfg.snr_gamma,
                        )
                    else:
                        loss = F.mse_loss(model_pred.float(), noise.float(), reduction="mean")

                accelerator.backward(loss)
                if accelerator.sync_gradients:
                    accelerator.clip_grad_norm_(trainable_params, 1.0)
                optimizer.step()
                lr_scheduler.step()
                optimizer.zero_grad(set_to_none=True)

            if accelerator.sync_gradients:
                global_step += 1
                step_loss = float(loss.detach().item())
                last_loss = step_loss
                if initial_loss is None:
                    initial_loss = step_loss
                ema_loss = step_loss if ema_loss is None else (0.95 * ema_loss + 0.05 * step_loss)

                if accelerator.is_main_process and (
                    global_step == 1
                    or global_step == 10
                    or global_step % 50 == 0
                    or global_step == cfg.max_train_steps
                ):
                    cur_vram = (
                        int(torch.cuda.max_memory_allocated() // (1024 * 1024))
                        if accelerator.device.type == "cuda"
                        else 0
                    )
                    cur_lr = float(lr_scheduler.get_last_lr()[0])
                    elapsed = round(time.perf_counter() - started, 1)
                    point = {
                        "step": global_step,
                        "loss": round(step_loss, 6),
                        "ema_loss": round(ema_loss, 6),
                        "lr": round(cur_lr, 8),
                        "peak_vram_alloc_mb": cur_vram,
                        "elapsed_sec": elapsed,
                    }
                    loss_curve.append(point)
                    print(
                        f"[{cfg.preset}] step {global_step:04d}/{cfg.max_train_steps} "
                        f"loss={step_loss:.5f} ema={ema_loss:.5f} lr={cur_lr:.2e} "
                        f"peak_vram={cur_vram}MiB elapsed={elapsed:.1f}s",
                        file=sys.stderr,
                        flush=True,
                    )

                if accelerator.is_main_process and cfg.val_every_steps > 0 and global_step % cfg.val_every_steps == 0:
                    grid_p, _ = run_validation_inference(global_step, val_grid_dir, val_pred_dir, all_val=False)
                    saved_grids.append(str(grid_p))

                if accelerator.is_main_process and cfg.save_every_steps > 0 and global_step % cfg.save_every_steps == 0:
                    ckpt_dir, _ = _save_training_checkpoint(
                        accelerator.unwrap_model(unet),
                        optimizer,
                        lr_scheduler,
                        output_dir,
                        cfg,
                        global_step=global_step,
                        last_loss=last_loss,
                        ema_loss=ema_loss,
                        vae_loaded_from=vae_loaded_from,
                        catvton_attn_source=catvton_attn_source,
                        warm_started_from=warm_started_from,
                    )
                    saved_checkpoints.append(str(ckpt_dir))

                if global_step >= cfg.max_train_steps:
                    break

    final_size_mb = 0.0
    final_val_exported_count = 0
    if accelerator.is_main_process:
        unwrapped_final = accelerator.unwrap_model(unet)
        final_size_mb = _export_unet_lora_safetensors(
            unwrapped_final,
            export_lora_path,
            cfg,
            vae_loaded_from=vae_loaded_from,
            catvton_attn_source=catvton_attn_source,
            step_num=global_step,
            warm_started_from=warm_started_from,
        )
        # Always generate full val_predictions on ALL TryVibe val pairs (e.g. all 8 pairs!) when
        # --export-val-predictions-dir is set OR periodic validation is enabled!
        if cfg.export_val_predictions_dir or cfg.val_every_steps > 0:
            final_grid_p, final_val_exported_count = run_validation_inference(
                global_step,
                val_grid_dir,
                val_pred_dir,
                all_val=True,
                grid_filename=f"final_step_{global_step:06d}.png",
            )
            saved_grids.append(str(final_grid_p))

    peak_vram_mb = (
        int(torch.cuda.max_memory_allocated() // (1024 * 1024))
        if accelerator.device.type == "cuda"
        else 0
    )
    elapsed_sec = round(time.perf_counter() - started, 2)

    run_summary = {
        "status": "TRAINED_AND_EXPORTED",
        "preset": cfg.preset,
        "resolution": f"{cfg.width}x{cfg.height}",
        "train_records": len(train_records),
        "val_records": len(val_records),
        "weighted_sampler_active": use_weighted_sampler,
        "weighted_sampler_mode": sampler_mode,
        "category_sampling": category_sampling_summary,
        "trainable_param_count": trainable_param_count,
        "lora_r": cfg.lora_r,
        "lora_alpha": cfg.lora_alpha,
        "global_step": global_step,
        "resumed_from": resumed_from,
        "warm_started_from": warm_started_from or None,
        "loss_config": {
            "use_mask_weighted_loss": cfg.use_mask_weighted_loss,
            "mask_loss_weight": cfg.mask_loss_weight,
            "context_loss_weight": cfg.context_loss_weight,
            "garment_loss_weight": cfg.garment_loss_weight,
            "snr_gamma": cfg.snr_gamma,
        },
        "initial_loss": round(float(initial_loss or 0.0), 6),
        "final_loss": round(last_loss, 6),
        "ema_loss": round(float(ema_loss or 0.0), 6),
        "loss_curve": loss_curve,
        "vae_model": vae_loaded_from,
        "concat_dim": concat_dim,
        "catvton_attn_base": catvton_attn_source,
        "catvton_ckpt_tensors_loaded": catvton_loaded_tensors,
        "catvton_ckpt_blocks_loaded": catvton_loaded_blocks,
        "used_8bit_adam": used_8bit,
        "peak_vram_alloc_mb": peak_vram_mb,
        "training_seconds": elapsed_sec,
        "export_lora_path": str(export_lora_path),
        "export_lora_size_mb": final_size_mb,
        "checkpoints_saved": saved_checkpoints,
        "val_grids_saved": saved_grids,
        "val_predictions_dir": str(val_pred_dir),
        "val_predictions_exported": final_val_exported_count,
    }
    if accelerator.is_main_process:
        summary_path = output_dir / "train-summary.json"
        summary_path.write_text(json.dumps(run_summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return run_summary


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Train CatVTON Self-Attention LoRA (SD 1.5 Inpainting, Zero CLIP, Zero ReferenceNet) for TryVibe."
    )
    parser.add_argument(
        "--preset",
        choices=sorted(PRESETS.keys()),
        default="colab-t4",
        help="Hardware preset: local-4gb (RTX 3050 Ti 4GB offline r=4 fp16), colab-t4 (T4 16GB r=16 fp16), colab-t4-512 (512x680), colab-t4-576 (576x768 high-detail worker-aligned), or rtx4090 (24GB r=32 bf16).",
    )
    parser.add_argument("--dataset-dir", type=Path, default=None, help="Prepared Zero-PII VTON dataset directory.")
    parser.add_argument("--output-dir", type=Path, default=None, help="Intermediate checkpoints & val grids dir (default: .project-data/vton-train/catvton-lora-runs).")
    parser.add_argument("--export-lora-path", type=Path, default=DEFAULT_EXPORT_LORA_PATH, help="Final single-file .safetensors export path.")
    parser.add_argument("--base-model", type=str, default=DEFAULT_BASE_MODEL, help="SD 1.5 Inpainting HuggingFace ID or local dir.")
    parser.add_argument(
        "--vae-model",
        type=str,
        default=DEFAULT_VAE_MODEL,
        help="Official CatVTON VAE HuggingFace ID or local dir (default: stabilityai/sd-vae-ft-mse; pass '' for base VAE).",
    )
    parser.add_argument(
        "--catvton-ckpt",
        type=str,
        default="",
        help="Optional explicit local path (file or dir) to pretrained CatVTON self-attention checkpoint (overrides --catvton-attn-repo).",
    )
    parser.add_argument(
        "--catvton-attn-repo",
        type=str,
        default=DEFAULT_CATVTON_ATTN_REPO,
        help="HuggingFace repo ID for official pretrained CatVTON self-attention weights loaded BEFORE PEFT LoRA (default: zhengchong/CatVTON; pass '' to disable).",
    )
    parser.add_argument(
        "--catvton-attn-path",
        type=str,
        default=DEFAULT_CATVTON_ATTN_PATH,
        help="Filename inside --catvton-attn-repo (default: mix-48k-1024/attention/model.safetensors).",
    )
    parser.add_argument(
        "--concat-dim",
        type=int,
        choices=(-2, -1),
        default=-2,
        help="Spatial concat axis: -2 (vertical height, matches official CatVTON & worker) or -1 (horizontal width).",
    )
    parser.add_argument("--width", type=int, default=None, help="Override person/garment width (768, 576, 512, or 384).")
    parser.add_argument("--height", type=int, default=None, help="Override person/garment height (1024, 768, 680, or 512).")
    parser.add_argument("--lora-r", type=int, default=None, help="Override LoRA rank (4 for local-4gb, 16 for T4, 32 for 4090).")
    parser.add_argument("--lora-alpha", type=int, default=None, help="Override LoRA alpha (default: preset alpha).")
    parser.add_argument("--lora-dropout", type=float, default=0.05, help="LoRA dropout (default: 0.05).")
    parser.add_argument("--batch-size", type=int, default=None, help="Override per-GPU batch size.")
    parser.add_argument("--grad-accum", type=int, default=None, help="Override gradient accumulation steps.")
    parser.add_argument("--max-train-steps", type=int, default=None, help="Total optimizer steps (default: 4000 for cloud, 160 for local-4gb).")
    parser.add_argument("--warmup-steps", type=int, default=None, help="Override LR warmup steps (default: 200 for cloud, 20 for local-4gb).")
    parser.add_argument("--lr", type=float, default=None, help="Peak learning rate (default: 1e-4 for cloud, 3e-5 for local-4gb).")
    parser.add_argument("--mask-dilation-min", type=int, default=12, help="Min anti-ghosting mask dilation px (default: 12).")
    parser.add_argument("--mask-dilation-max", type=int, default=32, help="Max anti-ghosting mask dilation px (default: 32).")
    parser.add_argument("--box-dropout-prob", type=float, default=0.30, help="Bounding-box mask dropout probability (default: 0.30).")
    parser.add_argument(
        "--use-mask-weighted-loss",
        dest="use_mask_weighted_loss",
        action="store_true",
        default=True,
        help="Focus CatVTON diffusion MSE loss on masked person garment region vs unmasked context and garment half (default: enabled).",
    )
    parser.add_argument(
        "--no-mask-weighted-loss",
        dest="use_mask_weighted_loss",
        action="store_false",
        help="Disable spatial mask-weighted loss and use uniform MSE across both person and garment halves.",
    )
    parser.add_argument("--mask-loss-weight", type=float, default=1.0, help="Spatial loss weight inside masked person garment zone (default: 1.0).")
    parser.add_argument("--context-loss-weight", type=float, default=0.15, help="Spatial loss weight on unmasked person context (default: 0.15).")
    parser.add_argument("--garment-loss-weight", type=float, default=0.05, help="Spatial loss weight on reference garment half (default: 0.05).")
    parser.add_argument("--snr-gamma", type=float, default=5.0, help="Min-SNR-gamma timestep loss weighting (default: 5.0; set 0 to disable).")
    parser.add_argument(
        "--category-balance",
        dest="category_balance",
        action="store_true",
        default=True,
        help="Combine sampling_weight with inverse-sqrt category frequency balancing across UPPER/LOWER/OVERALL/OUTERWEAR/AO_DAI (default: enabled).",
    )
    parser.add_argument(
        "--no-category-balance",
        dest="category_balance",
        action="store_false",
        help="Disable inverse-sqrt category balancing and rely solely on raw metadata sampling_weight.",
    )
    parser.add_argument("--val-every-steps", type=int, default=None, help="Save validation comparison grid every N steps (default: 500 for cloud, 0 for local-4gb).")
    parser.add_argument("--val-guidance-scale", type=float, default=2.5, help="Classifier-Free Guidance scale for validation inference (default: 2.5, matches laptop worker).")
    parser.add_argument("--val-num-steps", type=int, default=25, help="Deterministic DDIM (eta=0.0) steps for validation inference (default: 25).")
    parser.add_argument("--save-every-steps", type=int, default=None, help="Save compact resumable checkpoint + portable LoRA every N steps (default: 1000 for cloud, 0 for local-4gb).")
    parser.add_argument(
        "--resume-from-checkpoint",
        type=str,
        default="",
        help="Resume training from a `checkpoint-XXXXXX` dir, `'latest'` (auto-detect inside --output-dir), or a `.safetensors` warm-start file.",
    )
    parser.add_argument(
        "--export-val-predictions-dir",
        type=Path,
        default=None,
        help="Directory where full validation predictions on ALL TryVibe val pairs are exported at end of training for evaluate_vton_metrics.py (default: <output-dir>/val_predictions).",
    )
    parser.add_argument("--no-8bit-adam", action="store_true", help="Disable 8-bit AdamW and use standard AdamW.")
    parser.add_argument(
        "--local-files-only",
        action="store_true",
        help="Enforce 100%% offline local model loading (automatically enabled for --preset local-4gb).",
    )
    parser.add_argument("--seed", type=int, default=42, help="Random seed.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate config, Zero-PII manifest, LoRA target modules, anti-ghosting augmentation & VRAM budget without torch.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        pii_self_test = run_zero_pii_self_test()

        dataset_dir = args.dataset_dir
        if dataset_dir is None:
            if args.dry_run and DEFAULT_DRY_RUN_DATASET_DIR.exists():
                dataset_dir = DEFAULT_DRY_RUN_DATASET_DIR
            elif DEFAULT_DATASET_DIR.exists():
                dataset_dir = DEFAULT_DATASET_DIR
            else:
                dataset_dir = DEFAULT_DRY_RUN_DATASET_DIR if args.dry_run else DEFAULT_DATASET_DIR

        explicit_output_dir = args.output_dir is not None
        output_dir = args.output_dir or DEFAULT_OUTPUT_DIR

        assert_path_zero_pii(dataset_dir, context="dataset_dir")
        assert_path_zero_pii(output_dir, context="output_dir")
        assert_path_zero_pii(args.export_lora_path, context="export_lora_path")
        ensure_d_drive_safe_output(output_dir)
        ensure_d_drive_safe_output(args.export_lora_path)

        if args.export_val_predictions_dir is not None:
            assert_path_zero_pii(args.export_val_predictions_dir, context="export_val_predictions_dir")
            ensure_d_drive_safe_output(args.export_val_predictions_dir)
        if args.resume_from_checkpoint and args.resume_from_checkpoint.strip().lower() != "latest":
            assert_path_zero_pii(args.resume_from_checkpoint, context="resume_from_checkpoint")

        p = PRESETS[args.preset]
        resolved_base_model = args.base_model
        resolved_vae_model = args.vae_model
        resolved_catvton_ckpt = args.catvton_ckpt
        local_only = bool(args.local_files_only or p.get("local_files_only", False))

        if args.preset == "local-4gb":
            if resolved_base_model == DEFAULT_BASE_MODEL and DEFAULT_LOCAL_SD15_DIR.is_dir():
                resolved_base_model = str(DEFAULT_LOCAL_SD15_DIR)
            if resolved_vae_model == DEFAULT_VAE_MODEL and DEFAULT_LOCAL_VAE_DIR.is_dir():
                resolved_vae_model = str(DEFAULT_LOCAL_VAE_DIR)
            if not resolved_catvton_ckpt and DEFAULT_LOCAL_CATVTON_CKPT.is_file():
                resolved_catvton_ckpt = str(DEFAULT_LOCAL_CATVTON_CKPT)

        cfg = CatVTONLoRAConfig(
            preset=args.preset,
            base_model=resolved_base_model,
            vae_model=resolved_vae_model,
            catvton_ckpt=resolved_catvton_ckpt,
            catvton_attn_repo=args.catvton_attn_repo,
            catvton_attn_path=args.catvton_attn_path,
            concat_dim=args.concat_dim,
            width=args.width or int(p["width"]),
            height=args.height or int(p["height"]),
            lora_r=args.lora_r or int(p["lora_r"]),
            lora_alpha=args.lora_alpha or int(p["lora_alpha"]),
            lora_dropout=args.lora_dropout,
            mixed_precision=str(p["mixed_precision"]),
            batch_size=args.batch_size or int(p["batch_size"]),
            grad_accum=args.grad_accum or int(p["grad_accum"]),
            max_train_steps=args.max_train_steps if args.max_train_steps is not None else int(p.get("max_train_steps", 4000)),
            learning_rate=args.lr if args.lr is not None else float(p.get("learning_rate", 1e-4)),
            warmup_steps=args.warmup_steps if args.warmup_steps is not None else int(p.get("warmup_steps", 200)),
            gradient_checkpointing=bool(p["gradient_checkpointing"]),
            use_8bit_adam=False if args.no_8bit_adam else bool(p.get("use_8bit_adam", True)),
            preencode_latents=bool(p.get("preencode_latents", False)),
            local_files_only=local_only,
            use_mask_weighted_loss=bool(args.use_mask_weighted_loss),
            mask_loss_weight=float(args.mask_loss_weight),
            context_loss_weight=float(args.context_loss_weight),
            garment_loss_weight=float(args.garment_loss_weight),
            snr_gamma=float(args.snr_gamma),
            category_balance=bool(args.category_balance),
            mask_dilation_min=args.mask_dilation_min,
            mask_dilation_max=args.mask_dilation_max,
            box_dropout_prob=args.box_dropout_prob,
            val_every_steps=args.val_every_steps if args.val_every_steps is not None else int(p.get("val_every_steps", 500)),
            val_guidance_scale=float(args.val_guidance_scale),
            val_num_steps=int(args.val_num_steps),
            save_every_steps=args.save_every_steps if args.save_every_steps is not None else int(p.get("save_every_steps", 1000)),
            resume_from_checkpoint=args.resume_from_checkpoint,
            export_val_predictions_dir=str(args.export_val_predictions_dir) if args.export_val_predictions_dir else "",
            seed=args.seed,
        )

        if cfg.width % 8 != 0 or cfg.height % 8 != 0:
            raise ValueError(f"Resolution {cfg.width}x{cfg.height} must be divisible by 8.")
        if not (0 <= cfg.mask_dilation_min <= cfg.mask_dilation_max):
            raise ValueError("Invalid mask dilation bounds.")
        if not (0.0 <= cfg.box_dropout_prob <= 1.0):
            raise ValueError("box_dropout_prob must be in [0, 1].")
        if cfg.val_num_steps < 1:
            raise ValueError("--val-num-steps must be >= 1.")
        if cfg.mask_loss_weight <= 0.0:
            raise ValueError("--mask-loss-weight must be > 0.")
        if cfg.context_loss_weight < 0.0 or cfg.garment_loss_weight < 0.0:
            raise ValueError("--context-loss-weight and --garment-loss-weight must be >= 0.")
        if cfg.snr_gamma < 0.0:
            raise ValueError("--snr-gamma must be >= 0.")

        manifest_check = inspect_zero_pii_manifest(dataset_dir)
        budget = estimate_catvton_lora_vram_and_size(cfg)

        if args.dry_run:
            # Exercise real anti-ghosting mask augmentation math (12-32px dilation + 30% box dropout)
            rng = random.Random(cfg.seed)
            test_mask = np.zeros((cfg.height, cfg.width), dtype=np.uint8)
            cv2.ellipse(
                test_mask,
                (cfg.width // 2, int(cfg.height * 0.42)),
                (int(cfg.width * 0.22), int(cfg.height * 0.20)),
                0,
                0,
                360,
                255,
                -1,
            )
            box_hits = 0
            trials = 20
            for _ in range(trials):
                aug_m, info = apply_anti_ghosting_mask_augmentation(
                    test_mask,
                    dilation_min=cfg.mask_dilation_min,
                    dilation_max=cfg.mask_dilation_max,
                    box_dropout_prob=cfg.box_dropout_prob,
                    rng=rng,
                )
                assert aug_m.shape == (cfg.height, cfg.width)
                assert np.count_nonzero(aug_m >= 127) >= np.count_nonzero(test_mask >= 127)
                if info["mode"] == "box_dropout":
                    box_hits += 1

            _, catvton_base_label = _resolve_catvton_attn_checkpoint(cfg, allow_download=False)
            report = {
                "status": "PASS",
                "mode": "dry_run",
                "generated_at": datetime.now(timezone.utc).isoformat(),
                "zero_pii_self_test": pii_self_test,
                "config": asdict(cfg),
                "catvton_attn_base_resolved": catvton_base_label,
                "lora_target_modules": CATVTON_LORA_TARGET_MODULES,
                "lora_target_regex": CATVTON_LORA_TARGET_REGEX,
                "zero_pii_manifest_check": manifest_check,
                "anti_ghosting_smoke_test": {
                    "trials": trials,
                    "dilation_range_px": [cfg.mask_dilation_min, cfg.mask_dilation_max],
                    "configured_box_dropout_prob": cfg.box_dropout_prob,
                    "observed_box_dropout_hits": box_hits,
                    "status": "PASS",
                },
                "vram_and_artifact_estimate": budget,
                "export_target_path": str(args.export_lora_path),
                "torch_installed": importlib.util.find_spec("torch") is not None,
            }
            report_path = (
                (output_dir / "catvton-dry-run-report.json")
                if explicit_output_dir
                else (DEFAULT_VTON_TRAIN_ROOT / "catvton-dry-run-report.json")
            )
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            print(json.dumps(report, indent=2, ensure_ascii=False))
            return 0

        if not manifest_check.get("exists") or manifest_check.get("metadata_records", 0) == 0:
            raise RuntimeError(
                f"Dataset missing or empty at {dataset_dir}. Run prepare_tryvibe_vton_dataset.py first."
            )

        train_result = run_catvton_lora_training(cfg, dataset_dir, output_dir, args.export_lora_path)
        print(json.dumps(train_result, indent=2, ensure_ascii=False))
        return 0

    except ZeroPIIViolationError as exc:
        print(f"[ZERO-PII GATE ABORT] {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
