"""Unit tests for Stage 1B: CatVTON LoRA v2 weighted diffusion loss, category balancing,
CLIP-I transformers 5.x fix, small-N FID advisory, Kaggle Notebook v2, and A/B inspector."""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
import types
from pathlib import Path
from typing import Any

import pytest
import torch
import torch.nn.functional as F

REPO_ROOT = Path(__file__).resolve().parents[3]
VTON_TRAIN_DIR = REPO_ROOT / "ml" / "vton-train"
SCRIPTS_DIR = REPO_ROOT / "scripts"
NOTEBOOK_PATH = VTON_TRAIN_DIR / "notebooks" / "TryVibe_VTON_Train_Kaggle_T4.ipynb"
TMP_ROOT = REPO_ROOT / ".project-data" / "tmp"

if str(VTON_TRAIN_DIR) not in sys.path:
    sys.path.insert(0, str(VTON_TRAIN_DIR))

import evaluate_vton_metrics as eval_mod  # noqa: E402
import train_catvton_lora as train_mod  # noqa: E402


def _make_ddpm_alphas_cumprod(num_steps: int = 1000) -> torch.Tensor:
    betas = torch.linspace(0.00085 ** 0.5, 0.012 ** 0.5, num_steps, dtype=torch.float32) ** 2
    alphas = 1.0 - betas
    return torch.cumprod(alphas, dim=0)


# ==============================================================================
# 1. Mask-Weighted + Min-SNR-gamma Diffusion Loss Tests
# ==============================================================================


def test_weighted_loss_mask_region_dominates_gradient_vertical_concat() -> None:
    """Masked garment zone on person half must receive far larger gradient than context & garment half."""
    torch.manual_seed(42)
    bsz, ch, h_half, w = 2, 4, 16, 12
    # Person half: rows 0..15, Garment half: rows 16..31
    model_pred = torch.ones((bsz, ch, h_half * 2, w), dtype=torch.float32, requires_grad=True)
    noise = torch.zeros_like(model_pred)

    mask_lat = torch.zeros((bsz, 1, h_half, w), dtype=torch.float32)
    mask_lat[:, :, 4:12, 3:9] = 1.0  # central garment mask inside person half

    alphas_cumprod = _make_ddpm_alphas_cumprod()
    timesteps = torch.tensor([250, 750], dtype=torch.long)

    loss = train_mod.compute_vton_weighted_diffusion_loss(
        model_pred,
        noise,
        mask_lat,
        timesteps,
        alphas_cumprod,
        concat_dim=-2,
        mask_weight=1.0,
        context_weight=0.15,
        garment_weight=0.05,
        snr_gamma=5.0,
    )
    assert torch.isfinite(loss), "Weighted diffusion loss must be finite"
    assert float(loss.item()) > 0.0, "Weighted diffusion loss must be strictly positive"

    loss.backward()
    assert model_pred.grad is not None
    assert torch.isfinite(model_pred.grad).all(), "All gradients must be finite"

    grad_abs = model_pred.grad.detach().abs()
    person_grad = grad_abs[:, :, :h_half, :]
    garment_grad = grad_abs[:, :, h_half:, :]

    mask_bool = (mask_lat >= 0.5).expand_as(person_grad)
    mask_grad_mean = float(person_grad[mask_bool].mean().item())
    context_grad_mean = float(person_grad[~mask_bool].mean().item())
    garment_grad_mean = float(garment_grad.mean().item())

    # Exact ratio check: mask (1.0) vs context (0.15) ~= 6.67x, mask (1.0) vs garment (0.05) ~= 20x
    assert mask_grad_mean > context_grad_mean * 5.0
    assert mask_grad_mean > garment_grad_mean * 15.0
    assert abs((mask_grad_mean / context_grad_mean) - (1.0 / 0.15)) < 1e-3
    assert abs((mask_grad_mean / garment_grad_mean) - (1.0 / 0.05)) < 1e-3


