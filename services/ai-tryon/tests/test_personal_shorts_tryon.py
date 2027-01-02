from __future__ import annotations

import base64
import io
from dataclasses import replace
from typing import Any
from unittest.mock import AsyncMock

import numpy as np
from PIL import Image

from app.config import REPO_ROOT
from app.providers.base import TryOnGenerationRequest, TryOnGenerationResult
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer
from tests.conftest import StubSuccessVtonProvider, make_synthetic_garment_rgba_bytes

WALL_RGB = (120, 150, 175)


class EchoProvider(StubSuccessVtonProvider):
    """Returns the person picture it was given, so only our own preparation shows in the result."""

    async def synthesize(
        self, request: TryOnGenerationRequest, *, precomputed_pose: Any = None
    ) -> TryOnGenerationResult:
        result = await super().synthesize(request, precomputed_pose=precomputed_pose)
        return replace(result, result_bytes=request.person_bytes or b"", content_type="image/png")


def _customer_photo() -> Image.Image:
    """Studio model in long trousers, smaller and off-centre in front of a coloured wall."""
    with Image.open(REPO_ROOT / "apps/storefront/public/studio-looks/model-male-base.webp") as im:
        person = im.convert("RGBA").resize((560, 840), Image.Resampling.LANCZOS)
    photo = Image.new("RGBA", (768, 1024), (*WALL_RGB, 255))
    photo.alpha_composite(person, (150, 150))
    return photo.convert("RGB")


async def _run(name: str, *, db: Any, cache_quota: Any, minio: Any) -> tuple[TryOnGenerationRequest, np.ndarray]:
    provider = EchoProvider()
    worker = TryOnWorkerConsumer(
        rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
        provider=provider,
        cache_quota=cache_quota,
        db=db,
        minio=minio,
    )
    worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]
    store = AsyncMock(return_value="results/x.webp")
    worker._store_session_result = store  # type: ignore[method-assign]
    buf = io.BytesIO()
    _customer_photo().save(buf, format="PNG")
    await minio.put_object_bytes(key="uploads/p.png", data=buf.getvalue(), content_type="image/png")
    garment_url = "data:image/png;base64," + base64.b64encode(make_synthetic_garment_rgba_bytes()).decode("ascii")
    await worker.execute_session(
        TryOnQueuedTask(
            session_id=f"s-{len(name)}",
            temp_image_id="t",
            object_key="uploads/p.png",
            cache_hash="h",
            mode="SINGLE",
            upper_product_id=None,
            upper_variant_id=None,
            lower_product_id="p",
            lower_variant_id="v",
            one_piece_product_id=None,
            one_piece_variant_id=None,
            user_id="u",
            guest_session_id=None,
            ip_address="127.0.0.1",
            loyalty_tier=None,
            correlation_id="c",
            is_stage2=True,
            cache_key="k",
            pose_landmarks=[{"index": 0, "x": 0.5, "y": 0.1, "visibility": 0.9}],
            garments=(
                {
                    "productId": "p",
                    "variantId": "v",
                    "slot": "lower",
                    "name": name,
                    "garmentCategory": "LOWER",
                    "garmentImageUrl": garment_url,
                },
            ),
        )
    )
    with Image.open(io.BytesIO(store.await_args.args[1])) as out:
        return provider.calls[0], np.asarray(out.convert("RGB"), dtype=int)


async def test_shorts_replace_long_trousers_and_keep_the_photo(
    isolated_db: Any, memory_cache_quota: Any, fake_minio: Any
) -> None:
    deps = {"db": isolated_db, "cache_quota": memory_cache_quota, "minio": fake_minio}
    photo = np.asarray(_customer_photo(), dtype=int)

    request, result = await _run("Quần Short Kaki Nam", **deps)
    assert request.vision_hints == {"sleeveStyleHint": "short_sleeve"}
    assert request.skip_person_enhance is True
    assert request.pose_landmarks is None
    # Face and wall stay the customer's own.
    assert np.abs(result[:420] - photo[:420]).mean() < 2.0
    # Trouser legs became skin (clearly warmer than before), with the wall, not studio white, between them.
    shin = result[760:800, 340:520]
    assert ((shin[:, :, 0] - shin[:, :, 2]) > 30).mean() > 0.3
    assert (np.abs(shin - np.array(WALL_RGB)).max(axis=2) < 30).mean() > 0.1
    assert (shin.min(axis=2) > 225).mean() < 0.02


async def test_long_trousers_are_sent_untouched(
    isolated_db: Any, memory_cache_quota: Any, fake_minio: Any
) -> None:
    request, _ = await _run(
        "Quần Tây Ống Đứng", db=isolated_db, cache_quota=memory_cache_quota, minio=fake_minio
    )
    assert request.vision_hints is None
    assert request.skip_person_enhance is False
    assert request.pose_landmarks is not None
