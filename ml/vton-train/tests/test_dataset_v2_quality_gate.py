#!/usr/bin/env python3
"""
Unit tests for TryVibe VTON Dataset Pipeline v2, Zero-PII Gate, Human-Only Quality Gate,
AO_DAI/OVERALL chin & hair protection, MinIO + Custom Curated discovery, and combined
VITON-HD + DressCode category-balanced weighting.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image

VTON_TRAIN_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = VTON_TRAIN_DIR.parents[1]
if str(VTON_TRAIN_DIR) not in sys.path:
    sys.path.insert(0, str(VTON_TRAIN_DIR))

import prepare_tryvibe_vton_dataset as ds  # noqa: E402
import zero_pii_guard as zpg  # noqa: E402


def _make_blank_rgb(h: int = 320, w: int = 240, color: tuple[int, int, int] = (245, 245, 245)) -> np.ndarray:
    img = np.zeros((h, w, 3), dtype=np.uint8)
    img[:, :] = color
    return img


def _make_hanger_only_rgb(h: int = 320, w: int = 240) -> np.ndarray:
    """Synthetic shirt hanging on a thin wire hanger on white studio backdrop (zero face/skin)."""
    img = np.full((h, w, 3), 246, dtype=np.uint8)
    # Thin gray wire hanger in top zone
    cv2.line(img, (w // 2, int(h * 0.14)), (int(w * 0.30), int(h * 0.24)), (140, 140, 140), 2)
    cv2.line(img, (w // 2, int(h * 0.14)), (int(w * 0.70), int(h * 0.24)), (140, 140, 140), 2)
    # Blue shirt body + sleeves (cool hue, zero skin color)
    cv2.rectangle(img, (int(w * 0.26), int(h * 0.24)), (int(w * 0.74), int(h * 0.76)), (45, 85, 165), -1)
    cv2.rectangle(img, (int(w * 0.16), int(h * 0.26)), (int(w * 0.28), int(h * 0.56)), (38, 76, 150), -1)
    cv2.rectangle(img, (int(w * 0.72), int(h * 0.26)), (int(w * 0.84), int(h * 0.56)), (38, 76, 150), -1)
    return img


def _make_human_portrait_rgb(h: int = 320, w: int = 240) -> np.ndarray:
    """Synthetic dressed human portrait with realistic skin-tone face/neck/arms and navy garment."""
    img = np.full((h, w, 3), 240, dtype=np.uint8)
    # Hair crown
    cv2.ellipse(img, (w // 2, int(h * 0.11)), (int(w * 0.14), int(h * 0.08)), 0, 0, 360, (35, 28, 24), -1)
    # Natural warm skin-tone face oval in upper head zone (RGB ~ 218, 172, 142 -> YCrCb skin cluster)
    skin_rgb = (218, 172, 142)
    cv2.ellipse(img, (w // 2, int(h * 0.16)), (int(w * 0.11), int(h * 0.075)), 0, 0, 360, skin_rgb, -1)
    # Neck
    cv2.rectangle(img, (int(w * 0.45), int(h * 0.22)), (int(w * 0.55), int(h * 0.27)), skin_rgb, -1)
    # Torso garment (deep emerald / navy cloth, ~25% image area)
    cv2.rectangle(img, (int(w * 0.26), int(h * 0.26)), (int(w * 0.74), int(h * 0.74)), (28, 72, 92), -1)
    # Visible forearms (skin)
    cv2.rectangle(img, (int(w * 0.15), int(h * 0.36)), (int(w * 0.25), int(h * 0.62)), skin_rgb, -1)
    cv2.rectangle(img, (int(w * 0.75), int(h * 0.36)), (int(w * 0.85), int(h * 0.62)), skin_rgb, -1)
    return img


def _make_garment_rgb(h: int = 320, w: int = 240, color: tuple[int, int, int] = (145, 36, 48)) -> np.ndarray:
    img = np.full((h, w, 3), 255, dtype=np.uint8)
    cv2.rectangle(img, (int(w * 0.22), int(h * 0.18)), (int(w * 0.78), int(h * 0.82)), color, -1)
    return img


def _save_rgb(arr: np.ndarray, path: Path, *, add_exif: bool = False) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.fromarray(arr, mode="RGB")
    if add_exif and path.suffix.lower() in (".jpg", ".jpeg"):
        exif = im.getexif()
        exif[0x010F] = "SyntheticCamera"  # Make tag to verify EXIF stripping
        im.save(path, format="JPEG", quality=92, exif=exif.tobytes())
    else:
        im.save(path)
    return path


# ---------------------------------------------------------------------------
# 1. Zero-PII Gate Tests
# ---------------------------------------------------------------------------
def test_zero_pii_guard_self_test_and_blocks_private_tryon() -> None:
    report = zpg.run_self_test()
    assert report["self_test"] == "PASS"
    assert report["blocked_forbidden_cases"] == report["total_forbidden_cases"]
    assert report["blocked_forbidden_cases"] >= 8
    assert report["allowed_verified_cases"] >= 3

    # Explicitly block private try-on & temp_user_images paths
    for bad_path in (
        "D:/github/TryVibe/.local-minio/atelier-private-tryon/session_1/selfie.webp",
        "s3://atelier-private-tryon/raw/u01.png",
        "D:/github/TryVibe/temp_user_images/body_001.jpg",
        "customer_tryon_uploads/pic.jpg",
    ):
        with pytest.raises(zpg.ZeroPIIViolationError):
            zpg.assert_path_zero_pii(bad_path, context="pytest_block_check")

    # Explicitly allow public MinIO catalog & curated drop-in paths
    for ok_path in (
        "D:/github/TryVibe/.local-minio/atelier-public/seed/ao-dai-cach-tan-gam-lua-lookbook.webp",
        "D:/github/TryVibe/.local-minio/atelier-garments/seed/ao-dai-cach-tan-gam-lua-flat-3x4.webp",
        "D:/github/TryVibe/.project-data/vton-train/custom-pairs/AO_DAI/mau_01_person.jpg",
    ):
        zpg.assert_path_zero_pii(ok_path, context="pytest_allow_check")

    assert "custom-curated" in zpg.ALLOWED_PUBLIC_SOURCES
    assert "atelier-public" in zpg.ALLOWED_PUBLIC_SOURCES
    assert "atelier-garments" in zpg.ALLOWED_PUBLIC_SOURCES


# ---------------------------------------------------------------------------
# 2. Human-Only Quality Gate Tests (Heuristic, SegFormer Label Map, & Real ONNX)
# ---------------------------------------------------------------------------
def test_human_only_gate_rejects_blank_and_hanger_accepts_human_heuristic() -> None:
    blank = _make_blank_rgb()
    ok_blank, info_blank = ds.validate_human_person_sample(blank, onnx_path=None, category="UPPER")
    assert not ok_blank
    assert info_blank["reason"] == "blank_or_low_variance_image"

    hanger = _make_hanger_only_rgb()
    ok_hanger, info_hanger = ds.validate_human_person_sample(hanger, onnx_path=None, category="UPPER")
    assert not ok_hanger
    assert "no_human" in info_hanger["reason"]

    portrait = _make_human_portrait_rgb()
    ok_human, info_human = ds.validate_human_person_sample(portrait, onnx_path=None, category="UPPER")
    assert ok_human, f"Expected human portrait to pass heuristic gate, got: {info_human}"
    assert info_human["reason"] == "ok"


def test_human_only_gate_segformer_label_map_and_cloth_ratio_bounds() -> None:
    h, w = 256, 192
    dummy_rgb = _make_human_portrait_rgb(h, w)

    # Case A: Hanger shirt only (Upper-clothes=4, ZERO Face=11 / Hair=2 / Arms=14,15 / Legs=12,13)
    pred_hanger = np.zeros((h, w), dtype=np.uint8)
    pred_hanger[60:200, 40:150] = 4
    ok_a, info_a = ds.validate_human_person_sample(
        dummy_rgb, category="UPPER", precomputed_pred=(pred_hanger, 18)
    )
    assert not ok_a
    assert info_a["reason"] == "segformer_no_human_face_hair_or_limbs"

    # Case B: Valid dressed human model (Face=11 + Hair=2 + Arms=14,15 + Upper=4 ~ 26% area)
    pred_human = np.zeros((h, w), dtype=np.uint8)
    pred_human[12:34, 72:120] = 2   # Hair
    pred_human[34:64, 76:116] = 11  # Face
    pred_human[68:172, 52:140] = 4  # Upper-clothes (~18.6% area)
    pred_human[78:150, 34:52] = 14  # Left-arm
    pred_human[78:150, 140:158] = 15  # Right-arm
    ok_b, info_b = ds.validate_human_person_sample(
        dummy_rgb, category="UPPER", precomputed_pred=(pred_human, 18)
    )
    assert ok_b, f"Expected valid SegFormer human to pass, got: {info_b}"
    assert 0.035 <= info_b["metrics"]["cloth_ratio"] <= 0.74

    # Case C: Close-up flatlay exceeding max clothing ratio (> 0.74) must be rejected
    pred_closeup = np.full((h, w), 4, dtype=np.uint8)
    pred_closeup[10:35, 75:115] = 11  # Small face area ~2%
    ok_c, info_c = ds.validate_human_person_sample(
        dummy_rgb, category="UPPER", precomputed_pred=(pred_closeup, 18)
    )
    assert not ok_c
    assert info_c["reason"] == "segformer_clothing_area_too_large_flatlay"

    # Case D: Too-tiny clothing ratio (< 0.035) must be rejected
    pred_tiny = np.zeros((h, w), dtype=np.uint8)
    pred_tiny[20:65, 70:120] = 11  # Face
    pred_tiny[80:95, 85:105] = 4   # Tiny cloth (< 1%)
    ok_d, info_d = ds.validate_human_person_sample(
        dummy_rgb, category="UPPER", precomputed_pred=(pred_tiny, 18)
    )
    assert not ok_d
    assert info_d["reason"] == "segformer_clothing_area_too_small"


def test_human_only_gate_on_real_minio_hanger_vs_aodai_when_onnx_available() -> None:
    onnx_b2 = REPO_ROOT / ".project-data" / "ai-models" / "segformer-clothes" / "segformer_b2_clothes.onnx"
    hanger_lookbook = REPO_ROOT / ".local-minio" / "atelier-public" / "seed" / "ao-so-mi-lua-to-tam-bao-loc-lookbook.webp"
    aodai_lookbook = REPO_ROOT / ".local-minio" / "atelier-public" / "seed" / "ao-dai-cach-tan-gam-lua-lookbook.webp"

    if not (onnx_b2.is_file() and hanger_lookbook.is_file() and aodai_lookbook.is_file()):
        pytest.skip("Local SegFormer-B2 ONNX or restored MinIO catalog assets not present.")

    hanger_rgb = ds.load_rgb_strip_exif(hanger_lookbook)
    ok_hanger, info_hanger = ds.validate_human_person_sample(hanger_rgb, onnx_path=onnx_b2, category="UPPER")
    assert not ok_hanger, f"Real hanger shirt lookbook should be rejected, got: {info_hanger}"

    aodai_rgb = ds.load_rgb_strip_exif(aodai_lookbook)
    ok_aodai, info_aodai = ds.validate_human_person_sample(aodai_rgb, onnx_path=onnx_b2, category="AO_DAI")
    assert ok_aodai, f"Real human Ao Dai lookbook should pass, got: {info_aodai}"


# ---------------------------------------------------------------------------
# 3. Tighter Neck / Chin / Hair Protection for AO_DAI & OVERALL
# ---------------------------------------------------------------------------
def test_ao_dai_and_overall_chin_face_hair_protection() -> None:
    h, w = 320, 240
    pred = np.zeros((h, w), dtype=np.uint8)
    # High mandarin collar clothing extending up to the chin/neck border
    pred[82:270, 68:172] = 7    # Dress / Ao Dai
    pred[16:48, 86:154] = 2     # Hair
    pred[44:86, 94:146] = 11    # Face (chin at y=85)

    for cat in ("AO_DAI", "OVERALL"):
        mask = ds.apply_segformer_category_mask(pred, num_classes=18, category=cat)
        assert mask is not None
        # Zero overlap with Face (11) or Hair (2)
        assert int(np.count_nonzero(mask[pred == 11])) == 0
        assert int(np.count_nonzero(mask[pred == 2])) == 0
        # Zero overlap in the immediate 8px chin guard directly below Face (y=86..93, x=94..145)
        assert int(np.count_nonzero(mask[86:94, 94:146])) == 0
        # Garment body below collar stays cleanly masked
        assert float(np.count_nonzero(mask >= 127)) / float(h * w) >= 0.15


# ---------------------------------------------------------------------------
# 4. Custom Curated Drop-in Discovery (`discover_custom_curated_samples`)
# ---------------------------------------------------------------------------
def test_discover_custom_curated_samples_all_categories_and_csv(tmp_path: Path) -> None:
    custom_dir = tmp_path / "custom-pairs"
    person_img = _make_human_portrait_rgb()
    garment_img = _make_garment_rgb()
    mask_img = np.zeros((320, 240), dtype=np.uint8)
    mask_img[90:240, 60:180] = 255

    # Populate all 5 category subdirectories
    for cat in ds.VALID_CATEGORIES:
        cat_dir = custom_dir / cat
        _save_rgb(person_img, cat_dir / f"sample_{cat.lower()}_person.jpg", add_exif=True)
        _save_rgb(garment_img, cat_dir / f"sample_{cat.lower()}_garment.jpg")
        if cat == "AO_DAI":
            Image.fromarray(mask_img, mode="L").save(cat_dir / f"sample_{cat.lower()}_mask.png")
        # Orphan person without garment should be ignored cleanly
        _save_rgb(person_img, cat_dir / "orphan_only_person.jpg")

    # Add an extra CSV-paired sample inside a loose subfolder
    csv_assets = custom_dir / "csv_batch"
    _save_rgb(person_img, csv_assets / "extra_model.png")
    _save_rgb(garment_img, csv_assets / "extra_aodai.png")
    Image.fromarray(mask_img, mode="L").save(csv_assets / "extra_mask.png")
    (custom_dir / "pairs.csv").write_text(
        "person,garment,category,mask,note\n"
        "csv_batch/extra_model.png,csv_batch/extra_aodai.png,AO_DAI,csv_batch/extra_mask.png,Lua Ha Dong\n",
        encoding="utf-8",
    )

    samples = ds.discover_custom_curated_samples(custom_dir)
    assert len(samples) == 6  # 5 folder pairs + 1 CSV pair
    cats = {s.category for s in samples}
    assert cats == set(ds.VALID_CATEGORIES)
    assert all(s.source == "custom-curated" for s in samples)
    aodai_samples = [s for s in samples if s.category == "AO_DAI"]
    assert len(aodai_samples) == 2
    assert all(s.mask_path is not None and s.mask_path.is_file() for s in aodai_samples)

    # Zero-PII violation inside pairs.csv MUST abort
    bad_dir = tmp_path / "bad-custom"
    bad_dir.mkdir(parents=True)
    (bad_dir / "pairs.csv").write_text(
        "person,garment,category,mask\n"
        "atelier-private-tryon/user1.jpg,cloth.jpg,UPPER,\n",
        encoding="utf-8",
    )
    with pytest.raises(zpg.ZeroPIIViolationError):
        ds.discover_custom_curated_samples(bad_dir)


# ---------------------------------------------------------------------------
# 5. MinIO Catalog Discovery (`discover_minio_catalog_samples`)
# ---------------------------------------------------------------------------
def test_discover_minio_catalog_samples_synthetic_and_variant_guard(tmp_path: Path) -> None:
    minio_root = tmp_path / ".local-minio"
    pub_seed = minio_root / "atelier-public" / "seed"
    gar_seed = minio_root / "atelier-garments" / "seed"

    p_main = _make_human_portrait_rgb()
    g_main = _make_garment_rgb(color=(150, 35, 45))
    g_alt = _make_garment_rgb(color=(25, 40, 120))
    p_alt = _make_human_portrait_rgb()
    p_alt[90:150, 70:160] = (25, 40, 120)

    # Base Ao Dai + TRUE color-matched v1 variant (different lookbook bytes)
    _save_rgb(p_main, pub_seed / "ao-dai-cach-tan-gam-lua-lookbook.webp")
    _save_rgb(g_main, gar_seed / "ao-dai-cach-tan-gam-lua-flat-3x4.webp")
    _save_rgb(p_alt, pub_seed / "ao-dai-cach-tan-gam-lua-v1-lookbook.webp")
    _save_rgb(g_alt, gar_seed / "ao-dai-cach-tan-gam-lua-v1-flat-3x4.webp")

    # Base blazer + MISPAIRED v1 variant (identical lookbook bytes, different garment bytes -> MUST skip!)
    _save_rgb(p_main, pub_seed / "ao-blazer-linen-dang-suong-lookbook.webp")
    _save_rgb(g_main, gar_seed / "ao-blazer-linen-dang-suong-flat-3x4.webp")
    (pub_seed / "ao-blazer-linen-dang-suong-v1-lookbook.webp").write_bytes(
        (pub_seed / "ao-blazer-linen-dang-suong-lookbook.webp").read_bytes()
    )
    _save_rgb(g_alt, gar_seed / "ao-blazer-linen-dang-suong-v1-flat-3x4.webp")

    # Accessory (scarf) MUST be excluded (infer_category_from_slug -> None)
    _save_rgb(p_main, pub_seed / "khan-lua-hoa-tiet-tam-xuan-lookbook.webp")
    _save_rgb(g_main, gar_seed / "khan-lua-hoa-tiet-tam-xuan-flat-3x4.webp")

    # Private bucket sibling MUST NEVER be touched
    private_dir = minio_root / "atelier-private-tryon"
    _save_rgb(p_main, private_dir / "user_selfie.webp")

    base_only = ds.discover_minio_catalog_samples(minio_root, include_variants=False)
    assert len(base_only) == 2
    assert {s.category for s in base_only} == {"AO_DAI", "OUTERWEAR"}

    with_vars = ds.discover_minio_catalog_samples(minio_root, include_variants=True)
    # 2 base + 1 true Ao Dai v1 (mispaired blazer v1 filtered out!)
    assert len(with_vars) == 3
    keys = {s.sample_key for s in with_vars}
    assert "minio__ao-dai-cach-tan-gam-lua__v1" in keys
    assert "minio__ao-blazer-linen-dang-suong__v1" not in keys


def test_discover_minio_catalog_samples_real_workspace_when_present() -> None:
    real_seed = REPO_ROOT / ".local-minio" / "atelier-public" / "seed"
    if not real_seed.is_dir():
        pytest.skip("Restored .local-minio/atelier-public/seed not present.")
    samples = ds.discover_minio_catalog_samples(REPO_ROOT / ".local-minio", include_variants=False)
    assert len(samples) >= 15
    cats = {s.category for s in samples}
    assert {"UPPER", "LOWER", "OVERALL", "OUTERWEAR", "AO_DAI"}.issubset(cats)


# ---------------------------------------------------------------------------
# 6. Simultaneous VITON-HD + DressCode + Category-Balanced Weights
# ---------------------------------------------------------------------------
def test_combined_viton_hd_and_dresscode_balanced_selection_and_weights(tmp_path: Path) -> None:
    viton_dir = tmp_path / "viton-hd" / "train"
    dress_dir = tmp_path / "dresscode"
    p_img = _make_human_portrait_rgb(160, 120)
    g_img = _make_garment_rgb(160, 120)

    # Create 20 VITON-HD UPPER pairs
    for i in range(20):
        _save_rgb(p_img, viton_dir / "image" / f"{i:05d}_00.jpg")
        _save_rgb(g_img, viton_dir / "cloth" / f"{i:05d}_00.jpg")

    # Create 6 DressCode pairs across upper_body, lower_body, dresses (2 each)
    for folder in ("upper_body", "lower_body", "dresses"):
        for i in range(4):
            _save_rgb(p_img, dress_dir / folder / "images" / f"{i:06d}_0.jpg")
            _save_rgb(g_img, dress_dir / folder / "images" / f"{i:06d}_1.jpg")

    viton_samples = ds.discover_viton_hd_samples(tmp_path / "viton-hd")
    dress_samples = ds.discover_dresscode_samples(dress_dir)
    assert len(viton_samples) == 20
    assert len(dress_samples) == 12

    selected, by_src = ds.select_balanced_public_samples(viton_samples + dress_samples, max_total=12, seed=42)
    assert len(selected) == 12
    assert by_src["viton-hd"] == 6
    assert by_src["dresscode"] == 6
    selected_cats = {s.category for s in selected}
    assert {"UPPER", "LOWER", "OVERALL"} == selected_cats

    # Verify combined domain (70/30) + category-balanced sample_weight / sampling_weight
    records: list[dict[str, object]] = []
    # TryVibe train: 4 UPPER, 4 OUTERWEAR, 1 AO_DAI (9 total)
    for i in range(4):
        records.append({"split": "train", "domain": "tryvibe", "category": "UPPER", "id": f"tv_u_{i}"})
        records.append({"split": "train", "domain": "tryvibe", "category": "OUTERWEAR", "id": f"tv_o_{i}"})
    records.append({"split": "train", "domain": "tryvibe", "category": "AO_DAI", "id": "tv_aodai_0"})
    # Public train: 10 UPPER (VITON-HD), 2 LOWER (DressCode), 2 OVERALL (DressCode)
    for i in range(10):
        records.append({"split": "train", "domain": "public_benchmark", "category": "UPPER", "id": f"pub_u_{i}"})
    for i in range(2):
        records.append({"split": "train", "domain": "public_benchmark", "category": "LOWER", "id": f"pub_l_{i}"})
        records.append({"split": "train", "domain": "public_benchmark", "category": "OVERALL", "id": f"pub_d_{i}"})
    # Val record stays 1.0
    records.append({"split": "val", "domain": "tryvibe", "category": "AO_DAI", "id": "val_0"})

    summary = ds.compute_combined_sampling_weights(records, public_mix_ratio=0.70, category_balance_alpha=0.75)
    assert abs(summary["effective_public_ratio"] - 0.70) < 0.02
    assert abs(summary["effective_tryvibe_ratio"] - 0.30) < 0.02

    # Both sampling_weight and sample_weight populated identically
    for r in records:
        assert "sampling_weight" in r and "sample_weight" in r
        assert r["sampling_weight"] == r["sample_weight"]

    val_rec = next(r for r in records if r["split"] == "val")
    assert val_rec["sample_weight"] == 1.0

    # Rare AO_DAI must have strictly higher per-sample weight than TryVibe UPPER
    tv_aodai_w = float(next(r for r in records if r["id"] == "tv_aodai_0")["sample_weight"])
    tv_upper_w = float(next(r for r in records if r["id"] == "tv_u_0")["sample_weight"])
    assert tv_aodai_w > tv_upper_w * 2.0

    # DressCode LOWER & OVERALL must have strictly higher per-sample weight than VITON-HD UPPER
    pub_lower_w = float(next(r for r in records if r["id"] == "pub_l_0")["sample_weight"])
    pub_upper_w = float(next(r for r in records if r["id"] == "pub_u_0")["sample_weight"])
    assert pub_lower_w > pub_upper_w * 2.0


# ---------------------------------------------------------------------------
# 7. End-to-End CLI Pipeline Verification (EXIF Strip + Human Gate + Manifest)
# ---------------------------------------------------------------------------
def test_cli_pipeline_rejects_hanger_strips_exif_and_logs_manifest(tmp_path: Path) -> None:
    custom_dir = tmp_path / "custom"
    out_dir = tmp_path / "out-dataset"
    empty_minio = tmp_path / "empty-minio"
    empty_minio.mkdir()

    # 1 hanger image (MUST be rejected by Human-Only Gate) + 2 human portraits (MUST pass)
    _save_rgb(_make_hanger_only_rgb(), custom_dir / "UPPER" / "hanger_shirt_person.jpg", add_exif=True)
    _save_rgb(_make_garment_rgb(color=(45, 85, 165)), custom_dir / "UPPER" / "hanger_shirt_garment.jpg")

    p1 = _make_human_portrait_rgb()
    _save_rgb(p1, custom_dir / "AO_DAI" / "aodai_model_01_person.jpg", add_exif=True)
    _save_rgb(_make_garment_rgb(color=(160, 28, 42)), custom_dir / "AO_DAI" / "aodai_model_01_garment.jpg")

    p2 = _make_human_portrait_rgb()
    p2[100:220, 65:175] = (90, 45, 110)
    _save_rgb(p2, custom_dir / "OVERALL" / "dress_model_02_person.jpg", add_exif=True)
    _save_rgb(_make_garment_rgb(color=(90, 45, 110)), custom_dir / "OVERALL" / "dress_model_02_garment.jpg")

    rc = ds.main(
        [
            "--seasons-vitrine-dir",
            str(tmp_path / "no-vitrine"),
            "--seeds-dir",
            str(tmp_path / "no-seeds"),
            "--minio-root",
            str(empty_minio),
            "--custom-pairs-dir",
            str(custom_dir),
            "--segformer-onnx",
            str(tmp_path / "no-onnx.onnx"),
            "--width",
            "256",
            "--height",
            "320",
            "--output-dir",
            str(out_dir),
        ]
    )
    assert rc == 0

    manifest = json.loads((out_dir / "dataset-manifest.json").read_text(encoding="utf-8"))
    assert manifest["zero_pii_verified"] is True
    assert manifest["rejected_non_human_samples"] == 1
    assert manifest["counts"]["rejected_non_human_samples"] == 1
    assert manifest["counts"]["materialized_total"] == 2

    # Confirm EXIF is 100% stripped on written PNGs and sample_weight is present
    meta_lines = [
        json.loads(line)
        for line in (out_dir / "metadata.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert len(meta_lines) == 2
    for rec in meta_lines:
        assert "sample_weight" in rec and "sampling_weight" in rec
        with Image.open(out_dir / rec["person"]) as im:
            assert len(im.getexif()) == 0


def test_package_vton_cloud_bundle_ps1_help_exits_zero() -> None:
    ps_script = REPO_ROOT / "scripts" / "package-vton-cloud-bundle.ps1"
    assert ps_script.is_file()
    res = subprocess.run(
        ["powershell", "-ExecutionPolicy", "Bypass", "-File", str(ps_script), "-Help"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, f"PowerShell -Help failed: {res.stderr}"
    assert "576" in res.stdout and "CustomPairsDir" in res.stdout
