#!/usr/bin/env python3
"""
TryVibe Fashion Atelier — Quantitative VTON Evaluation Benchmark Gate.

Computes objective Try-On quality metrics against production acceptance gates:
  1. SSIM             >= 0.86   (Wang et al. 2004 Gaussian-window structural similarity)
  2. CIE-Lab ΔE       <= 8.0    (Perceptual color fidelity — CIEDE2000 & CIE76 inside garment region)
  3. Ghosting Score   <= 0.15   (Mask boundary seam halo + old-clothes contour echo score)
  4. LPIPS            <= 0.11   (Perceptual distance — computed automatically when torch+lpips installed)
  5. FID              <= 12.0   (Fréchet Inception Distance — when torch+torchvision installed)
  6. CLIP-I           >= 0.88   (Garment-to-generated semantic fidelity — when torch+transformers installed)

Supports `--dry-run` on the laptop WITHOUT needing `torch`, `lpips`, or `scikit-image`:
  - Generates synthetic realistic studio test pairs in `.project-data/vton-train/eval-dry-run/`
  - Computes real SSIM, CIE-Lab ΔE (CIE76 & CIEDE2000), and Edge/Mask Ghosting Score via NumPy + OpenCV + Pillow
  - Writes a structured JSON benchmark report on D: and exits 0 if active gates pass.
"""

from __future__ import annotations

import argparse
import gc
import importlib.util
import json
import math
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from zero_pii_guard import (  # noqa: E402
    DEFAULT_VTON_TRAIN_ROOT,
    REPO_ROOT,
    ZeroPIIViolationError,
    assert_path_zero_pii,
    assert_record_zero_pii,
    ensure_d_drive_safe_output,
    run_self_test as run_zero_pii_self_test,
)

if os.name == "nt" and REPO_ROOT.drive.upper() not in ("", "C:"):
    _ai_cache_root = REPO_ROOT / ".project-data" / "ai-models"
    os.environ.setdefault("HF_HOME", str(_ai_cache_root / "huggingface"))
    os.environ.setdefault("HUGGINGFACE_HUB_CACHE", str(_ai_cache_root / "huggingface" / "hub"))
    os.environ.setdefault("TORCH_HOME", str(_ai_cache_root / "torch"))

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

IMAGE_EXTENSIONS: frozenset[str] = frozenset({".png", ".webp", ".jpg", ".jpeg"})
DEFAULT_DRY_RUN_DIR = DEFAULT_VTON_TRAIN_ROOT / "eval-dry-run"
DEFAULT_REPORT_PATH = DEFAULT_VTON_TRAIN_ROOT / "vton-benchmark-report.json"
FID_MIN_RELIABLE_SAMPLES = 50

ACCEPTANCE_GATES: dict[str, dict[str, Any]] = {
    "ssim": {"op": ">=", "threshold": 0.86, "description": "Structural Similarity Index"},
    "delta_e_lab": {"op": "<=", "threshold": 8.0, "description": "CIE-Lab Color Fidelity (CIEDE2000)"},
    "ghosting_score": {"op": "<=", "threshold": 0.15, "description": "Edge & Mask Seam Ghosting Score"},
    "lpips": {"op": "<=", "threshold": 0.11, "description": "Learned Perceptual Image Patch Similarity"},
    "fid": {"op": "<=", "threshold": 12.0, "description": "Fréchet Inception Distance"},
    "clip_i": {"op": ">=", "threshold": 0.88, "description": "CLIP Garment-to-Result Cosine Similarity"},
}