def test_weighted_loss_accepts_full_mask_concat_and_horizontal_dim() -> None:
    """Helper must support both person-half mask and concatenated mask, plus concat_dim=-1."""
    torch.manual_seed(7)
    bsz, ch, h, w_half = 2, 4, 10, 8
    pred = torch.randn((bsz, ch, h, w_half * 2), dtype=torch.float32, requires_grad=True)
    noise = torch.randn_like(pred)
    mask_half = torch.zeros((bsz, 1, h, w_half), dtype=torch.float32)
    mask_half[:, :, 2:8, 2:6] = 1.0
    mask_full = torch.cat([mask_half, torch.zeros_like(mask_half)], dim=-1)
    acp = _make_ddpm_alphas_cumprod()
    t = torch.tensor([100, 600], dtype=torch.long)

    loss_half = train_mod.compute_vton_weighted_diffusion_loss(
        pred, noise, mask_half, t, acp, concat_dim=-1, snr_gamma=5.0
    )
    loss_full = train_mod.compute_vton_weighted_diffusion_loss(
        pred, noise, mask_full, t, acp, concat_dim=-1, snr_gamma=5.0
    )
    assert torch.allclose(loss_half, loss_full, atol=1e-6)


def test_weighted_loss_uniform_equals_standard_mse_and_min_snr_scales_timesteps() -> None:
    """Uniform spatial weights with snr_gamma=0 equal F.mse_loss; Min-SNR downweights high-SNR t."""
    torch.manual_seed(123)
    pred = torch.randn((4, 4, 16, 8), dtype=torch.float32)
    noise = torch.randn_like(pred)
    mask_lat = (torch.rand((4, 1, 8, 8)) > 0.5).float()
    acp = _make_ddpm_alphas_cumprod()

    loss_unweighted = train_mod.compute_vton_weighted_diffusion_loss(
        pred,
        noise,
        mask_lat,
        torch.tensor([10, 200, 500, 990]),
        acp,
        mask_weight=1.0,
        context_weight=1.0,
        garment_weight=1.0,
        snr_gamma=0.0,
    )
    ref_mse = F.mse_loss(pred.float(), noise.float(), reduction="mean")
    assert torch.allclose(loss_unweighted, ref_mse, atol=1e-5)

    # High-SNR timestep (t=5 -> snr >> 5.0) should be strongly downweighted vs low-SNR (t=900 -> snr < 5.0)
    t_high_snr = torch.tensor([5, 5, 5, 5], dtype=torch.long)
    t_low_snr = torch.tensor([900, 900, 900, 900], dtype=torch.long)
    loss_high_snr = train_mod.compute_vton_weighted_diffusion_loss(
        pred, noise, mask_lat, t_high_snr, acp, snr_gamma=5.0
    )
    loss_low_snr = train_mod.compute_vton_weighted_diffusion_loss(
        pred, noise, mask_lat, t_low_snr, acp, snr_gamma=5.0
    )
    loss_no_snr = train_mod.compute_vton_weighted_diffusion_loss(
        pred, noise, mask_lat, t_low_snr, acp, snr_gamma=0.0
    )
    assert torch.isfinite(loss_high_snr) and float(loss_high_snr.item()) > 0.0
    assert torch.isfinite(loss_low_snr) and float(loss_low_snr.item()) > 0.0
    # At t=900, snr < 5.0 so clamp(snr, max=5)/snr == 1.0 -> matches loss_no_snr
    assert torch.allclose(loss_low_snr, loss_no_snr, atol=1e-5)
    # At t=5, snr >> 5.0 so weight = 5/snr << 1.0
    assert float(loss_high_snr.item()) < float(loss_low_snr.item()) * 0.25


def test_category_balanced_sample_weights_upweights_rare_categories_safely() -> None:
    """Rare categories like AO_DAI must get upweighted cleanly without exceeding max_category_boost."""
    records: list[dict[str, Any]] = []
    for i in range(100):
        records.append({"id": f"pub_u_{i}", "category": "UPPER", "domain": "public_benchmark", "sampling_weight": 1.0})
    for i in range(25):
        records.append({"id": f"pub_l_{i}", "category": "LOWER", "domain": "public_benchmark", "sampling_weight": 1.0})
    for i in range(4):
        records.append({"id": f"tv_ad_{i}", "category": "AO_DAI", "domain": "tryvibe", "sampling_weight": 3.0})

    weights, summary = train_mod.compute_category_balanced_sample_weights(records)
    assert len(weights) == len(records)
    assert summary["category_balance_active"] is True
    mult = summary["category_multipliers"]
    assert mult["AO_DAI"] > mult["LOWER"] > mult["UPPER"]
    assert mult["AO_DAI"] <= 4.0
    assert mult["UPPER"] >= 0.5


