from __future__ import annotations

import io
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import cv2
import numpy as np
import pytest
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import GUIDED_FAST_TIMESTEPS, CatVtonLocal4GbEngine, WorkerReadinessSnapshot
from app.config import WorkerSettings
from app.garment_guide import build_garment_guide
from app.mask_generator import MaskGenerationResult

W, H = 576, 768
BLUE, RED, GREEN, WHITE = (30, 60, 170), (210, 30, 40), (40, 120, 60), (255, 255, 255)
SKIN, SHIRT, PANTS, WALL = (205, 160, 130), (240, 235, 215), (120, 100, 80), (150, 170, 160)
# Shoulders, elbows, wrists, hips, knees, ankles of a person facing the camera
JOINTS = {
    9: (298, 110), 10: (278, 110), 11: (360, 170), 12: (216, 170), 13: (378, 285), 14: (198, 285),
    15: (376, 385), 16: (200, 385), 23: (326, 380), 24: (250, 380), 25: (328, 535), 26: (248, 535), 27: (326, 680), 28: (250, 680),
}  # fmt: skip
POSE = {i: (float(x), float(y), 0.99) for i, (x, y) in JOINTS.items()}


def _person() -> tuple[np.ndarray, np.ndarray]:
    """Flat-coloured person in a short-sleeved shirt and trousers, with its clothing map."""
    rgb, parse = np.full((H, W, 3), WALL, np.uint8), np.zeros((H, W), np.uint8)

    def draw(label: int, color: tuple[int, int, int], *polygon: tuple[int, int]) -> None:
        for target, value in ((rgb, color), (parse, label)):
            cv2.fillPoly(target, [np.array(polygon, np.int32)], value)

    for label, joints in ((14, (12, 14, 16)), (15, (11, 13, 15))):
        for a, b in zip(joints, joints[1:]):
            for target, value in ((rgb, SKIN), (parse, label)):
                cv2.line(target, JOINTS[a], JOINTS[b], value, 30)
    draw(6, PANTS, (220, 340), (356, 340), (358, 690), (298, 690), (288, 420), (278, 690), (218, 690))
    draw(4, SHIRT, (255, 150), (321, 150), (372, 172), (392, 262), (356, 266), (352, 350), (224, 350), (220, 266), (184, 262), (204, 172))
    draw(11, SKIN, (262, 50), (314, 50), (314, 152), (262, 152))
    draw(2, (30, 25, 20), (258, 30), (318, 30), (318, 58), (258, 58))
    return rgb, parse


def _tee() -> np.ndarray:
    flat = np.full((H, W, 3), WHITE, np.uint8)
    body = [(240, 150), (336, 150), (420, 185), (520, 330), (440, 380), (410, 330), (410, 640), (166, 640), (166, 330), (136, 380), (56, 330), (156, 185)]
    cv2.fillPoly(flat, [np.array(body, np.int32)], BLUE)
    cv2.rectangle(flat, (258, 290), (318, 350), RED, -1)
    return flat


def _trousers() -> np.ndarray:
    flat = np.full((H, W, 3), WHITE, np.uint8)
    cv2.fillPoly(flat, [np.array([(190, 60), (386, 60), (420, 720), (316, 720), (288, 290), (260, 720), (156, 720)], np.int32)], GREEN)
    return flat


def _is(picture: np.ndarray, color: tuple[int, int, int]) -> np.ndarray:
    return np.abs(picture.astype(int) - color).max(axis=2) < 45


def _build(garment: np.ndarray, cloth_type: str, **changes: Any) -> tuple[np.ndarray, np.ndarray] | None:
    person, parse = _person()
    worn = np.isin(parse, (6,) if cloth_type == "lower" else (4, 14, 15)).astype(np.uint8) * 255
    mask = cv2.dilate(worn, np.ones((33, 33), np.uint8)) & np.where(parse == 11, 0, 255).astype(np.uint8)
    args = {"person": person, "garment": garment, "mask": mask, "parse": parse, "pose": POSE, "cloth_type": cloth_type, **changes}
    return build_garment_guide(**args)


def test_top_lands_on_the_body_with_its_print_and_sleeves() -> None:
    person, parse = _person()
    built = _build(_tee(), "upper")
    assert built is not None
    guide, area = built

    ys, xs = np.nonzero(_is(guide, RED))
    assert abs(xs.mean() - 288) < 10 and 210 < ys.mean() < 300  # chest print sits on the chest
    for shoulder, elbow in ((12, 14), (11, 13)):  # both sleeves follow the upper arm
        x, y = np.average([JOINTS[shoulder], JOINTS[elbow]], axis=0, weights=[0.6, 0.4]).astype(int)
        assert _is(guide, BLUE)[y, x]
    assert not _is(guide, SHIRT)[parse == 4].any()  # nothing of the old shirt is left
    head = (parse == 11) & (np.arange(H)[:, None] < 130)
    assert np.array_equal(guide[head], person[head])
    assert np.array_equal(guide[600:], person[600:])
    for wrist, elbow in ((16, 14), (15, 13)):  # the bare forearms are the customer's own and stay untouched
        x, y = np.mean([JOINTS[wrist], JOINTS[elbow]], axis=0).astype(int)
        assert area[y, x] == 0 and np.array_equal(guide[y, x], person[y, x])
    assert area[250, 288] == 255