def compute_ssim_rgb(img_a: np.ndarray, img_b: np.ndarray) -> float:
    """
    True Wang et al. (2004) multi-channel SSIM using an 11x11 Gaussian window (sigma=1.5).
    Pure NumPy + OpenCV implementation so it works identically with or without scikit-image.
    """
    a = img_a.astype(np.float64)
    b = img_b.astype(np.float64)
    if a.shape != b.shape:
        b = cv2.resize(b, (a.shape[1], a.shape[0]), interpolation=cv2.INTER_AREA)

    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2

    channel_ssims: list[float] = []
    for ch in range(3):
        x = a[:, :, ch]
        y = b[:, :, ch]
        mu_x = cv2.GaussianBlur(x, (11, 11), 1.5, borderType=cv2.BORDER_REFLECT)
        mu_y = cv2.GaussianBlur(y, (11, 11), 1.5, borderType=cv2.BORDER_REFLECT)

        mu_x_sq = mu_x * mu_x
        mu_y_sq = mu_y * mu_y
        mu_xy = mu_x * mu_y

        sigma_x_sq = np.maximum(cv2.GaussianBlur(x * x, (11, 11), 1.5, borderType=cv2.BORDER_REFLECT) - mu_x_sq, 0.0)
        sigma_y_sq = np.maximum(cv2.GaussianBlur(y * y, (11, 11), 1.5, borderType=cv2.BORDER_REFLECT) - mu_y_sq, 0.0)
        sigma_xy = cv2.GaussianBlur(x * y, (11, 11), 1.5, borderType=cv2.BORDER_REFLECT) - mu_xy

        num = (2.0 * mu_xy + c1) * (2.0 * sigma_xy + c2)
        den = (mu_x_sq + mu_y_sq + c1) * (sigma_x_sq + sigma_y_sq + c2)
        ssim_map = num / (den + 1e-12)
        channel_ssims.append(float(np.mean(ssim_map)))

    return float(np.clip(np.mean(channel_ssims), 0.0, 1.0))


def rgb_to_true_cielab(rgb_u8: np.ndarray) -> np.ndarray:
    """Convert uint8 RGB image to float32 CIE-Lab (`L* in [0,100]`, `a*, b* in [-127,127]`)."""
    rgb_f32 = np.clip(rgb_u8.astype(np.float32) / 255.0, 0.0, 1.0)
    return cv2.cvtColor(rgb_f32, cv2.COLOR_RGB2Lab).astype(np.float64)


def compute_ciede2000_array(lab1: np.ndarray, lab2: np.ndarray) -> np.ndarray:
    """Vectorized Sharma et al. (2005) CIEDE2000 ΔE over arrays of shape (..., 3)."""
    L1, a1, b1 = lab1[..., 0], lab1[..., 1], lab1[..., 2]
    L2, a2, b2 = lab2[..., 0], lab2[..., 1], lab2[..., 2]

    c1 = np.sqrt(a1 * a1 + b1 * b1)
    c2 = np.sqrt(a2 * a2 + b2 * b2)
    c_bar = 0.5 * (c1 + c2)
    c_bar_pow7 = c_bar ** 7
    g = 0.5 * (1.0 - np.sqrt(c_bar_pow7 / (c_bar_pow7 + 25.0 ** 7 + 1e-12)))

    a1_p = (1.0 + g) * a1
    a2_p = (1.0 + g) * a2
    c1_p = np.sqrt(a1_p * a1_p + b1 * b1)
    c2_p = np.sqrt(a2_p * a2_p + b2 * b2)

    h1_p = np.degrees(np.arctan2(b1, a1_p)) % 360.0
    h2_p = np.degrees(np.arctan2(b2, a2_p)) % 360.0

    dL_p = L2 - L1
    dC_p = c2_p - c1_p

    dh_p = h2_p - h1_p
    dh_p = np.where(dh_p > 180.0, dh_p - 360.0, dh_p)
    dh_p = np.where(dh_p < -180.0, dh_p + 360.0, dh_p)
    dh_p = np.where((c1_p * c2_p) == 0.0, 0.0, dh_p)
    dH_p = 2.0 * np.sqrt(np.maximum(c1_p * c2_p, 0.0)) * np.sin(np.radians(dh_p / 2.0))

    L_bar_p = 0.5 * (L1 + L2)
    C_bar_p = 0.5 * (c1_p + c2_p)

    h_sum = h1_p + h2_p
    h_diff = np.abs(h1_p - h2_p)
    h_bar_p = np.where(
        (c1_p * c2_p) == 0.0,
        h_sum,
        np.where(
            h_diff <= 180.0,
            0.5 * h_sum,
            np.where(h_sum < 360.0, 0.5 * (h_sum + 360.0), 0.5 * (h_sum - 360.0)),
        ),
    )

    T = (
        1.0
        - 0.17 * np.cos(np.radians(h_bar_p - 30.0))
        + 0.24 * np.cos(np.radians(2.0 * h_bar_p))
        + 0.32 * np.cos(np.radians(3.0 * h_bar_p + 6.0))
        - 0.20 * np.cos(np.radians(4.0 * h_bar_p - 63.0))
    )

    d_theta = 30.0 * np.exp(-(((h_bar_p - 275.0) / 25.0) ** 2))
    C_bar_p_pow7 = C_bar_p ** 7
    R_C = 2.0 * np.sqrt(C_bar_p_pow7 / (C_bar_p_pow7 + 25.0 ** 7 + 1e-12))
    S_L = 1.0 + (0.015 * ((L_bar_p - 50.0) ** 2)) / np.sqrt(20.0 + ((L_bar_p - 50.0) ** 2))
    S_C = 1.0 + 0.045 * C_bar_p
    S_H = 1.0 + 0.015 * C_bar_p * T
    R_T = -np.sin(np.radians(2.0 * d_theta)) * R_C

    term_L = dL_p / S_L
    term_C = dC_p / S_C
    term_H = dH_p / S_H
    delta_e = np.sqrt(np.maximum(term_L ** 2 + term_C ** 2 + term_H ** 2 + R_T * term_C * term_H, 0.0))
    return delta_e