def test_train_cli_flags_and_warm_start_metadata_export(tmp_path: Path) -> None:
    """Verify LoRA v2 CLI flags parse cleanly and dry-run runs with exit 0."""
    args_default = train_mod.parse_args(["--preset", "colab-t4-576"])
    assert args_default.use_mask_weighted_loss is True
    assert args_default.mask_loss_weight == pytest.approx(1.0)
    assert args_default.context_loss_weight == pytest.approx(0.15)
    assert args_default.garment_loss_weight == pytest.approx(0.05)
    assert args_default.snr_gamma == pytest.approx(5.0)

    args_disabled = train_mod.parse_args(
        ["--no-mask-weighted-loss", "--snr-gamma", "0", "--context-loss-weight", "0.2", "--garment-loss-weight", "0.1"]
    )
    assert args_disabled.use_mask_weighted_loss is False
    assert args_disabled.snr_gamma == pytest.approx(0.0)
    assert args_disabled.context_loss_weight == pytest.approx(0.2)
    assert args_disabled.garment_loss_weight == pytest.approx(0.1)

    # Dry-run strictly targeting D: drive
    out_dir = TMP_ROOT / "pytest_train_lora_v2_dry_run"
    out_dir.mkdir(parents=True, exist_ok=True)
    export_lora = out_dir / "dummy_lora.safetensors"
    rc = train_mod.main(
        [
            "--preset",
            "colab-t4-576",
            "--output-dir",
            str(out_dir),
            "--export-lora-path",
            str(export_lora),
            "--dry-run",
        ]
    )
    assert rc == 0
    report = json.loads((out_dir / "catvton-dry-run-report.json").read_text(encoding="utf-8"))
    assert report["status"] == "PASS"
    assert report["config"]["width"] == 576
    assert report["config"]["height"] == 768
    assert report["config"]["use_mask_weighted_loss"] is True
    assert report["config"]["snr_gamma"] == pytest.approx(5.0)


# ==============================================================================
# 2. CLIP-I transformers 5.x Unwrap & Small-N FID Advisory Tests
# ==============================================================================


def test_extract_clip_image_tensor_handles_all_output_types() -> None:
    """Must unwrap Tensor, BaseModelOutputWithPooling (pooler_output / image_embeds), and tuple cleanly."""
    raw = torch.randn(2, 512)

    # 1. Raw torch.Tensor (transformers 4.x)
    t1 = eval_mod._extract_clip_image_tensor(raw)
    assert torch.equal(t1, raw)

    # 2. Mock BaseModelOutputWithPooling (transformers 5.x: has pooler_output, NO .norm() method!)
    class _MockBaseModelOutputWithPooling:
        def __init__(self, pooler_output: torch.Tensor) -> None:
            self.last_hidden_state = torch.randn(2, 50, 768)
            self.pooler_output = pooler_output

    mock_pooling = _MockBaseModelOutputWithPooling(raw)
    assert not hasattr(mock_pooling, "norm")
    t2 = eval_mod._extract_clip_image_tensor(mock_pooling)
    assert torch.equal(t2, raw)
    normed = F.normalize(t2.float(), dim=-1)
    assert normed.shape == (2, 512)
    assert torch.isfinite(normed).all()

    # 3. Object with image_embeds attribute
    mock_embeds = types.SimpleNamespace(image_embeds=raw, pooler_output=torch.zeros_like(raw))
    t3 = eval_mod._extract_clip_image_tensor(mock_embeds)
    assert torch.equal(t3, raw)

    # 4. Tuple output
    t4 = eval_mod._extract_clip_image_tensor((raw, torch.zeros(2, 1)))
    assert torch.equal(t4, raw)