def test_long_sleeves_reach_the_hand() -> None:
    jumper = np.full((H, W, 3), WHITE, np.uint8)
    half = [(288, 150), (336, 150), (420, 185), (540, 600), (470, 625), (410, 380), (410, 640), (288, 640)]
    for side in (half, [(W - x, y) for x, y in half]):
        cv2.fillPoly(jumper, [np.array(side, np.int32)], BLUE)
    person, parse = _person()
    for wrist, label in ((16, 14), (15, 15)):  # worn cuffs hang over the wrist, the hands show further down
        x, y = JOINTS[wrist]
        parse[parse == label] = 4
        person[y : y + 60, x - 15 : x + 16], parse[y : y + 60, x - 15 : x + 16] = SKIN, label
        person[y : y + 38, x - 15 : x + 16], parse[y : y + 38, x - 15 : x + 16] = SHIRT, 4
    mask = np.where(parse == 11, 0, 255).astype(np.uint8)
    built = _build(jumper, "upper", person=person, parse=parse, mask=mask)
    assert built is not None
    for wrist in (16, 15):
        x, y = JOINTS[wrist]
        assert _is(built[0], BLUE)[y : y + 38, x].all()


def test_trousers_follow_both_legs_down_to_the_ankles() -> None:
    person, parse = _person()
    built = _build(_trousers(), "lower")
    assert built is not None
    guide, _ = built
    green = _is(guide, GREEN)
    for joint in (25, 26):
        assert green[JOINTS[joint][1], JOINTS[joint][0]]
    assert green[665:690].any() and not green[:330].any()
    assert np.array_equal(guide[parse == 4], person[parse == 4])


def test_returns_none_when_photo_or_pose_is_not_clear() -> None:
    raised = {**POSE, 15: (330.0, 200.0, 0.99)}
    hidden = {**POSE, 27: (326.0, 680.0, 0.1)}
    sideways = {**POSE, 11: (300.0, 170.0, 0.99), 12: (276.0, 170.0, 0.99)}
    # What the storefront sends when it could not find a pose, also with the shoulders the other way round
    guess = {9: (0.475, 0.24), 10: (0.525, 0.24), 11: (0.34, 0.35), 12: (0.66, 0.35), 13: (0.27, 0.55), 14: (0.73, 0.55),
             15: (0.28, 0.73), 16: (0.72, 0.73), 23: (0.39, 0.74), 24: (0.61, 0.74)}  # fmt: skip
    guessed = {i: (x * W, y * H, 0.9) for i, (x, y) in guess.items()}
    mirrored = {i: ((1 - x) * W, y * H, 0.9) for i, (x, y) in guess.items()}
    tank, shorts, cutout = _tee(), _trousers(), _tee()
    tank[:, :166] = tank[:, 411:] = WHITE
    shorts[330:] = WHITE
    cutout[:, 330:] = WHITE
    assert _build(_tee(), "upper", pose={}) is None
    assert _build(_tee(), "upper", pose=raised) is None
    assert _build(_tee(), "upper", pose=guessed) is None
    assert _build(_tee(), "upper", pose=mirrored) is None
    assert _build(_tee(), "upper", pose=sideways) is None
    assert _build(_trousers(), "lower", pose=hidden) is None
    _, parse = _person()
    assert _build(_trousers(), "lower", parse=np.where(parse == 6, 7, parse).astype(np.uint8)) is None  # a dress
    backpack, rolled = parse.copy(), parse.copy()
    backpack[210:380, 130:182] = 4  # SegFormer calls a backpack a top
    rolled[262:350, 180:396][np.isin(parse[262:350, 180:396], (14, 15))] = 4
    assert _build(_tee(), "upper", parse=backpack) is None
    assert _build(_tee(), "upper", parse=rolled) is None
    assert _build(tank, "upper") is None
    assert _build(shorts, "lower") is None
    assert _build(cutout, "upper") is None
    assert _build(_tee(), "overall") is None


