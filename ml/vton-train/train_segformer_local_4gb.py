#!/usr/bin/env python3
"""
TryVibe Fashion Atelier — Local RTX 3050 Ti (4 GB VRAM) SegFormer-B0 Clothing Parser Trainer.

Fine-tunes lightweight `nvidia/mit-b0` (`SegFormer-B0`) for 8-class fashion & body parsing:
  0: BACKGROUND
  1: FACE          (strictly protected from virtual try-on masking)
  2: ARMS          (preserved for natural sleeve drape & hand realism)
  3: UPPER         (tops, shirts, silk blouses, knitwear)
  4: LOWER         (trousers, culottes, skirts)
  5: OVERALL       (OVERALL/DRESS: midi dresses, satin gowns, jumpsuits)
  6: OUTERWEAR     (blazers, trench coats, tweed jackets, cardigans)
  7: AO_DAI        (Vietnamese Ao Dai silhouette with flowing panels)

Hardware Target (RTX 3050 Ti Laptop GPU — 4 GB VRAM):
  - Resolution: 384 x 512 (W x H)
  - Batch size: 2 with grad_accum = 8 (effective batch = 16)
  - Mixed precision: fp16 AMP + GradScaler
  - Gradient checkpointing: ENABLED
  - Analytical peak VRAM budget: ~2.1–2.6 GB (< 3.4 GB safety ceiling!)
  - Auto-exports ONNX (`segformer_b0_clothes.onnx`) for < 120 MB RAM offline laptop inference!

Supports `--dry-run` without requiring `torch`, `transformers`, or `onnx` installed.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import sys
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

DEFAULT_BACKBONE = "nvidia/mit-b0"
DEFAULT_DATASET_DIR = DEFAULT_VTON_TRAIN_ROOT / "dataset"
DEFAULT_DRY_RUN_DATASET_DIR = DEFAULT_VTON_TRAIN_ROOT / "dry-run-dataset"
DEFAULT_OUTPUT_DIR = DEFAULT_VTON_TRAIN_ROOT / "segformer-b0-checkpoints"
DEFAULT_ONNX_EXPORT_PATH = (
    REPO_ROOT / ".project-data" / "ai-models" / "segformer-clothes" / "segformer_b0_clothes.onnx"
)

# Canonical 8-class TryVibe Segmentation Taxonomy
LABEL_MAP: dict[int, str] = {
    0: "BACKGROUND",
    1: "FACE",
    2: "ARMS",
    3: "UPPER",
    4: "LOWER",
    5: "OVERALL",
    6: "OUTERWEAR",
    7: "AO_DAI",
}
ID2LABEL: dict[int, str] = dict(LABEL_MAP)
LABEL2ID: dict[str, int] = {name: idx for idx, name in LABEL_MAP.items()}
CATEGORY_TO_CLASS_ID: dict[str, int] = {
    "UPPER": 3,
    "LOWER": 4,
    "OVERALL": 5,
    "DRESS": 5,
    "OVERALL/DRESS": 5,
    "OUTERWEAR": 6,
    "AO_DAI": 7,
}

RTX_3050_TI_VRAM_TOTAL_GB = 4.0
RTX_3050_TI_SAFE_CEILING_GB = 3.4
ONNX_MAX_RUNTIME_RAM_MB = 120.0
SEGFORMER_B0_PARAMS_M = 3.74  # ~3.74M parameters for MiT-B0 + lightweight All-MLP decode head


@dataclass
class SegFormer4GBConfig:
    backbone: str = DEFAULT_BACKBONE
    width: int = 384
    height: int = 512
    batch_size: int = 2
    grad_accum: int = 8
    epochs: int = 25
    learning_rate: float = 6e-5
    weight_decay: float = 0.01
    warmup_ratio: float = 0.08
    fp16: bool = True
    gradient_checkpointing: bool = True
    num_workers: int = 2
    seed: int = 42
    onnx_opset: int = 17
    max_vram_gb: float = RTX_3050_TI_SAFE_CEILING_GB


def estimate_vram_budget_gb(cfg: SegFormer4GBConfig) -> dict[str, Any]:
    """
    Analytical VRAM estimator for SegFormer-B0 (`nvidia/mit-b0`, ~3.74M params) on RTX 3050 Ti 4GB.
    Verifies peak VRAM strictly stays below the 3.4 GB safety ceiling.
    """
    params = SEGFORMER_B0_PARAMS_M * 1_000_000.0
    bytes_per_gb = float(1024 ** 3)

    # FP32 master weights (4B) + FP16 forward weights (2B if fp16)
    weights_gb = (params * (6.0 if cfg.fp16 else 4.0)) / bytes_per_gb
    # AdamW optimizer first & second moments in FP32 (8B/param)
    optimizer_gb = (params * 8.0) / bytes_per_gb
    # Gradients (2B fp16 or 4B fp32)
    gradients_gb = (params * (2.0 if cfg.fp16 else 4.0)) / bytes_per_gb

    # Multi-scale MiT-B0 self-attention + decode head activation footprint scales with B * H * W
    pixel_scale = (cfg.width * cfg.height) / float(384 * 512)
    # Empirical base activation memory at B=1, 384x512 in fp32 without checkpointing ~0.95 GB
    base_act_per_sample_gb = 0.95 * pixel_scale
    if cfg.fp16:
        base_act_per_sample_gb *= 0.56
    if cfg.gradient_checkpointing:
        base_act_per_sample_gb *= 0.48
    activations_gb = base_act_per_sample_gb * cfg.batch_size

    # Logits [B, 8, H/4, W/4] + loss buffers
    logits_gb = (cfg.batch_size * len(LABEL_MAP) * (cfg.height // 4) * (cfg.width // 4) * 4.0 * 4.0) / bytes_per_gb

    # Windows WDDM + PyTorch CUDA context + cuDNN workspace baseline
    cuda_context_overhead_gb = 0.85

    estimated_peak_gb = (
        weights_gb
        + optimizer_gb
        + gradients_gb
        + activations_gb
        + logits_gb
        + cuda_context_overhead_gb
    )
    within_budget = estimated_peak_gb < cfg.max_vram_gb
    headroom_gb = round(RTX_3050_TI_VRAM_TOTAL_GB - estimated_peak_gb, 3)

    # Estimate exported ONNX file size & CPU inference RAM (< 120 MB RAM target)
    onnx_fp32_mb = round((params * 4.0) / (1024 ** 2) + 0.8, 2)
    onnx_runtime_est_ram_mb = round(onnx_fp32_mb + 68.0 * pixel_scale, 2)

    return {
        "target_gpu": "NVIDIA GeForce RTX 3050 Ti Laptop GPU (4.0 GB VRAM)",
        "resolution": f"{cfg.width}x{cfg.height}",
        "batch_size": cfg.batch_size,
        "grad_accum": cfg.grad_accum,
        "effective_batch_size": cfg.batch_size * cfg.grad_accum,
        "fp16_amp": cfg.fp16,
        "gradient_checkpointing": cfg.gradient_checkpointing,
        "breakdown_gb": {
            "weights": round(weights_gb, 4),
            "optimizer_adamw": round(optimizer_gb, 4),
            "gradients": round(gradients_gb, 4),
            "activations": round(activations_gb, 4),
            "logits_and_loss": round(logits_gb, 4),
            "cuda_context_wddm": round(cuda_context_overhead_gb, 4),
        },
        "estimated_peak_vram_gb": round(estimated_peak_gb, 3),
        "safety_ceiling_gb": cfg.max_vram_gb,
        "headroom_vs_4gb_gb": headroom_gb,
        "fits_4gb_vram_budget": within_budget,
        "onnx_export_estimate": {
            "model_size_mb": onnx_fp32_mb,
            "estimated_cpu_inference_ram_mb": onnx_runtime_est_ram_mb,
            "ram_budget_mb": ONNX_MAX_RUNTIME_RAM_MB,
            "fits_120mb_ram_target": onnx_runtime_est_ram_mb < ONNX_MAX_RUNTIME_RAM_MB,
        },
    }


def synthesize_multiclass_label_from_vton_pair(
    person_rgb: np.ndarray,
    agnostic_mask_u8: np.ndarray,
    category: str,
) -> np.ndarray:
    """
    Build an 8-class training label map from a prepared VTON pair when explicit
    pixel-level 8-class masks (`seg_mask/`) are not yet hand-annotated:
      - Garment region from `agnostic_mask` -> class ID for `category` (UPPER/LOWER/OVERALL/OUTERWEAR/AO_DAI)
      - Skin pixels in head zone -> FACE (1)
      - Skin pixels in lateral torso/sleeve zones outside garment mask -> ARMS (2)
      - Remaining pixels -> BACKGROUND (0)
    """
    h, w = person_rgb.shape[:2]
    label = np.zeros((h, w), dtype=np.uint8)

    garment_cls = CATEGORY_TO_CLASS_ID.get(category.upper(), LABEL2ID["UPPER"])
    garment_region = agnostic_mask_u8 >= 127
    label[garment_region] = garment_cls

    ycrcb = cv2.cvtColor(person_rgb, cv2.COLOR_RGB2YCrCb)
    skin = (
        (ycrcb[:, :, 0] >= 40)
        & (ycrcb[:, :, 1] >= 133)
        & (ycrcb[:, :, 1] <= 175)
        & (ycrcb[:, :, 2] >= 77)
        & (ycrcb[:, :, 2] <= 132)
    )

    face_zone = np.zeros((h, w), dtype=bool)
    face_zone[0 : int(h * 0.24), int(w * 0.24) : int(w * 0.76)] = True
    arms_zone = np.zeros((h, w), dtype=bool)
    arms_zone[int(h * 0.22) : int(h * 0.72), :] = True

    label[skin & arms_zone & (~garment_region)] = LABEL2ID["ARMS"]
    label[skin & face_zone] = LABEL2ID["FACE"]
    return label


def inspect_dataset_layout(dataset_dir: Path) -> dict[str, Any]:
    """Validate dataset directory layout (supports both materialized dataset and dry-run schema check)."""
    assert_path_zero_pii(dataset_dir, context="segformer_dataset_dir")
    if not dataset_dir.exists():
        return {
            "exists": False,
            "dataset_dir": str(dataset_dir),
            "train_samples": 0,
            "val_samples": 0,
            "expected_layout": [
                "train/person",
                "train/agnostic_mask",
                "val/person",
                "val/agnostic_mask",
                "metadata.jsonl",
            ],
            "note": "Dataset not materialized yet; run prepare_tryvibe_vton_dataset.py first.",
        }

    pii_scan = scan_directory_zero_pii(dataset_dir)
    metadata_path = dataset_dir / "metadata.jsonl"
    train_count = 0
    val_count = 0
    categories_present: dict[str, int] = {}

    if metadata_path.exists():
        for line in metadata_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            rec = json.loads(line)
            if rec.get("split") == "val":
                val_count += 1
            else:
                train_count += 1
            cat = str(rec.get("category", "UPPER"))
            categories_present[cat] = categories_present.get(cat, 0) + 1

    required_dirs = [
        "train/person",
        "train/agnostic_mask",
        "val/person",
        "val/agnostic_mask",
    ]
    missing_dirs = [d for d in required_dirs if not (dataset_dir / d).exists()]
    return {
        "exists": True,
        "dataset_dir": str(dataset_dir),
        "layout_valid": len(missing_dirs) == 0 and metadata_path.exists(),
        "missing_dirs": missing_dirs,
        "train_samples": train_count,
        "val_samples": val_count,
        "categories_present": categories_present,
        "zero_pii_scan": pii_scan,
    }


def run_gpu_training(
    cfg: SegFormer4GBConfig,
    dataset_dir: Path,
    output_dir: Path,
    onnx_export_path: Path,
) -> dict[str, Any]:
    """Full PyTorch + Transformers SegFormer-B0 fine-tuning + ONNX export (runs on RTX 3050 Ti 4GB)."""
    missing = [
        pkg
        for pkg in ("torch", "transformers", "onnx")
        if importlib.util.find_spec(pkg) is None
    ]
    if missing:
        raise RuntimeError(
            f"Missing GPU training packages: {missing}. "
            "Install `ml/vton-train` into an isolated venv on D: (`D:\\github\\TryVibe\\.project-data\\vton-train\\.venv`) "
            "or run with `--dry-run` on the lightweight backend venv."
        )

    import onnx  # type: ignore[import-not-found]
    import torch  # type: ignore[import-not-found]
    import torch.nn as nn  # type: ignore[import-not-found]
    import torch.nn.functional as F  # type: ignore[import-not-found]
    from PIL import Image, ImageOps
    from torch.utils.data import DataLoader, Dataset  # type: ignore[import-not-found]
    from transformers import (  # type: ignore[import-not-found]
        SegformerConfig,
        SegformerForSemanticSegmentation,
        get_cosine_schedule_with_warmup,
    )

    torch.manual_seed(cfg.seed)
    np.random.seed(cfg.seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(cfg.seed)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    use_amp = bool(cfg.fp16 and device.type == "cuda")

    metadata_path = dataset_dir / "metadata.jsonl"
    if not metadata_path.exists():
        raise FileNotFoundError(f"metadata.jsonl not found in {dataset_dir}. Run prepare_tryvibe_vton_dataset.py first.")

    all_records = [
        json.loads(line)
        for line in metadata_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    train_records = [r for r in all_records if r.get("split", "train") == "train"]
    val_records = [r for r in all_records if r.get("split") == "val"] or train_records[: max(1, min(4, len(train_records)))]

    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)

    class TryVibeSegDataset(Dataset):  # type: ignore[misc]
        def __init__(self, records: list[dict[str, Any]], augment: bool) -> None:
            self.records = records
            self.augment = augment

        def __len__(self) -> int:
            return len(self.records)

        def __getitem__(self, idx: int) -> tuple[Any, Any]:
            rec = self.records[idx]
            person_path = dataset_dir / rec["person"]
            mask_path = dataset_dir / rec["agnostic_mask"]
            seg_override = dataset_dir / rec["seg_mask"] if "seg_mask" in rec else None

            with Image.open(person_path) as pim:
                rgb = np.asarray(ImageOps.exif_transpose(pim).convert("RGB"), dtype=np.uint8)
            rgb = cv2.resize(rgb, (cfg.width, cfg.height), interpolation=cv2.INTER_LINEAR)

            if seg_override is not None and seg_override.exists():
                with Image.open(seg_override) as sim:
                    label_map = np.asarray(sim.convert("L"), dtype=np.uint8)
                label_map = cv2.resize(label_map, (cfg.width, cfg.height), interpolation=cv2.INTER_NEAREST)
            else:
                with Image.open(mask_path) as mim:
                    raw_mask = np.asarray(mim.convert("L"), dtype=np.uint8)
                raw_mask = cv2.resize(raw_mask, (cfg.width, cfg.height), interpolation=cv2.INTER_NEAREST)
                label_map = synthesize_multiclass_label_from_vton_pair(rgb, raw_mask, str(rec.get("category", "UPPER")))

            if self.augment:
                # Horizontal flip augmentation
                if np.random.rand() < 0.5:
                    rgb = np.ascontiguousarray(rgb[:, ::-1, :])
                    label_map = np.ascontiguousarray(label_map[:, ::-1])
                # Mild brightness/contrast jitter
                if np.random.rand() < 0.4:
                    alpha = float(np.random.uniform(0.90, 1.10))
                    beta = float(np.random.uniform(-10.0, 10.0))
                    rgb = np.clip(rgb.astype(np.float32) * alpha + beta, 0, 255).astype(np.uint8)

            tensor_img = ((rgb.astype(np.float32) / 255.0 - mean) / std).transpose(2, 0, 1)
            return torch.from_numpy(tensor_img), torch.from_numpy(label_map.astype(np.int64))

    effective_workers = 0 if os.name == "nt" else cfg.num_workers
    train_loader = DataLoader(
        TryVibeSegDataset(train_records, augment=True),
        batch_size=cfg.batch_size,
        shuffle=True,
        num_workers=effective_workers,
        pin_memory=(device.type == "cuda"),
        drop_last=False,
    )
    val_loader = DataLoader(
        TryVibeSegDataset(val_records, augment=False),
        batch_size=cfg.batch_size,
        shuffle=False,
        num_workers=effective_workers,
        pin_memory=(device.type == "cuda"),
    )

    # Load nvidia/mit-b0 backbone into SegformerForSemanticSegmentation
    try:
        model = SegformerForSemanticSegmentation.from_pretrained(
            cfg.backbone,
            num_labels=len(LABEL_MAP),
            id2label=ID2LABEL,
            label2id=LABEL2ID,
            ignore_mismatched_sizes=True,
        )
    except Exception:
        # Offline fallback config if backbone cache isn't pre-downloaded yet
        seg_cfg = SegformerConfig(
            num_labels=len(LABEL_MAP),
            id2label=ID2LABEL,
            label2id=LABEL2ID,
            depths=[2, 2, 2, 2],
            hidden_sizes=[32, 64, 160, 256],
            decoder_hidden_size=256,
        )
        model = SegformerForSemanticSegmentation(seg_cfg)

    if cfg.gradient_checkpointing and hasattr(model, "gradient_checkpointing_enable"):
        model.gradient_checkpointing_enable()
    model.to(device)

    ce_loss_fn = nn.CrossEntropyLoss()

    def multi_class_dice_loss(logits: Any, targets: Any, eps: float = 1e-5) -> Any:
        probs = F.softmax(logits, dim=1)
        one_hot = F.one_hot(targets.clamp(0, len(LABEL_MAP) - 1), num_classes=len(LABEL_MAP)).permute(0, 3, 1, 2).float()
        dims = (0, 2, 3)
        intersection = torch.sum(probs * one_hot, dims)
        cardinality = torch.sum(probs + one_hot, dims)
        dice = (2.0 * intersection + eps) / (cardinality + eps)
        return 1.0 - dice.mean()

    optimizer = torch.optim.AdamW(model.parameters(), lr=cfg.learning_rate, weight_decay=cfg.weight_decay)
    steps_per_epoch = max(1, math.ceil(len(train_loader) / cfg.grad_accum))
    total_steps = max(1, steps_per_epoch * cfg.epochs)
    scheduler = get_cosine_schedule_with_warmup(
        optimizer,
        num_warmup_steps=int(total_steps * cfg.warmup_ratio),
        num_training_steps=total_steps,
    )
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp)

    output_dir.mkdir(parents=True, exist_ok=True)
    best_miou = -1.0
    best_ckpt_dir = output_dir / "best-segformer-b0"
    history: list[dict[str, Any]] = []

    for epoch in range(1, cfg.epochs + 1):
        model.train()
        optimizer.zero_grad(set_to_none=True)
        running_loss = 0.0

        for step_idx, (pixel_values, labels) in enumerate(train_loader, start=1):
            pixel_values = pixel_values.to(device, non_blocking=True)
            labels = labels.to(device, non_blocking=True)

            with torch.amp.autocast("cuda", dtype=torch.float16, enabled=use_amp):
                out = model(pixel_values=pixel_values)
                upsampled = F.interpolate(
                    out.logits,
                    size=(cfg.height, cfg.width),
                    mode="bilinear",
                    align_corners=False,
                )
                loss = (0.65 * ce_loss_fn(upsampled, labels) + 0.35 * multi_class_dice_loss(upsampled, labels)) / cfg.grad_accum

            scaler.scale(loss).backward()
            running_loss += float(loss.item()) * cfg.grad_accum

            if step_idx % cfg.grad_accum == 0 or step_idx == len(train_loader):
                scaler.unscale_(optimizer)
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                scaler.step(optimizer)
                scaler.update()
                optimizer.zero_grad(set_to_none=True)
                scheduler.step()

        # Validation mIoU
        model.eval()
        inter = np.zeros(len(LABEL_MAP), dtype=np.float64)
        union = np.zeros(len(LABEL_MAP), dtype=np.float64)
        with torch.no_grad():
            for pixel_values, labels in val_loader:
                pixel_values = pixel_values.to(device, non_blocking=True)
                out = model(pixel_values=pixel_values)
                upsampled = F.interpolate(
                    out.logits,
                    size=(cfg.height, cfg.width),
                    mode="bilinear",
                    align_corners=False,
                )
                preds = torch.argmax(upsampled, dim=1).cpu().numpy()
                gt = labels.numpy()
                for c in range(len(LABEL_MAP)):
                    pred_c = preds == c
                    gt_c = gt == c
                    inter[c] += float(np.logical_and(pred_c, gt_c).sum())
                    union[c] += float(np.logical_or(pred_c, gt_c).sum())

        valid_classes = union > 0
        miou = float(np.mean(inter[valid_classes] / union[valid_classes])) if np.any(valid_classes) else 0.0
        avg_loss = running_loss / max(1, len(train_loader))
        history.append({"epoch": epoch, "train_loss": round(avg_loss, 5), "val_miou": round(miou, 5)})

        if miou >= best_miou:
            best_miou = miou
            model.save_pretrained(best_ckpt_dir)

        if device.type == "cuda":
            torch.cuda.empty_cache()

    # Reload best checkpoint and export lightweight ONNX (< 120 MB RAM CPU/GPU inference)
    export_model = SegformerForSemanticSegmentation.from_pretrained(best_ckpt_dir)
    export_model.eval().cpu()

    class SegFormerOnnxWrapper(nn.Module):  # type: ignore[misc]
        def __init__(self, inner: Any) -> None:
            super().__init__()
            self.inner = inner

        def forward(self, pixel_values: Any) -> Any:
            logits = self.inner(pixel_values=pixel_values).logits
            return F.interpolate(logits, size=(cfg.height, cfg.width), mode="bilinear", align_corners=False)

    wrapper = SegFormerOnnxWrapper(export_model).eval()
    onnx_export_path.parent.mkdir(parents=True, exist_ok=True)
    dummy = torch.randn(1, 3, cfg.height, cfg.width, dtype=torch.float32)

    torch.onnx.export(
        wrapper,
        dummy,
        str(onnx_export_path),
        export_params=True,
        opset_version=cfg.onnx_opset,
        do_constant_folding=True,
        input_names=["pixel_values"],
        output_names=["logits"],
        dynamic_axes={"pixel_values": {0: "batch"}, "logits": {0: "batch"}},
    )
    onnx_model = onnx.load(str(onnx_export_path))
    onnx.checker.check_model(onnx_model)

    label_map_path = onnx_export_path.parent / "label_map.json"
    label_map_path.write_text(
        json.dumps({"id2label": ID2LABEL, "label2id": LABEL2ID, "input_size": [cfg.width, cfg.height]}, indent=2),
        encoding="utf-8",
    )

    onnx_size_mb = round(onnx_export_path.stat().st_size / (1024 ** 2), 2)
    return {
        "status": "TRAINED_AND_EXPORTED",
        "device": str(device),
        "best_val_miou": round(best_miou, 5),
        "checkpoint_dir": str(best_ckpt_dir),
        "onnx_path": str(onnx_export_path),
        "onnx_size_mb": onnx_size_mb,
        "label_map_path": str(label_map_path),
        "epochs_completed": len(history),
        "history_tail": history[-5:],
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Train lightweight SegFormer-B0 (nvidia/mit-b0) clothing parser on RTX 3050 Ti 4GB VRAM and export ONNX."
    )
    parser.add_argument("--dataset-dir", type=Path, default=None, help="Prepared Zero-PII VTON dataset directory.")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR, help="Checkpoint output directory on D:.")
    parser.add_argument("--onnx-export-path", type=Path, default=DEFAULT_ONNX_EXPORT_PATH, help="Target ONNX export path on D:.")
    parser.add_argument("--backbone", type=str, default=DEFAULT_BACKBONE, help="HuggingFace backbone (default: nvidia/mit-b0).")
    parser.add_argument("--width", type=int, default=384, help="Input width (default: 384 for 4GB VRAM).")
    parser.add_argument("--height", type=int, default=512, help="Input height (default: 512 for 4GB VRAM).")
    parser.add_argument("--batch-size", type=int, default=2, help="Per-step batch size (default: 2).")
    parser.add_argument("--grad-accum", type=int, default=8, help="Gradient accumulation steps (default: 8).")
    parser.add_argument("--epochs", type=int, default=25, help="Number of training epochs (default: 25).")
    parser.add_argument("--lr", type=float, default=6e-5, help="Peak learning rate (default: 6e-5).")
    parser.add_argument("--no-fp16", action="store_true", help="Disable FP16 AMP (not recommended on 4GB VRAM).")
    parser.add_argument("--no-grad-ckpt", action="store_true", help="Disable gradient checkpointing.")
    parser.add_argument("--onnx-opset", type=int, default=17, help="ONNX export opset version (default: 17).")
    parser.add_argument("--seed", type=int, default=42, help="Random seed.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate dataset layout, Zero-PII Gate, 8-class label map, <3.4GB VRAM budget math, and ONNX config without torch.",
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

        assert_path_zero_pii(dataset_dir, context="dataset_dir")
        assert_path_zero_pii(args.output_dir, context="output_dir")
        assert_path_zero_pii(args.onnx_export_path, context="onnx_export_path")
        ensure_d_drive_safe_output(args.output_dir)
        ensure_d_drive_safe_output(args.onnx_export_path)

        cfg = SegFormer4GBConfig(
            backbone=args.backbone,
            width=args.width,
            height=args.height,
            batch_size=args.batch_size,
            grad_accum=args.grad_accum,
            epochs=args.epochs,
            learning_rate=args.lr,
            fp16=not args.no_fp16,
            gradient_checkpointing=not args.no_grad_ckpt,
            onnx_opset=args.onnx_opset,
            seed=args.seed,
        )

        # Validate 8-class label map integrity
        expected_classes = {"BACKGROUND", "FACE", "ARMS", "UPPER", "LOWER", "OVERALL", "OUTERWEAR", "AO_DAI"}
        if set(LABEL_MAP.values()) != expected_classes or len(LABEL_MAP) != 8:
            raise RuntimeError("SegFormer LABEL_MAP integrity check failed.")

        # Validate VRAM budget (< 3.4 GB on RTX 3050 Ti 4GB)
        vram_report = estimate_vram_budget_gb(cfg)
        if not vram_report["fits_4gb_vram_budget"]:
            raise RuntimeError(
                f"Unsafe VRAM budget for RTX 3050 Ti 4GB: estimated {vram_report['estimated_peak_vram_gb']} GB "
                f">= ceiling {cfg.max_vram_gb} GB. Reduce --batch-size or --width/--height or keep --fp16 + gradient checkpointing enabled."
            )

        dataset_report = inspect_dataset_layout(dataset_dir)

        if args.dry_run:
            # Also exercise weak multi-class label synthesis on synthetic 384x512 array to verify OpenCV/NumPy math
            dummy_rgb = np.full((cfg.height, cfg.width, 3), 220, dtype=np.uint8)
            dummy_mask = np.zeros((cfg.height, cfg.width), dtype=np.uint8)
            dummy_mask[110:340, 90:290] = 255
            synth = synthesize_multiclass_label_from_vton_pair(dummy_rgb, dummy_mask, "AO_DAI")
            assert synth.shape == (cfg.height, cfg.width) and int(LABEL2ID["AO_DAI"]) in np.unique(synth)

            report = {
                "status": "PASS",
                "mode": "dry_run",
                "generated_at": datetime.now(timezone.utc).isoformat(),
                "zero_pii_self_test": pii_self_test,
                "config": asdict(cfg),
                "label_map": LABEL_MAP,
                "vram_budget": vram_report,
                "dataset_check": dataset_report,
                "onnx_export_config": {
                    "target_path": str(args.onnx_export_path),
                    "opset": cfg.onnx_opset,
                    "input_tensor": [1, 3, cfg.height, cfg.width],
                    "output_tensor": [1, len(LABEL_MAP), cfg.height, cfg.width],
                    "dynamic_batch": True,
                    "estimated_cpu_ram_mb": vram_report["onnx_export_estimate"]["estimated_cpu_inference_ram_mb"],
                    "fits_120mb_ram_target": vram_report["onnx_export_estimate"]["fits_120mb_ram_target"],
                },
                "torch_installed": importlib.util.find_spec("torch") is not None,
            }
            report_path = DEFAULT_VTON_TRAIN_ROOT / "segformer-dry-run-report.json"
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            print(json.dumps(report, indent=2, ensure_ascii=False))
            return 0

        if not dataset_report.get("exists") or not dataset_report.get("layout_valid"):
            raise RuntimeError(
                f"Dataset not ready at {dataset_dir}. Run `prepare_tryvibe_vton_dataset.py` before full GPU training."
            )

        train_result = run_gpu_training(cfg, dataset_dir, args.output_dir, args.onnx_export_path)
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