def test_compute_optional_deep_metrics_clip_i_with_transformers5_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End-to-end verification that compute_optional_deep_metrics computes numeric CLIP-I when
    CLIPModel.get_image_features returns a transformers 5.x BaseModelOutputWithPooling object."""
    import numpy as np

    class _MockPoolingOutput:
        def __init__(self, emb: torch.Tensor) -> None:
            self.pooler_output = emb
            self.last_hidden_state = torch.zeros((emb.shape[0], 4, emb.shape[1]))

    class _FakeInputs(dict):
        def to(self, _device: Any) -> "_FakeInputs":
            return self

    class _FakeProcessor:
        @classmethod
        def from_pretrained(cls, *_args: Any, **_kwargs: Any) -> "_FakeProcessor":
            return cls()

        def __call__(self, images: list[Any], return_tensors: str = "pt") -> _FakeInputs:
            return _FakeInputs(pixel_values=torch.zeros((len(images), 3, 224, 224)))

    class _FakeCLIPModel:
        @classmethod
        def from_pretrained(cls, *_args: Any, **_kwargs: Any) -> "_FakeCLIPModel":
            return cls()

        def to(self, _device: Any) -> "_FakeCLIPModel":
            return self

        def eval(self) -> "_FakeCLIPModel":
            return self

        def get_image_features(self, **_kwargs: Any) -> _MockPoolingOutput:
            # Two nearly identical unit-aligned vectors -> cosine similarity = 0.96
            v0 = torch.tensor([1.0, 0.0, 0.0, 0.0], dtype=torch.float32)
            v1 = torch.tensor([0.96, 0.28, 0.0, 0.0], dtype=torch.float32)
            return _MockPoolingOutput(torch.stack([v0, v1], dim=0))

    import importlib.machinery

    fake_transformers = types.ModuleType("transformers")
    fake_transformers.__spec__ = importlib.machinery.ModuleSpec("transformers", loader=None)
    fake_transformers.CLIPProcessor = _FakeProcessor  # type: ignore[attr-defined]
    fake_transformers.CLIPModel = _FakeCLIPModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "transformers", fake_transformers)

    img = np.full((64, 64, 3), 180, dtype=np.uint8)
    deep = eval_mod.compute_optional_deep_metrics([img, img], [img, img], [img, img])
    assert deep["clip_i"]["status"] == "computed"
    assert deep["clip_i"]["value"] == pytest.approx(0.96, abs=1e-3)


def test_export_unet_lora_safetensors_records_v2_and_warm_start_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exported .safetensors must embed warm_started_from, snr_gamma, and mask_weighted_loss metadata."""
    import diffusers.utils as diff_utils  # type: ignore[import-not-found]
    import peft.utils as peft_utils  # type: ignore[import-not-found]
    from safetensors import safe_open  # type: ignore[import-not-found]

    fake_key = "down_blocks.0.attentions.0.transformer_blocks.0.attn1.to_q.lora.down.weight"
    monkeypatch.setattr(peft_utils, "get_peft_model_state_dict", lambda _u: {fake_key: torch.ones((16, 320))})
    monkeypatch.setattr(diff_utils, "convert_state_dict_to_diffusers", lambda sd: sd)

    out_dir = TMP_ROOT / "pytest_export_meta"
    out_dir.mkdir(parents=True, exist_ok=True)
    dest = out_dir / "test_v2_lora.safetensors"
    cfg = train_mod.CatVTONLoRAConfig(
        preset="colab-t4-576",
        width=576,
        height=768,
        use_mask_weighted_loss=True,
        mask_loss_weight=1.0,
        context_loss_weight=0.15,
        garment_loss_weight=0.05,
        snr_gamma=5.0,
    )
    train_mod._export_unet_lora_safetensors(
        object(),
        dest,
        cfg,
        vae_loaded_from="stabilityai/sd-vae-ft-mse",
        catvton_attn_source="hf://zhengchong/CatVTON/mix-48k-1024/attention/model.safetensors",
        step_num=700,
        warm_started_from="base_lora/tryvibe_catvton_lora.safetensors",
    )

    with safe_open(str(dest), framework="pt", device="cpu") as sf:
        meta = sf.metadata() or {}
    assert meta["warm_started_from"] == "base_lora/tryvibe_catvton_lora.safetensors"
    assert meta["mask_weighted_loss"] == "true"
    assert meta["snr_gamma"] == "5.0"
    assert meta["resolution"] == "576x768"


def test_small_n_fid_advisory_vs_strict_threshold() -> None:
    """FID must be ADVISORY_SMALL_N (passed=None) for N<50 and strict PASS/FAIL for N>=50."""
    # Small val set (N=8): mathematically inflated FID should NOT hard-fail overall gates
    g_small = eval_mod.check_gate("fid", 138.42, sample_count=8)
    assert g_small["status"] == "ADVISORY_SMALL_N"
    assert g_small["passed"] is None
    assert g_small["value"] == pytest.approx(138.42)
    assert g_small["small_sample_advisory"] is True
    assert "50" in g_small["note"]

    # Large val set (N=50): enforce <= 12.0 strictly
    g_large_fail = eval_mod.check_gate("fid", 24.5, sample_count=50)
    assert g_large_fail["status"] == "FAIL"
    assert g_large_fail["passed"] is False

    g_large_pass = eval_mod.check_gate("fid", 9.4, sample_count=50)
    assert g_large_pass["status"] == "PASS"
    assert g_large_pass["passed"] is True


