#!/usr/bin/env python3
"""
TryVibe Fashion Atelier — VTON A/B Visual & Quantitative Comparison Inspector.

Compares 2 to 3 directories of Virtual Try-On predictions side-by-side against ground-truth
person photos, optional garment cutouts, and optional agnostic masks strictly on D: drive:
  - Generates annotated contact sheet PNG: `[Person | (Garment) | Baseline | Candidate | (Extra)]`
  - Computes per-sample & aggregate `SSIM`, `CIE-Lab ΔE (CIEDE2000 & CIE76)`, and `Ghosting Score`
  - Reports clear metric deltas vs Baseline (`+SSIM` better, `-ΔE` better, `-Ghosting` better)
  - Strictly enforces Zero-PII Gate & D: drive output hygiene (0 bytes written to C:).

Examples:
  python scripts/ab-compare-vton.py --dry-run
  python scripts/ab-compare-vton.py ^
      --gt-dir .project-data/vton-train/dataset/val/person ^
      --garment-dir .project-data/vton-train/dataset/val/garment ^
      --mask-dir .project-data/vton-train/dataset/val/agnostic_mask ^
      --pred-dirs .project-data/vton-train/preds-v1 .project-data/vton-train/preds-v2 ^
      --labels LoRA_v1 LoRA_v2
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
VTON_TRAIN_DIR = REPO_ROOT / "ml" / "vton-train"
if str(VTON_TRAIN_DIR) not in sys.path:
    sys.path.insert(0, str(VTON_TRAIN_DIR))

from evaluate_vton_metrics import (  # noqa: E402
    IMAGE_EXTENSIONS,
    compute_cielab_delta_e,
    compute_edge_mask_ghosting_score,
    compute_ssim_rgb,
    create_synthetic_dry_run_fixtures,
    load_mask,
    load_rgb,
)
from zero_pii_guard import (  # noqa: E402
    DEFAULT_VTON_TRAIN_ROOT,
    ZeroPIIViolationError,
    assert_path_zero_pii,
    assert_record_zero_pii,
    ensure_d_drive_safe_output,
    run_self_test as run_zero_pii_self_test,
)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

DEFAULT_AB_OUTPUT_DIR = DEFAULT_VTON_TRAIN_ROOT / "ab-compare"


def _match_file_in_dir(directory: Path, gt_path: Path) -> Path | None:
    exact = directory / gt_path.name
    if exact.is_file():
        return exact
    for cand in sorted(directory.glob(f"{gt_path.stem}.*")):
        if cand.is_file() and cand.suffix.lower() in IMAGE_EXTENSIONS:
            return cand
    return None


def _resize_rgb(img: np.ndarray, width: int, height: int) -> np.ndarray:
    if img.shape[1] == width and img.shape[0] == height:
        return img.copy()
    interp = cv2.INTER_AREA if (width < img.shape[1] or height < img.shape[0]) else cv2.INTER_CUBIC
    return cv2.resize(img, (width, height), interpolation=interp)


def _draw_banner(width: int, height: int, text: str, bg_rgb: tuple[int, int, int] = (28, 20, 16)) -> np.ndarray:
    banner = np.full((height, width, 3), bg_rgb, dtype=np.uint8)
    label = text[:42]
    cv2.putText(
        banner,
        label,
        (10, int(height * 0.68)),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.52,
        (251, 247, 239),
        1,
        cv2.LINE_AA,
    )
    return banner


def _annotate_tile_footer(tile: np.ndarray, text: str) -> np.ndarray:
    out = tile.copy()
    h, w = out.shape[:2]
    bar_h = min(28, max(20, h // 16))
    overlay = out[h - bar_h : h, :, :].astype(np.float32) * 0.30 + np.array([28.0, 20.0, 16.0]) * 0.70
    out[h - bar_h : h, :, :] = np.clip(overlay, 0, 255).astype(np.uint8)
    cv2.putText(
        out,
        text[:48],
        (8, h - max(6, bar_h // 4)),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.42,
        (251, 247, 239),
        1,
        cv2.LINE_AA,
    )
    return out


def create_ab_dry_run_fixtures(dry_root: Path, num_samples: int = 3) -> dict[str, Any]:
    """Create synthetic Baseline (noisier, stronger hue drift) vs Candidate (tighter color/edges) on D:."""
    base_fixtures = create_synthetic_dry_run_fixtures(dry_root / "candidate_base", num_samples=num_samples)
    gt_dir: Path = base_fixtures["gt_dir"]
    cand_dir: Path = base_fixtures["pred_dir"]
    garment_dir: Path = base_fixtures["garment_dir"]
    mask_dir: Path = base_fixtures["mask_dir"]

    baseline_dir = dry_root / "baseline_pred"
    baseline_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(777)

    for gt_path in sorted(gt_dir.glob("*.png")):
        gt = load_rgb(gt_path)
        mask = load_mask(mask_dir / gt_path.name)
        soft = cv2.GaussianBlur(mask.astype(np.float32) / 255.0, (9, 9), 2.0)[:, :, None]
        # Baseline: heavier color shift + diffusion blur + seam halo
        shifted = np.clip(
            gt.astype(np.float32)
            + np.array([14.0, -9.5, 11.0], dtype=np.float32)[None, None, :]
            + rng.normal(0.0, 7.0, size=gt.shape).astype(np.float32),
            0,
            255,
        )
        baseline = np.clip(gt.astype(np.float32) * (1.0 - soft) + shifted * soft, 0, 255).astype(np.uint8)
        Image.fromarray(baseline, mode="RGB").save(baseline_dir / gt_path.name, format="PNG")

    return {
        "gt_dir": gt_dir,
        "garment_dir": garment_dir,
        "mask_dir": mask_dir,
        "pred_dirs": [baseline_dir, cand_dir],
        "labels": ["Baseline", "Candidate_LoRA_v2"],
    }


def run_ab_comparison(
    *,
    gt_dir: Path,
    pred_dirs: list[Path],
    labels: list[str],
    output_dir: Path,
    garment_dir: Path | None = None,
    mask_dir: Path | None = None,
    tile_width: int = 384,
    tile_height: int = 512,
    max_rows: int = 16,
) -> dict[str, Any]:
    if not (2 <= len(pred_dirs) <= 3):
        raise ValueError(f"Expected 2 or 3 prediction directories to compare, got {len(pred_dirs)}.")
    if len(labels) != len(pred_dirs):
        raise ValueError(f"Number of --labels ({len(labels)}) must match --pred-dirs ({len(pred_dirs)}).")

    for name, path in [("gt_dir", gt_dir), ("output_dir", output_dir), ("garment_dir", garment_dir), ("mask_dir", mask_dir)]:
        if path is not None:
            assert_path_zero_pii(path, context=f"ab_{name}")
    for idx, pdir in enumerate(pred_dirs):
        assert_path_zero_pii(pdir, context=f"ab_pred_dir_{idx}")
        if not pdir.is_dir():
            raise FileNotFoundError(f"Prediction directory not found: {pdir}")
    if not gt_dir.is_dir():
        raise FileNotFoundError(f"Ground-truth/person directory not found: {gt_dir}")

    ensure_d_drive_safe_output(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    gt_files = sorted(p for p in gt_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS)
    if not gt_files:
        raise RuntimeError(f"No images found in --gt-dir: {gt_dir}")

    has_garment_col = garment_dir is not None and garment_dir.is_dir()
    col_headers = ["Person (GT)"] + (["Garment"] if has_garment_col else []) + labels

    per_sample: list[dict[str, Any]] = []
    metric_buckets: dict[str, dict[str, list[float]]] = {
        lbl: {"ssim": [], "delta_e_2000": [], "delta_e_76": [], "ghosting_score": []}
        for lbl in labels
    }
    sheet_rows: list[np.ndarray] = []

    for gt_path in gt_files:
        matched_preds: list[Path] = []
        for pdir in pred_dirs:
            mp = _match_file_in_dir(pdir, gt_path)
            if mp is None:
                matched_preds = []
                break
            matched_preds.append(mp)
        if not matched_preds:
            continue

        gt_rgb = load_rgb(gt_path)
        mask_u8: np.ndarray | None = None
        if mask_dir is not None and mask_dir.is_dir():
            mm = _match_file_in_dir(mask_dir, gt_path)
            if mm is not None:
                mask_u8 = load_mask(mm)

        garment_rgb: np.ndarray | None = None
        if has_garment_col and garment_dir is not None:
            gm = _match_file_in_dir(garment_dir, gt_path)
            if gm is not None:
                garment_rgb = load_rgb(gm)

        sample_models: dict[str, dict[str, float]] = {}
        row_tiles: list[np.ndarray] = [_annotate_tile_footer(_resize_rgb(gt_rgb, tile_width, tile_height), gt_path.stem)]
        if has_garment_col:
            g_tile = (
                _resize_rgb(garment_rgb, tile_width, tile_height)
                if garment_rgb is not None
                else np.full((tile_height, tile_width, 3), 245, dtype=np.uint8)
            )
            row_tiles.append(_annotate_tile_footer(g_tile, "Garment"))

        for lbl, pred_path in zip(labels, matched_preds):
            pred_rgb = load_rgb(pred_path)
            ssim_v = compute_ssim_rgb(gt_rgb, pred_rgb)
            lab_v = compute_cielab_delta_e(gt_rgb, pred_rgb, mask_u8)
            ghost_v = compute_edge_mask_ghosting_score(gt_rgb, pred_rgb, mask_u8)

            m_entry = {
                "ssim": round(ssim_v, 5),
                "delta_e_2000": round(lab_v["delta_e_2000"], 4),
                "delta_e_76": round(lab_v["delta_e_76"], 4),
                "ghosting_score": round(ghost_v["ghosting_score"], 5),
                "seam_halo_score": ghost_v["seam_halo_score"],
                "interior_edge_residual": ghost_v["interior_edge_residual"],
            }
            sample_models[lbl] = m_entry
            metric_buckets[lbl]["ssim"].append(ssim_v)
            metric_buckets[lbl]["delta_e_2000"].append(lab_v["delta_e_2000"])
            metric_buckets[lbl]["delta_e_76"].append(lab_v["delta_e_76"])
            metric_buckets[lbl]["ghosting_score"].append(ghost_v["ghosting_score"])

            if len(sheet_rows) < max_rows:
                tile = _resize_rgb(pred_rgb, tile_width, tile_height)
                caption = f"SSIM {ssim_v:.3f} | dE {lab_v['delta_e_2000']:.2f} | Gh {ghost_v['ghosting_score']:.3f}"
                row_tiles.append(_annotate_tile_footer(tile, caption))

        if len(sheet_rows) < max_rows:
            sheet_rows.append(np.concatenate(row_tiles, axis=1))

        per_sample.append({"sample": gt_path.name, "models": sample_models})

    if not per_sample:
        raise RuntimeError(
            "No common sample filenames matched across --gt-dir and all --pred-dirs."
        )

    header_strip = np.concatenate([_draw_banner(tile_width, 36, h) for h in col_headers], axis=1)
    contact_sheet = np.concatenate([header_strip] + sheet_rows, axis=0)
    contact_sheet_path = output_dir / "ab_contact_sheet.png"
    Image.fromarray(contact_sheet, mode="RGB").save(contact_sheet_path, format="PNG")

    summary_by_model: dict[str, dict[str, float]] = {}
    for lbl in labels:
        b = metric_buckets[lbl]
        summary_by_model[lbl] = {
            "ssim": round(float(np.mean(b["ssim"])), 5),
            "delta_e_2000": round(float(np.mean(b["delta_e_2000"])), 4),
            "delta_e_76": round(float(np.mean(b["delta_e_76"])), 4),
            "ghosting_score": round(float(np.mean(b["ghosting_score"])), 5),
        }

    baseline_lbl = labels[0]
    base_s = summary_by_model[baseline_lbl]
    deltas_vs_baseline: dict[str, dict[str, float]] = {}
    for lbl in labels[1:]:
        cand_s = summary_by_model[lbl]
        deltas_vs_baseline[lbl] = {
            "delta_ssim": round(cand_s["ssim"] - base_s["ssim"], 5),
            "delta_e_2000": round(cand_s["delta_e_2000"] - base_s["delta_e_2000"], 4),
            "delta_ghosting_score": round(cand_s["ghosting_score"] - base_s["ghosting_score"], 5),
        }

    report_path = output_dir / "ab_compare_report.json"
    report = {
        "status": "PASS",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "samples_compared": len(per_sample),
        "contact_sheet_rows": len(sheet_rows),
        "columns": col_headers,
        "models": [{"label": lbl, "dir": str(p)} for lbl, p in zip(labels, pred_dirs)],
        "summary_by_model": summary_by_model,
        "baseline_label": baseline_lbl,
        "deltas_vs_baseline": deltas_vs_baseline,
        "per_sample": per_sample,
        "contact_sheet_path": str(contact_sheet_path),
        "report_path": str(report_path),
    }
    assert_record_zero_pii(report, context="ab_compare_report")
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return report


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Compare 2-3 VTON prediction directories side-by-side (contact sheet + SSIM / ΔE / Ghosting JSON) strictly on D:."
    )
    parser.add_argument("--gt-dir", "--person-dir", dest="gt_dir", type=Path, default=None, help="Ground-truth person image directory.")
    parser.add_argument("--garment-dir", type=Path, default=None, help="Optional garment cutout directory for contact sheet column.")
    parser.add_argument("--mask-dir", type=Path, default=None, help="Optional agnostic mask directory for garment ΔE & ghosting.")
    parser.add_argument(
        "--pred-dirs",
        type=Path,
        nargs="+",
        default=None,
        help="2 or 3 directories of VTON predictions to compare (first is treated as Baseline).",
    )
    parser.add_argument("--baseline-dir", type=Path, default=None, help="Alias for first prediction directory (Baseline).")
    parser.add_argument("--candidate-dir", type=Path, default=None, help="Alias for second prediction directory (Candidate).")
    parser.add_argument("--extra-dir", type=Path, default=None, help="Optional third prediction directory.")
    parser.add_argument(
        "--labels",
        type=str,
        nargs="+",
        default=None,
        help="Optional labels for each prediction directory (must match count of --pred-dirs).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_AB_OUTPUT_DIR,
        help="Output directory on D: for contact sheet PNG & JSON report.",
    )
    parser.add_argument("--tile-width", type=int, default=384, help="Contact sheet tile width px (default: 384).")
    parser.add_argument("--tile-height", type=int, default=512, help="Contact sheet tile height px (default: 512).")
    parser.add_argument("--max-rows", type=int, default=16, help="Maximum sample rows rendered into contact sheet (default: 16).")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Generate synthetic Baseline vs Candidate fixtures on D: and produce contact sheet + JSON table.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        run_zero_pii_self_test()
        if args.dry_run:
            out_dir = args.output_dir or (DEFAULT_AB_OUTPUT_DIR / "dry-run")
            ensure_d_drive_safe_output(out_dir)
            fx = create_ab_dry_run_fixtures(out_dir / "_fixtures", num_samples=3)
            gt_dir = fx["gt_dir"]
            garment_dir = fx["garment_dir"]
            mask_dir = fx["mask_dir"]
            pred_dirs = fx["pred_dirs"]
            labels = args.labels or fx["labels"]
        else:
            pred_dirs = list(args.pred_dirs or [])
            if not pred_dirs and args.baseline_dir and args.candidate_dir:
                pred_dirs = [args.baseline_dir, args.candidate_dir]
                if args.extra_dir is not None:
                    pred_dirs.append(args.extra_dir)
            if args.gt_dir is None or len(pred_dirs) < 2:
                raise ValueError(
                    "Provide --gt-dir and 2-3 --pred-dirs (or --baseline-dir + --candidate-dir), or use --dry-run."
                )
            gt_dir = args.gt_dir
            garment_dir = args.garment_dir
            mask_dir = args.mask_dir
            out_dir = args.output_dir
            labels = list(args.labels) if args.labels else [p.name for p in pred_dirs]

        report = run_ab_comparison(
            gt_dir=gt_dir,
            pred_dirs=pred_dirs,
            labels=labels,
            output_dir=out_dir,
            garment_dir=garment_dir,
            mask_dir=mask_dir,
            tile_width=args.tile_width,
            tile_height=args.tile_height,
            max_rows=args.max_rows,
        )
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0
    except ZeroPIIViolationError as exc:
        print(f"[ZERO-PII GATE ABORT] {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