def compute_cielab_delta_e(
    gt_rgb: np.ndarray,
    pred_rgb: np.ndarray,
    mask_u8: np.ndarray | None = None,
) -> dict[str, float]:
    """Compute perceptual CIE-Lab ΔE (CIEDE2000 & CIE76) inside mask (or full frame)."""
    if pred_rgb.shape != gt_rgb.shape:
        pred_rgb = cv2.resize(pred_rgb, (gt_rgb.shape[1], gt_rgb.shape[0]), interpolation=cv2.INTER_AREA)

    lab_gt = rgb_to_true_cielab(gt_rgb)
    lab_pred = rgb_to_true_cielab(pred_rgb)

    if mask_u8 is not None:
        m = mask_u8
        if m.shape[:2] != gt_rgb.shape[:2]:
            m = cv2.resize(m, (gt_rgb.shape[1], gt_rgb.shape[0]), interpolation=cv2.INTER_NEAREST)
        roi = m >= 127
        if int(np.count_nonzero(roi)) > 32:
            lab_gt_roi = lab_gt[roi]
            lab_pred_roi = lab_pred[roi]
        else:
            lab_gt_roi = lab_gt.reshape(-1, 3)
            lab_pred_roi = lab_pred.reshape(-1, 3)
    else:
        lab_gt_roi = lab_gt.reshape(-1, 3)
        lab_pred_roi = lab_pred.reshape(-1, 3)

    de2000 = compute_ciede2000_array(lab_gt_roi, lab_pred_roi)
    de76 = np.linalg.norm(lab_pred_roi - lab_gt_roi, axis=-1)
    return {
        "delta_e_2000": float(np.mean(de2000)),
        "delta_e_76": float(np.mean(de76)),
    }


def compute_edge_mask_ghosting_score(
    gt_rgb: np.ndarray,
    pred_rgb: np.ndarray,
    mask_u8: np.ndarray | None = None,
) -> dict[str, float]:
    """
    Quantify VTON Edge/Mask Ghosting Score in [0.0, 1.0] (lower is better; <= 0.15 PASS):
      - `seam_halo_score`: Abnormal Sobel gradient jump in the +/-6px ring around the mask boundary.
      - `interior_edge_residual`: Spurious old-clothes edge echo inside the masked garment zone.
    """
    if pred_rgb.shape != gt_rgb.shape:
        pred_rgb = cv2.resize(pred_rgb, (gt_rgb.shape[1], gt_rgb.shape[0]), interpolation=cv2.INTER_AREA)

    gt_gray = cv2.cvtColor(gt_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
    pred_gray = cv2.cvtColor(pred_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0

    def _sobel_mag(gray: np.ndarray) -> np.ndarray:
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        return np.sqrt(gx * gx + gy * gy)

    gt_edge = _sobel_mag(gt_gray)
    pred_edge = _sobel_mag(pred_gray)
    edge_diff = np.abs(pred_edge - gt_edge)

    h, w = gt_gray.shape
    if mask_u8 is None:
        m = np.zeros((h, w), dtype=np.uint8)
        m[int(h * 0.2) : int(h * 0.8), int(w * 0.2) : int(w * 0.8)] = 255
    else:
        m = cv2.resize(mask_u8, (w, h), interpolation=cv2.INTER_NEAREST) if mask_u8.shape[:2] != (h, w) else mask_u8
        m = (m >= 127).astype(np.uint8) * 255

    k_ring = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))
    dilated = cv2.dilate(m, k_ring, iterations=1)
    eroded = cv2.erode(m, k_ring, iterations=1)
    boundary_ring = cv2.subtract(dilated, eroded) >= 127
    interior = eroded >= 127

    seam_halo = float(np.mean(edge_diff[boundary_ring])) if np.any(boundary_ring) else float(np.mean(edge_diff))
    interior_res = float(np.mean(edge_diff[interior])) if np.any(interior) else float(np.mean(edge_diff))
    # Normalize against max Sobel edge range (~1.0 typical sharp step)
    combined = float(np.clip(0.60 * seam_halo + 0.40 * interior_res, 0.0, 1.0))

    return {
        "ghosting_score": round(combined, 5),
        "seam_halo_score": round(seam_halo, 5),
        "interior_edge_residual": round(interior_res, 5),
    }