def test_evaluate_vton_metrics_dry_run_passes() -> None:
    """`evaluate_vton_metrics.py --dry-run` must succeed cleanly and keep FID advisory on N=3."""
    report_path = TMP_ROOT / "pytest_eval_dry_run_report.json"
    env = os.environ.copy()
    env["TEMP"] = str(TMP_ROOT)
    env["TMP"] = str(TMP_ROOT)
    env["HF_HUB_OFFLINE"] = "1"
    env["TRANSFORMERS_OFFLINE"] = "1"

    proc = subprocess.run(
        [
            sys.executable,
            str(VTON_TRAIN_DIR / "evaluate_vton_metrics.py"),
            "--dry-run",
            "--report-path",
            str(report_path),
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert proc.returncode == 0, f"stderr={proc.stderr}\nstdout={proc.stdout}"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["status"] == "PASS"
    assert report["all_evaluated_gates_passed"] is True
    assert report["acceptance_gates"]["ssim"]["status"] == "PASS"
    assert report["acceptance_gates"]["delta_e_lab"]["status"] == "PASS"
    assert report["acceptance_gates"]["ghosting_score"]["status"] == "PASS"
    fid_gate = report["acceptance_gates"]["fid"]
    assert fid_gate["status"] in ("ADVISORY_SMALL_N", "SKIPPED_OPTIONAL_GPU")
    assert fid_gate["passed"] is None


# ==============================================================================
# 3. Kaggle Notebook v2 JSON & AST Validity Tests
# ==============================================================================


def test_kaggle_notebook_v2_json_ast_and_defaults() -> None:
    """Notebook must be valid JSON, contain no metadata.kaggle, parse via ast.parse, and enforce v2 defaults."""
    raw = NOTEBOOK_PATH.read_text(encoding="utf-8")
    nb = json.loads(raw)

    assert "cells" in nb and len(nb["cells"]) >= 8
    assert "kaggle" not in nb.get("metadata", {}), "metadata.kaggle must NOT be present"

    code_sources: list[str] = []
    for idx, cell in enumerate(nb["cells"]):
        if cell.get("cell_type") == "code":
            src = "".join(cell.get("source", []))
            code_sources.append(src)
            # Every Python code cell must parse cleanly as pure Python AST (zero IPython !bang syntax errors)
            ast.parse(src, filename=f"{NOTEBOOK_PATH.name}#cell-{idx}")

    joined = "\n".join(code_sources)
    required_snippets = [
        "WIDTH = 576",
        "HEIGHT = 768",
        "BATCH_SIZE = 2",
        "GRAD_ACCUM = 2",
        "MAX_TRAIN_STEPS = 700",
        "WARMUP_STEPS = 70",
        "VAL_EVERY_STEPS = 350",
        "SAVE_EVERY_STEPS = 350",
        "SNR_GAMMA = 5.0",
        "USE_MASK_WEIGHTED_LOSS = True",
        "WARM_START_FROM_BUNDLE_LORA = True",
        "WARM_START_LR = 5e-5",
        "COLD_START_LR = 1e-4",
        "--dresscode-dir",
        "base_lora",
        "tryvibe_catvton_lora.safetensors",
        "ADVISORY_SMALL_N",
    ]
    for snippet in required_snippets:
        assert snippet in joined, f"Missing expected v2 notebook snippet: {snippet!r}"


# ==============================================================================
# 4. A/B VTON Inspector CLI Tests
# ==============================================================================


def test_ab_compare_vton_dry_run_produces_contact_sheet_and_json() -> None:
    """scripts/ab-compare-vton.py --dry-run must produce valid contact sheet + JSON report on D:."""
    out_dir = TMP_ROOT / "pytest_ab_compare_dry_run"
    out_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["TEMP"] = str(TMP_ROOT)
    env["TMP"] = str(TMP_ROOT)

    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "ab-compare-vton.py"),
            "--dry-run",
            "--output-dir",
            str(out_dir),
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert proc.returncode == 0, f"stderr={proc.stderr}\nstdout={proc.stdout}"
    report_path = out_dir / "ab_compare_report.json"
    sheet_path = out_dir / "ab_contact_sheet.png"
    assert report_path.is_file()
    assert sheet_path.is_file()

    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["status"] == "PASS"
    assert report["samples_compared"] == 3
    deltas = report["deltas_vs_baseline"]["Candidate_LoRA_v2"]
    # Candidate should improve SSIM (> 0), reduce ΔE (< 0), and reduce Ghosting (< 0)
    assert deltas["delta_ssim"] > 0.0
    assert deltas["delta_e_2000"] < 0.0
    assert deltas["delta_ghosting_score"] < 0.0