@pytest.mark.parametrize(("quality_mode", "with_pose", "steps"), [("fast", True, 4), ("fast", False, 8), ("hd", True, 16)])
def test_engine_starts_from_the_guide_only_for_fast_renders_with_a_pose(
    tmp_path: Path, quality_mode: str, with_pose: bool, steps: int
) -> None:
    torch = pytest.importorskip("torch")
    diffusers = pytest.importorskip("diffusers")
    person, parse = _person()
    settings = WorkerSettings(_env_file=None, local_vton_models_dir=str(tmp_path), local_vton_tmp_dir=str(tmp_path))
    engine = CatVtonLocal4GbEngine(settings=settings)
    seen: dict[str, Any] = {"encoded": [], "timesteps": [], "first": None}

    class _Vae:
        config = SimpleNamespace(scaling_factor=1.0)

        def to(self, *_a: Any, **_k: Any) -> _Vae:
            return self

        def encode(self, x: Any) -> Any:
            seen["encoded"].append(x)
            small = torch.nn.functional.avg_pool2d(x.float(), 8)
            return SimpleNamespace(latent_dist=SimpleNamespace(mode=lambda: torch.cat([small, small[:, :1]], dim=1)))

        def decode(self, z: Any, return_dict: bool = True) -> tuple[Any]:
            return (torch.zeros((1, 3, z.shape[2] * 8, z.shape[3] * 8)),)

    class _Unet:
        def to(self, *_a: Any, **_k: Any) -> _Unet:
            return self

        def __call__(self, sample: Any, timestep: Any, **_k: Any) -> tuple[Any]:
            seen["timesteps"].append(int(timestep))
            if seen["first"] is None:
                seen["first"] = sample[:, :4]
            return (torch.zeros_like(sample[:, :4]),)

    scheduler = diffusers.DPMSolverMultistepScheduler(
        beta_start=0.00085, beta_end=0.012, beta_schedule="scaled_linear", solver_order=1
    )
    pipe = SimpleNamespace(vae=_Vae(), unet=_Unet(), scheduler=scheduler, text_encoder=None)
    ready = WorkerReadinessSnapshot(
        ok=True, mode="SELF_HOSTED_OFFLINE", gpu_name="MPS", vram_total_mb=4096, vram_free_mb=4096, cuda_available=False,
        mps_available=True, device_backend="mps", weights_ready=True, pipeline_loaded=True, lora_loaded=False,
        segformer_onnx_ready=True, infer_resolution="576x768", idle_unload_seconds=90,
    )  # fmt: skip
    worn = cv2.dilate(np.isin(parse, (4, 14, 15)).astype(np.uint8) * 255, np.ones((33, 33), np.uint8))
    mask = MaskGenerationResult(
        binary_mask=worn, soft_mask=worn.astype(np.float32) / 255, face_protect_mask=np.zeros_like(worn),
        mask_pil=Image.fromarray(worn), backend="segformer_onnx", cloth_type="upper", masked_ratio=0.3,
        face_protected_pixels=0, parse_map=parse,
    )  # fmt: skip

    def png(rgb: np.ndarray) -> bytes:
        buf = io.BytesIO()
        Image.fromarray(rgb).resize((768, 1024), Image.Resampling.NEAREST).save(buf, format="PNG")
        return buf.getvalue()

    def on_cpu(num_inference_steps: int | None = None, device: Any = None, timesteps: list[int] | None = None) -> None:
        diffusers.DPMSolverMultistepScheduler.set_timesteps(scheduler, num_inference_steps, timesteps=timesteps)

    real_to = torch.Tensor.to
    cpu = lambda v: torch.device("cpu") if str(v).startswith("mps") else v  # noqa: E731
    with (
        patch.object(engine, "inspect_readiness", return_value=ready),
        patch.object(engine, "_resolve_torch_device", return_value=torch.device("mps")),
        patch.object(engine, "_resolve_infer_dimensions", return_value=(W, H)),
        patch.object(engine, "_release_ollama_vram_if_needed"),
        patch.object(engine, "_ensure_pipeline_loaded", return_value=pipe),
        patch.object(engine.mask_generator, "generate", return_value=mask),
        patch.object(torch, "mps", SimpleNamespace(empty_cache=lambda: None, current_allocated_memory=lambda: 0, driver_allocated_memory=lambda: 0), create=True),
        patch.object(torch.Tensor, "to", lambda t, *a, **k: real_to(t, *map(cpu, a), **{n: cpu(v) for n, v in k.items()})),
        patch.object(scheduler, "set_timesteps", on_cpu),
    ):
        out = engine._synthesize_sync(
            person_bytes=png(person), garment_bytes=png(_tee()), cloth_type="upper", quality_mode=quality_mode,
            pose_landmarks=[{"index": i, "x": x / W, "y": y / H, "visibility": v} for i, (x, y, v) in POSE.items()] if with_pose else None,
        )  # fmt: skip

    guided = steps == len(GUIDED_FAST_TIMESTEPS)
    assert out.steps_used == steps
    assert len(seen["timesteps"]) == steps * 2  # one pass with the garment, one without
    assert len(seen["encoded"]) == (3 if guided else 2)
    if guided:
        assert seen["timesteps"][::2] == list(GUIDED_FAST_TIMESTEPS)
        # The first latent is the guide picture plus noise, so the blue shirt is already in it
        blue_minus_red = (seen["first"][0, 2] - seen["first"][0, 0])[:H // 8].float().numpy()
        assert blue_minus_red[30:42, 28:44].mean() > blue_minus_red[30:42, :12].mean()
    else:
        assert seen["timesteps"][0] > max(GUIDED_FAST_TIMESTEPS)