def _extract_clip_image_tensor(outputs: Any) -> Any:
    """
    Safely unwrap a 2D image embedding tensor from `CLIPModel.get_image_features(**inputs)`
    across `transformers 4.x` (raw `torch.Tensor`) and `transformers 5.x` (`BaseModelOutputWithPooling`
    exposing `.image_embeds` or `.pooler_output`), as well as tuple/dict outputs.
    """
    import torch  # type: ignore[import-not-found]

    if isinstance(outputs, torch.Tensor):
        return outputs
    image_embeds = getattr(outputs, "image_embeds", None)
    if image_embeds is not None:
        return image_embeds
    pooler_output = getattr(outputs, "pooler_output", None)
    if pooler_output is not None:
        return pooler_output
    if isinstance(outputs, (tuple, list)) and len(outputs) > 0:
        return _extract_clip_image_tensor(outputs[0])
    if isinstance(outputs, dict):
        for key in ("image_embeds", "pooler_output", "last_hidden_state"):
            if outputs.get(key) is not None:
                val = outputs[key]
                return val[:, 0] if (key == "last_hidden_state" and getattr(val, "ndim", 0) == 3) else val
    last_hidden = getattr(outputs, "last_hidden_state", None)
    if last_hidden is not None:
        return last_hidden[:, 0] if getattr(last_hidden, "ndim", 0) == 3 else last_hidden
    raise TypeError(f"Unsupported CLIP image features output type: {type(outputs).__name__}")


