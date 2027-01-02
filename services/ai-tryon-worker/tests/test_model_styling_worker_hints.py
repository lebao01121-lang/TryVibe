from __future__ import annotations

import base64
import io
import sys
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import ENGINE_NAME, CatVtonLocal4GbEngine, SynthesisOutput
from app.config import WorkerSettings
from app.main import WORKER_SECRET_HEADER, create_worker_app


def _make_png(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (512, 680), color).save(buf, format="PNG")
    return buf.getvalue()


def _make_webp() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (768, 1024), (210, 196, 180)).save(buf, format="WEBP", quality=90)
    return buf.getvalue()


def test_worker_accepts_optional_segformer_mask_url_and_garment_slot(tmp_path: Path) -> None:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    settings = WorkerSettings(
        _env_file=None,
        local_vton_worker_port=4019,
        local_vton_worker_secret="secret-tier2-worker",
        local_vton_models_dir=str(models_dir),
        local_vton_tmp_dir=str(tmp_dir),
    )
    engine = CatVtonLocal4GbEngine(settings=settings)
    captured: list[dict[str, Any]] = []

    async def _fake_synthesize(**kwargs: Any) -> SynthesisOutput:
        captured.append(kwargs)
        return SynthesisOutput(
            webp_bytes=_make_webp(),
            width=768,
            height=1024,
            latency_ms=11,
            vram_peak_mb=1200,
            engine=ENGINE_NAME,
            lora_loaded=False,
            mask_backend="segformer_b2",
            cloth_type=str(kwargs.get("cloth_type") or "upper"),
        )

    engine.synthesize = _fake_synthesize  # type: ignore[method-assign]
    app = create_worker_app(settings=settings, engine=engine)

    with TestClient(app) as client:
        resp = client.post(
            "/worker/synthesize-hd",
            headers={WORKER_SECRET_HEADER: "secret-tier2-worker"},
            json={
                "human_image_b64": base64.b64encode(_make_png((240, 236, 230))).decode("ascii"),
                "garment_image_b64": base64.b64encode(_make_png((180, 60, 70))).decode("ascii"),
                "segformerMaskUrl": "http://127.0.0.1:4003/assets/models/female_01_mask.png",
                "garmentSlot": "BOTTOM",
                "qualityMode": "fast",
            },
        )
        assert resp.status_code == 200
        assert resp.headers.get("X-TryOn-Garment-Slot") == "BOTTOM"
        assert len(captured) == 1
        assert captured[0]["cloth_type"] == "lower"
        assert captured[0]["garment_slot"] == "BOTTOM"
        assert (
            captured[0]["segformer_mask_url"]
            == "http://127.0.0.1:4003/assets/models/female_01_mask.png"
        )


def test_short_bottom_knee_mask_cap_side_hand_lock_and_bilinear_logits() -> None:
    import numpy as np
    from app.mask_generator import OfflineAgnosticMaskGenerator

    repo_root = WORKER_ROOT.parents[1]
    onnx_path = repo_root / ".project-data" / "ai-models" / "segformer-clothes" / "segformer_b2_clothes.onnx"
    base_model_path = repo_root / "apps" / "storefront" / "public" / "studio-looks" / "model-male-base.webp"
    if not onnx_path.is_file() or not base_model_path.is_file():
        return

    with Image.open(base_model_path) as raw_im:
        rgba = raw_im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (246, 244, 240, 255))
        person_rgb = Image.alpha_composite(bg, rgba).convert("RGB")

    gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=onnx_path, dilation_px=16)

    # 1. Long trousers vs Shorts knee-capped mask (`is_short_bottom` & cross-HTTP `sleeveStyleHint="short_sleeve"`)
    long_res = gen.generate(person_rgb, cloth_type="lower", vision_hints={"sleeveStyleHint": "long_sleeve"})
    short_res = gen.generate(person_rgb, cloth_type="lower", vision_hints={"sleeveStyleHint": "short_sleeve"})
    h, w = short_res.binary_mask.shape

    assert int(np.count_nonzero(long_res.binary_mask[int(0.72 * h) :, :])) > 500
    assert int(np.count_nonzero(short_res.binary_mask[int(0.67 * h) :, :])) == 0
    assert float(short_res.soft_mask[int(0.68 * h) :, :].max()) == 0.0

    # 2. Side-Hand Skin Lock protects hanging hands (`y in [0.48*H .. 0.54*H]`) on BOTH `upper` and `lower`!
    upper_res = gen.generate(person_rgb, cloth_type="upper")
    hand_slice = slice(int(0.48 * h), int(0.54 * h))
    # Left & right outer hand zones of ATELIER_MALE_01 (`x < 0.40*W` and `x > 0.60*W`)
    for res_label, mask_res in (("upper", upper_res), ("lower_long", long_res), ("lower_short", short_res)):
        left_hand_prot = int(np.count_nonzero(mask_res.face_protect_mask[hand_slice, : int(0.40 * w)]))
        right_hand_prot = int(np.count_nonzero(mask_res.face_protect_mask[hand_slice, int(0.60 * w) :]))
        assert left_hand_prot >= 80, res_label
        assert right_hand_prot >= 80, res_label

    # 3. Straight lateral thigh seam on shorts: zero rabbit-ear lateral bulge below hands (`y ~ 0.56..0.59*H`)
    mid_hand_xs = np.where(short_res.binary_mask[int(0.49 * h) : int(0.53 * h), :] > 0)[1]
    below_hand_xs = np.where(short_res.binary_mask[int(0.55 * h) : int(0.59 * h), :] > 0)[1]
    if len(mid_hand_xs) >= 16 and len(below_hand_xs) >= 16:
        assert int(below_hand_xs.min()) >= int(mid_hand_xs.min()) - 3
        assert int(below_hand_xs.max()) <= int(mid_hand_xs.max()) + 3