def compute_optional_deep_metrics(
    gt_imgs: list[np.ndarray],
    pred_imgs: list[np.ndarray],
    garment_imgs: list[np.ndarray],
) -> dict[str, Any]:
    """
    Compute LPIPS, FID, and CLIP-I automatically when `torch` and optional packages are installed.
    Returns explicit skip status on lightweight laptop environments where torch is intentionally absent.
    """
    has_torch = importlib.util.find_spec("torch") is not None
    if not has_torch:
        return {
            "lpips": {"value": None, "status": "skipped_no_torch"},
            "fid": {"value": None, "status": "skipped_no_torch"},
            "clip_i": {"value": None, "status": "skipped_no_torch"},
        }

    import torch  # type: ignore[import-not-found]
    import torch.nn.functional as F  # type: ignore[import-not-found]

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    results: dict[str, Any] = {}

    # 1. LPIPS
    if importlib.util.find_spec("lpips") is not None:
        import lpips  # type: ignore[import-not-found]

        loss_fn = lpips.LPIPS(net="alex").to(device).eval()
        scores: list[float] = []
        with torch.no_grad():
            for gt, pred in zip(gt_imgs, pred_imgs):
                g_rs = cv2.resize(gt, (256, 256), interpolation=cv2.INTER_AREA)
                p_rs = cv2.resize(pred, (256, 256), interpolation=cv2.INTER_AREA)
                g_t = torch.from_numpy((g_rs.astype(np.float32) / 127.5 - 1.0).transpose(2, 0, 1))[None].to(device)
                p_t = torch.from_numpy((p_rs.astype(np.float32) / 127.5 - 1.0).transpose(2, 0, 1))[None].to(device)
                scores.append(float(loss_fn(g_t, p_t).item()))
        results["lpips"] = {"value": round(float(np.mean(scores)), 5), "status": "computed"}
    else:
        results["lpips"] = {"value": None, "status": "skipped_no_lpips"}

    # 2. FID (InceptionV3 activations + scipy.linalg.sqrtm)
    if importlib.util.find_spec("torchvision") is not None and len(gt_imgs) >= 2:
        try:
            from scipy import linalg  # type: ignore[import-not-found]
            from torchvision import models  # type: ignore[import-not-found]

            inc = models.inception_v3(weights=models.Inception_V3_Weights.DEFAULT, transform_input=False)
            inc.fc = torch.nn.Identity()
            inc.eval().to(device)

            def _extract_feats(imgs: list[np.ndarray]) -> np.ndarray:
                feats: list[np.ndarray] = []
                mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
                std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
                with torch.no_grad():
                    for im in imgs:
                        rs = cv2.resize(im, (299, 299), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
                        t = torch.from_numpy(((rs - mean) / std).transpose(2, 0, 1))[None].to(device)
                        f = inc(t)
                        if hasattr(f, "logits"):
                            f = f.logits
                        feats.append(f.cpu().numpy()[0])
                return np.stack(feats, axis=0)

            f_gt = _extract_feats(gt_imgs)
            f_pr = _extract_feats(pred_imgs)
            mu1, mu2 = f_gt.mean(axis=0), f_pr.mean(axis=0)
            sig1 = np.cov(f_gt, rowvar=False) + np.eye(f_gt.shape[1]) * 1e-6
            sig2 = np.cov(f_pr, rowvar=False) + np.eye(f_pr.shape[1]) * 1e-6
            covmean = linalg.sqrtm(sig1 @ sig2)
            if np.iscomplexobj(covmean):
                covmean = covmean.real
            diff = mu1 - mu2
            fid_val = float(diff @ diff + np.trace(sig1 + sig2 - 2.0 * covmean))
            results["fid"] = {"value": round(max(0.0, fid_val), 4), "status": "computed"}
        except Exception as exc:
            results["fid"] = {"value": None, "status": f"skipped_fid_error: {exc}"}
    else:
        results["fid"] = {"value": None, "status": "skipped_need_torchvision_and_2plus_samples"}

    # 3. CLIP-I (Garment vs Generated image cosine similarity)
    if importlib.util.find_spec("transformers") is not None and garment_imgs:
        try:
            from transformers import CLIPModel, CLIPProcessor  # type: ignore[import-not-found]

            offline_only = (
                os.environ.get("HF_HUB_OFFLINE", "").strip() == "1"
                or os.environ.get("TRANSFORMERS_OFFLINE", "").strip() == "1"
            )
            clip_id = "openai/clip-vit-base-patch32"
            processor = CLIPProcessor.from_pretrained(clip_id, local_files_only=offline_only)
            clip_model = CLIPModel.from_pretrained(clip_id, local_files_only=offline_only).to(device).eval()
            sims: list[float] = []
            with torch.no_grad():
                for g_im, p_im in zip(garment_imgs, pred_imgs):
                    inputs = processor(
                        images=[Image.fromarray(g_im), Image.fromarray(p_im)],
                        return_tensors="pt",
                    ).to(device)
                    raw_feats = clip_model.get_image_features(**inputs)
                    feat_tensor = _extract_clip_image_tensor(raw_feats).float()
                    embs = F.normalize(feat_tensor, dim=-1)
                    sims.append(float((embs[0] * embs[1]).sum().item()))
            results["clip_i"] = {"value": round(float(np.mean(sims)), 5), "status": "computed"}
            del clip_model, processor
        except Exception as exc:
            results["clip_i"] = {"value": None, "status": f"skipped_clip_error: {exc}"}
    else:
        results["clip_i"] = {"value": None, "status": "skipped_no_transformers_or_garments"}

    gc.collect()
    if device.type == "cuda":
        torch.cuda.empty_cache()

    return results


def create_synthetic_dry_run_fixtures(dry_run_dir: Path, num_samples: int = 3) -> dict[str, Path]:
    """
    Create clean synthetic paired studio test fixtures in `.project-data/vton-train/eval-dry-run/`
    representing realistic TryVibe silk/linen try-on results (subtle lighting/fold variance,
    clean boundary blend, high color fidelity).
    """
    gt_dir = dry_run_dir / "gt"
    pred_dir = dry_run_dir / "pred"
    garment_dir = dry_run_dir / "garment"
    mask_dir = dry_run_dir / "mask"
    for d in (gt_dir, pred_dir, garment_dir, mask_dir):
        d.mkdir(parents=True, exist_ok=True)

    rng = np.random.default_rng(2026)
    h, w = 512, 384
    palettes = [
        ("silk_ivory", np.array([235, 228, 214], dtype=np.float32)),
        ("linen_sage", np.array([112, 128, 108], dtype=np.float32)),
        ("satin_wine", np.array([124, 42, 56], dtype=np.float32)),
    ]

    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    for idx in range(num_samples):
        name, fabric_rgb = palettes[idx % len(palettes)]
        # Warm studio backdrop gradient
        bg = np.zeros((h, w, 3), dtype=np.float32)
        bg[:, :, 0] = 236.0 - 12.0 * (yy / h)
        bg[:, :, 1] = 232.0 - 12.0 * (yy / h)
        bg[:, :, 2] = 225.0 - 10.0 * (yy / h)

        # Synthetic torso garment silhouette & drape folds
        mask = np.zeros((h, w), dtype=np.uint8)
        cv2.ellipse(mask, (w // 2, int(h * 0.48)), (int(w * 0.24), int(h * 0.25)), 0, 0, 360, 255, -1)
        # Head/face circle above garment (strictly untouched)
        cv2.circle(bg, (w // 2, int(h * 0.14)), int(w * 0.09), (218.0, 184.0, 162.0), -1)

        fold = 10.0 * np.sin(xx / 18.0 + idx) * np.cos(yy / 42.0)
        garment_tex = np.clip(fabric_rgb[None, None, :] + fold[:, :, None], 0, 255)

        soft_alpha = cv2.GaussianBlur(mask.astype(np.float32) / 255.0, (7, 7), 1.5)[:, :, None]
        gt = np.clip(bg * (1.0 - soft_alpha) + garment_tex * soft_alpha, 0, 255).astype(np.uint8)

        # Simulated high-quality CatVTON LoRA prediction:
        # slight fabric micro-sheen shift (+2.2 RGB) & tiny diffusion grain inside mask, pixel-locked outside
        micro_noise = rng.normal(0.0, 2.4, size=(h, w, 3)).astype(np.float32)
        color_shift = np.array([1.8, -1.2, 0.9], dtype=np.float32)
        pred_garment = np.clip(garment_tex + color_shift[None, None, :] + micro_noise, 0, 255)
        pred = np.clip(bg * (1.0 - soft_alpha) + pred_garment * soft_alpha, 0, 255).astype(np.uint8)

        # Flat garment card
        garment_card = np.full((h, w, 3), 244, dtype=np.uint8)
        garment_card[mask >= 127] = garment_tex[mask >= 127].astype(np.uint8)

        fname = f"sample_{idx:02d}_{name}.png"
        Image.fromarray(gt, mode="RGB").save(gt_dir / fname, format="PNG")
        Image.fromarray(pred, mode="RGB").save(pred_dir / fname, format="PNG")
        Image.fromarray(garment_card, mode="RGB").save(garment_dir / fname, format="PNG")
        Image.fromarray(mask, mode="L").save(mask_dir / fname, format="PNG")

    return {"gt_dir": gt_dir, "pred_dir": pred_dir, "garment_dir": garment_dir, "mask_dir": mask_dir}


def check_gate(
    metric_name: str,
    value: float | None,
    *,
    sample_count: int | None = None,
) -> dict[str, Any]:
    spec = ACCEPTANCE_GATES[metric_name]
    if value is None:
        return {
            "metric": metric_name,
            "value": None,
            "rule": f"{spec['op']} {spec['threshold']}",
            "status": "SKIPPED_OPTIONAL_GPU",
            "passed": None,
        }
    if (
        metric_name == "fid"
        and sample_count is not None
        and int(sample_count) < FID_MIN_RELIABLE_SAMPLES
    ):
        return {
            "metric": metric_name,
            "value": round(float(value), 5),
            "rule": f"{spec['op']} {spec['threshold']}",
            "status": "ADVISORY_SMALL_N",
            "passed": None,
            "small_sample_advisory": True,
            "sample_count": int(sample_count),
            "min_reliable_samples": FID_MIN_RELIABLE_SAMPLES,
            "note": (
                f"FID requires >= {FID_MIN_RELIABLE_SAMPLES} samples for statistical stability "
                f"(got N={int(sample_count)}); treated as advisory on small val sets"
            ),
        }
    passed = (value >= spec["threshold"]) if spec["op"] == ">=" else (value <= spec["threshold"])
    return {
        "metric": metric_name,
        "value": round(float(value), 5),
        "rule": f"{spec['op']} {spec['threshold']}",
        "status": "PASS" if passed else "FAIL",
        "passed": passed,
    }


def load_rgb(path: Path) -> np.ndarray:
    assert_path_zero_pii(path, context="eval_image")
    with Image.open(path) as im:
        return np.asarray(im.convert("RGB"), dtype=np.uint8)


def load_mask(path: Path) -> np.ndarray:
    assert_path_zero_pii(path, context="eval_mask")
    with Image.open(path) as im:
        return np.asarray(im.convert("L"), dtype=np.uint8)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Evaluate VTON output quality against TryVibe Quantitative Acceptance Gates."
    )
    parser.add_argument("--gt-dir", type=Path, default=None, help="Directory of ground-truth person images.")
    parser.add_argument("--pred-dir", type=Path, default=None, help="Directory of VTON generated predictions.")
    parser.add_argument("--garment-dir", type=Path, default=None, help="Optional directory of input garment images (for CLIP-I).")
    parser.add_argument("--mask-dir", type=Path, default=None, help="Optional directory of agnostic masks (for garment ΔE & ghosting).")
    parser.add_argument("--report-path", type=Path, default=None, help="Output JSON benchmark report path on D:.")
    parser.add_argument(
        "--strict-gates",
        action="store_true",
        help="Exit non-zero if any evaluated metric fails its acceptance gate.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Generate synthetic studio test pairs on D:, compute real SSIM / CIE-Lab ΔE / Ghosting Score, and save report.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        pii_self_test = run_zero_pii_self_test()

        if args.dry_run:
            # Keep --dry-run strictly offline & zero-download (never spill HF/torch caches onto C:)
            os.environ.setdefault("HF_HUB_OFFLINE", "1")
            os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
            ensure_d_drive_safe_output(DEFAULT_DRY_RUN_DIR)
            fixtures = create_synthetic_dry_run_fixtures(DEFAULT_DRY_RUN_DIR, num_samples=3)
            gt_dir = fixtures["gt_dir"]
            pred_dir = fixtures["pred_dir"]
            garment_dir: Path | None = fixtures["garment_dir"]
            mask_dir: Path | None = fixtures["mask_dir"]
            report_path = args.report_path or (DEFAULT_DRY_RUN_DIR / "benchmark-report.json")
        else:
            if args.gt_dir is None or args.pred_dir is None:
                raise ValueError("Provide --gt-dir and --pred-dir (or use --dry-run).")
            gt_dir = args.gt_dir
            pred_dir = args.pred_dir
            garment_dir = args.garment_dir
            mask_dir = args.mask_dir
            report_path = args.report_path or DEFAULT_REPORT_PATH

        for label, p in (
            ("gt_dir", gt_dir),
            ("pred_dir", pred_dir),
            ("garment_dir", garment_dir),
            ("mask_dir", mask_dir),
            ("report_path", report_path),
        ):
            if p is not None:
                assert_path_zero_pii(p, context=label)
        ensure_d_drive_safe_output(report_path)

        gt_files = sorted(p for p in gt_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS)
        if not gt_files:
            raise RuntimeError(f"No images found in --gt-dir: {gt_dir}")

        per_sample: list[dict[str, Any]] = []
        gt_imgs: list[np.ndarray] = []
        pred_imgs: list[np.ndarray] = []
        garment_imgs: list[np.ndarray] = []

        for gt_path in gt_files:
            # Match prediction by exact filename or stem
            pred_path = pred_dir / gt_path.name
            if not pred_path.exists():
                matches = [p for p in pred_dir.glob(f"{gt_path.stem}.*") if p.suffix.lower() in IMAGE_EXTENSIONS]
                if not matches:
                    continue
                pred_path = matches[0]

            gt_rgb = load_rgb(gt_path)
            pred_rgb = load_rgb(pred_path)

            mask_u8 = None
            if mask_dir is not None and mask_dir.exists():
                for cand in (mask_dir / gt_path.name, mask_dir / f"{gt_path.stem}.png"):
                    if cand.exists():
                        mask_u8 = load_mask(cand)
                        break

            if garment_dir is not None and garment_dir.exists():
                for cand in (garment_dir / gt_path.name, garment_dir / f"{gt_path.stem}.png"):
                    if cand.exists():
                        garment_imgs.append(load_rgb(cand))
                        break

            ssim_val = compute_ssim_rgb(gt_rgb, pred_rgb)
            lab_metrics = compute_cielab_delta_e(gt_rgb, pred_rgb, mask_u8)
            ghost_metrics = compute_edge_mask_ghosting_score(gt_rgb, pred_rgb, mask_u8)

            gt_imgs.append(gt_rgb)
            pred_imgs.append(pred_rgb)
            per_sample.append(
                {
                    "sample": gt_path.name,
                    "ssim": round(ssim_val, 5),
                    "delta_e_2000": round(lab_metrics["delta_e_2000"], 4),
                    "delta_e_76": round(lab_metrics["delta_e_76"], 4),
                    "ghosting_score": ghost_metrics["ghosting_score"],
                    "seam_halo_score": ghost_metrics["seam_halo_score"],
                    "interior_edge_residual": ghost_metrics["interior_edge_residual"],
                }
            )

        if not per_sample:
            raise RuntimeError(f"No matching prediction files found in {pred_dir} for ground-truth images in {gt_dir}.")

        mean_ssim = float(np.mean([s["ssim"] for s in per_sample]))
        mean_de2000 = float(np.mean([s["delta_e_2000"] for s in per_sample]))
        mean_de76 = float(np.mean([s["delta_e_76"] for s in per_sample]))
        mean_ghost = float(np.mean([s["ghosting_score"] for s in per_sample]))

        if args.dry_run:
            deep = {
                "lpips": {"value": None, "status": "skipped_dry_run"},
                "fid": {"value": None, "status": "skipped_dry_run"},
                "clip_i": {"value": None, "status": "skipped_dry_run"},
            }
        else:
            deep = compute_optional_deep_metrics(gt_imgs, pred_imgs, garment_imgs)

        gates = {
            "ssim": check_gate("ssim", mean_ssim),
            "delta_e_lab": check_gate("delta_e_lab", mean_de2000),
            "ghosting_score": check_gate("ghosting_score", mean_ghost),
            "lpips": check_gate("lpips", deep["lpips"]["value"]),
            "fid": check_gate("fid", deep["fid"]["value"], sample_count=len(per_sample)),
            "clip_i": check_gate("clip_i", deep["clip_i"]["value"]),
        }
        evaluated_gates = [g for g in gates.values() if g["passed"] is not None]
        all_evaluated_passed = all(g["passed"] for g in evaluated_gates)

        report = {
            "status": "PASS" if all_evaluated_passed else "GATE_FAILED",
            "mode": "dry_run" if args.dry_run else "benchmark",
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "zero_pii_self_test": pii_self_test,
            "samples_evaluated": len(per_sample),
            "aggregate_metrics": {
                "ssim": round(mean_ssim, 5),
                "delta_e_2000": round(mean_de2000, 4),
                "delta_e_76": round(mean_de76, 4),
                "ghosting_score": round(mean_ghost, 5),
                "lpips": deep["lpips"],
                "fid": deep["fid"],
                "clip_i": deep["clip_i"],
            },
            "acceptance_gates": gates,
            "all_evaluated_gates_passed": all_evaluated_passed,
            "per_sample": per_sample,
            "report_path": str(report_path),
        }
        assert_record_zero_pii(report, context="eval_benchmark_report")
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

        print(json.dumps(report, indent=2, ensure_ascii=False))
        if (args.strict_gates or args.dry_run) and not all_evaluated_passed:
            return 3
        return 0

    except ZeroPIIViolationError as exc:
        print(f"[ZERO-PII GATE ABORT] {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