def test_pad_rgb_preserve_aspect_preserves_white_shirt_and_light_grey_shorts_studio_cards() -> None:
    """Pre-formatted 768x1024 white-on-pearl and light-grey-on-white cards must never be eaten by floodfill."""
    import numpy as np
    from app.catvton_engine import _pad_rgb_preserve_aspect

    # White shirt `(248, 248, 250)` with tiny dark collar tag on `(240, 240, 242)` pearl card
    white_shirt_card = np.full((1024, 768, 3), (240, 240, 242), dtype=np.uint8)
    white_shirt_card[120:880, 90:678] = (248, 248, 250)
    white_shirt_card[160:190, 360:408] = (90, 92, 95)
    buf_w = io.BytesIO()
    Image.fromarray(white_shirt_card, mode="RGB").save(buf_w, format="PNG")
    out_w = np.asarray(_pad_rgb_preserve_aspect(buf_w.getvalue(), (576, 768)))
    # Chest & sleeves remain bright white `(>245)`, NOT zoomed collar tag!
    assert float(out_w[380:480, 220:356].mean()) > 245.0

    # Light-grey shorts `(224, 224, 222)` proportioned inside `(460, 560)` on `#FFFFFF`
    grey_short_card = np.full((1024, 768, 3), 255, dtype=np.uint8)
    grey_short_card[260:760, 170:598] = (224, 224, 222)
    grey_short_card[270:320, 510:525] = (110, 42, 48)
    buf_s = io.BytesIO()
    Image.fromarray(grey_short_card, mode="RGB").save(buf_s, format="PNG")
    out_s = np.asarray(_pad_rgb_preserve_aspect(buf_s.getvalue(), (576, 768)))
    assert 218.0 <= float(np.median(out_s[380:480, 220:356])) <= 230.0
    assert float(out_s[40, 288].mean()) >= 253.0


def test_closed_outerwear_disables_v_shawl_and_flatlay_shorts_preserve_cross_slot_false_positives() -> None:
    """[VTON-2] Closed outerwear skips sternum V-strip; [VTON-3] 0%-human flat-lay shorts keep Class 4."""
    import numpy as np
    from app.garment_scanner import GarmentScanner
    from app.mask_generator import OfflineAgnosticMaskGenerator

    h, w = 768, 576
    inner_top = np.zeros((h, w), dtype=np.uint8)
    inner_top[200:500, 180:396] = 255

    # Closed zipped bomber/hoodie garment card (uniform charcoal across center & sides) -> 0 V-strip!
    closed_jacket = np.full((768, 576, 3), 255, dtype=np.uint8)
    closed_jacket[120:640, 90:486] = (72, 76, 82)
    v_closed = OfflineAgnosticMaskGenerator._build_outerwear_inner_top_v_strip(
        frame_hw=(h, w),
        inner_top_mask=inner_top,
        pose_pts={},
        garment_image=closed_jacket,
    )
    assert int(np.count_nonzero(v_closed)) == 0

    # Open-front blazer card (`#FFFFFF` center chest gap) -> compact upper collar notch (`<= 0.18 * torso_h`)!
    open_jacket = closed_jacket.copy()
    open_jacket[140:620, 250:326] = 255
    v_open = OfflineAgnosticMaskGenerator._build_outerwear_inner_top_v_strip(
        frame_hw=(h, w),
        inner_top_mask=inner_top,
        pose_pts={},
        garment_image=open_jacket,
    )
    v_ys = np.where(v_open > 0)[0]
    assert len(v_ys) > 0 and (int(v_ys.max()) - 200) <= int(0.19 * 300)

    # Pure flat-lay (`0.0%` human) shorts where SegFormer mislabels upper half as Class 4
    fl_rgb = np.full((480, 480, 3), 248, dtype=np.uint8)
    fl_rgb[120:360, 120:360] = (205, 192, 174)
    fl_pred = np.zeros((480, 480), dtype=np.uint8)
    fl_pred[120:220, 120:360] = 4  # False-positive Class 4 on upper shorts waistband
    fl_pred[220:360, 120:360] = 6  # Class 6 on lower shorts legs
    buf_fl = io.BytesIO()
    Image.fromarray(fl_rgb, mode="RGB").save(buf_fl, format="PNG")
    scanner = GarmentScanner(
        mask_generator=OfflineAgnosticMaskGenerator(segformer_onnx_path=None),
        predict_fn=lambda _img: (fl_pred, 18),
    )
    res_fl = scanner.scan_garment(buf_fl.getvalue(), hint_slot="lower")
    assert res_fl.detected_slot == "lower"
    assert res_fl.coverage_ratio >= 0.22
