from __future__ import annotations

import hashlib
import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from pydantic import ValidationError

from app.api.tryon_v1 import SynthesizeRequestBody
from app.cache_quota.quota import (
    TRYON_V2_CACHE_PIPELINE_EPOCH,
    compute_v2_cache_key,
    compute_v2_step1_cache_key,
    format_garment_variant_pair,
    sort_garments_physically,
)
from app.providers.base import (
    TryOnGenerationRequest,
    normalize_quality_mode,
    resolve_quality_mode_steps,
)
from app.providers.local_gpu_provider import (
    LocalGpuVtonProvider,
    validate_loopback_ollama_url,
)
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer
from tests.conftest import (
    StubSuccessVtonProvider,
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)

_RealAsyncClient = httpx.AsyncClient

_GARMENTS: list[dict[str, Any]] = [
    {"productId": "p-top", "variantId": "v-top", "slot": "upper"},
    {"productId": "p-bottom", "variantId": "v-bottom", "slot": "lower"},
]
_SHA = "A" * 64


def _mock_transport_client_factory(handler: Any) -> Any:
    """Build an `httpx.AsyncClient` replacement routing every request through `MockTransport`."""

    def _factory(*_args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs.pop("transport", None)
        return _RealAsyncClient(transport=httpx.MockTransport(handler), **kwargs)

    return _factory


class TestQualityModeStepsAndRequestBody:
    def test_fast_12_hd_20_and_body_aliases(self) -> None:
        assert resolve_quality_mode_steps("fast") == 8
        assert resolve_quality_mode_steps("hd") == 20
        assert resolve_quality_mode_steps(None) is None
        assert resolve_quality_mode_steps("ultra") is None
        assert normalize_quality_mode(" FAST ") == "fast"

        base = {"privacyConsent": True, "garments": [{"productId": "p1", "variantId": "v1"}]}
        assert SynthesizeRequestBody.model_validate(base).quality_mode is None
        assert SynthesizeRequestBody.model_validate({**base, "qualityMode": "fast"}).quality_mode == "fast"
        assert SynthesizeRequestBody.model_validate({**base, "quality_mode": "hd"}).quality_mode == "hd"
        with pytest.raises(ValidationError):
            SynthesizeRequestBody.model_validate({**base, "qualityMode": "ultra"})


class TestQualityModeCacheKeys:
    def test_fast_differs_while_default_and_hd_keep_legacy_hash(self) -> None:
        ordered = sort_garments_physically(_GARMENTS)
        pairs = ",".join(format_garment_variant_pair(g) for g in ordered)
        legacy_canonical = f"{TRYON_V2_CACHE_PIPELINE_EPOCH}|owner-1|{_SHA.lower()}|{pairs}|atelier"
        legacy_key = f"tryon:v2:{hashlib.sha256(legacy_canonical.encode('utf-8')).hexdigest()}"

        k_default = compute_v2_cache_key(
            person_frame_sha256=_SHA, garments=_GARMENTS, owner_key="owner-1"
        )
        k_none = compute_v2_cache_key(
            person_frame_sha256=_SHA, garments=_GARMENTS, owner_key="owner-1", quality_mode=None
        )
        k_hd = compute_v2_cache_key(
            person_frame_sha256=_SHA, garments=_GARMENTS, owner_key="owner-1", quality_mode="hd"
        )
        k_fast = compute_v2_cache_key(
            person_frame_sha256=_SHA, garments=_GARMENTS, owner_key="owner-1", quality_mode="fast"
        )
        assert k_default == k_none == k_hd == legacy_key
        assert k_fast != legacy_key
        assert k_fast.startswith("tryon:v2:")

        s1_default = compute_v2_step1_cache_key(person_frame_sha256=_SHA, step1_garment=_GARMENTS[0])
        s1_hd = compute_v2_step1_cache_key(
            person_frame_sha256=_SHA, step1_garment=_GARMENTS[0], quality_mode="hd"
        )
        s1_fast = compute_v2_step1_cache_key(
            person_frame_sha256=_SHA, step1_garment=_GARMENTS[0], quality_mode="fast"
        )
        assert s1_default == s1_hd
        assert s1_fast != s1_default


class TestQueuedTaskAndConsumerForwarding:
    async def test_task_roundtrip_and_invoke_step_forwards_fast_steps(self) -> None:
        task = TryOnQueuedTask(
            session_id="s-qm-1",
            temp_image_id="t-1",
            object_key="uploads/t-1.png",
            cache_hash="h",
            mode="SINGLE",
            upper_product_id="p1",
            upper_variant_id="v1",
            lower_product_id=None,
            lower_variant_id=None,
            one_piece_product_id=None,
            one_piece_variant_id=None,
            user_id="u1",
            guest_session_id=None,
            ip_address="127.0.0.1",
            loyalty_tier=None,
            correlation_id="c1",
            quality_mode="fast",
        )
        restored = TryOnQueuedTask.from_wire_payload(task.to_wire_envelope())
        assert restored.quality_mode == "fast"
        legacy_dict = task.to_dict()
        legacy_dict.pop("quality_mode")
        assert TryOnQueuedTask.from_dict(legacy_dict).quality_mode is None

        stub = StubSuccessVtonProvider()
        fake_self = SimpleNamespace(provider=stub)
        common: dict[str, Any] = {
            "person_bytes": make_image_bytes(),
            "garment_bytes": make_image_bytes(),
            "garment_url": None,
            "slot": "upper",
            "garment_name": "Ao lua",
            "color_hex": None,
            "color_name": None,
            "lighting_preset": "atelier",
            "pose_landmarks": None,
            "step_order": 1,
            "total_steps": 1,
            "correlation_id": "c1",
        }
        await TryOnWorkerConsumer._invoke_provider_step(fake_self, quality_mode="fast", **common)  # type: ignore[arg-type]
        await TryOnWorkerConsumer._invoke_provider_step(fake_self, **common)  # type: ignore[arg-type]
        assert stub.calls[0].quality_mode == "fast" and stub.calls[0].steps == 8
        assert stub.calls[1].quality_mode is None and stub.calls[1].steps is None


def _webp_response() -> MagicMock:
    resp = MagicMock(status_code=200, headers={"content-type": "image/webp"})
    resp.content = make_image_bytes(width=768, height=1024, fmt="WEBP")
    return resp


class TestLocalGpuProviderQualityPayload:
    async def test_payload_includes_steps_only_when_quality_mode_set(self) -> None:
        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="s",
            gpu_handoff_enabled=False,
        )
        posted: list[dict[str, Any]] = []

        async def _post(url: str, **kwargs: Any) -> MagicMock:
            posted.append({"url": url, "json": kwargs.get("json") or {}})
            return _webp_response()

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=_post)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        base_kwargs: dict[str, Any] = {
            "person_bytes": make_synthetic_portrait_bytes(),
            "garment_bytes": make_synthetic_garment_rgba_bytes(),
        }
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await provider.synthesize(TryOnGenerationRequest(**base_kwargs, quality_mode="fast"))
            await provider.synthesize(TryOnGenerationRequest(**base_kwargs, quality_mode="hd"))
            await provider.synthesize(TryOnGenerationRequest(**base_kwargs))

        assert len(posted) == 3
        assert posted[0]["json"]["qualityMode"] == "fast" and posted[0]["json"]["steps"] == 8
        assert posted[1]["json"]["qualityMode"] == "hd" and posted[1]["json"]["steps"] == 20
        assert "qualityMode" not in posted[2]["json"] and "steps" not in posted[2]["json"]


class TestGpuVramHandoff:
    def _handler(
        self,
        *,
        vram_free_mb: int | None,
        ollama_offline: bool = False,
        recorded: list[tuple[str, str, dict[str, Any] | None]],
    ) -> Any:
        def _handler(request: httpx.Request) -> httpx.Response:
            body: dict[str, Any] | None = None
            if request.content:
                try:
                    body = json.loads(request.content.decode("utf-8"))
                except Exception:
                    body = None
            recorded.append((request.method, str(request.url), body))
            if request.url.port == 11434 and ollama_offline:
                raise httpx.ConnectError("connection refused", request=request)
            path = request.url.path
            if path == "/health":
                payload: dict[str, Any] = {"ok": True, "cudaAvailable": True}
                if vram_free_mb is not None:
                    payload["vramFreeMb"] = vram_free_mb
                return httpx.Response(200, json=payload)
            if path == "/api/ps":
                return httpx.Response(
                    200,
                    json={
                        "models": [
                            {"name": "qwen3:4b", "size": 3_200_000_000, "size_vram": 3_000_000_000},
                            {"name": "nomic-embed-text:latest", "size": 300_000_000, "size_vram": 0},
                        ]
                    },
                )
            if path == "/api/generate":
                return httpx.Response(200, json={"done": True, "done_reason": "unload"})
            if path == "/worker/synthesize-hd":
                return httpx.Response(
                    200,
                    content=make_image_bytes(width=768, height=1024, fmt="WEBP"),
                    headers={"content-type": "image/webp"},
                )
            return httpx.Response(404)

        return _handler

    async def test_evicts_only_gpu_resident_models_when_vram_low(self) -> None:
        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            ollama_base_url="http://127.0.0.1:11434",
            gpu_handoff_enabled=True,
        )
        recorded: list[tuple[str, str, dict[str, Any] | None]] = []
        factory = _mock_transport_client_factory(self._handler(vram_free_mb=900, recorded=recorded))
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", side_effect=factory):
            result = await provider.handoff_gpu_vram_if_needed()

        assert result["attempted"] is True
        assert result["vramFreeMb"] == 900
        assert result["evictedModels"] == ["qwen3:4b"]
        assert result["releasedMb"] == 3_000_000_000 // (1024 * 1024)
        evict_calls = [r for r in recorded if r[1].endswith("/api/generate")]
        assert len(evict_calls) == 1
        assert evict_calls[0][2] == {"model": "qwen3:4b", "keep_alive": 0}
        assert all("nomic-embed-text" not in json.dumps(r[2] or {}) for r in evict_calls)

    async def test_skips_when_enough_vram_or_disabled_or_non_loopback(self) -> None:
        recorded: list[tuple[str, str, dict[str, Any] | None]] = []
        factory = _mock_transport_client_factory(self._handler(vram_free_mb=3500, recorded=recorded))
        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            gpu_handoff_enabled=True,
        )
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", side_effect=factory):
            result = await provider.handoff_gpu_vram_if_needed()
        assert result["attempted"] is False and result["skipped"] == "enough_free_vram"
        assert not any("/api/ps" in r[1] for r in recorded)

        # Auto mode is disabled under pytest (no stray network calls in legacy tests)
        auto_provider = LocalGpuVtonProvider(endpoint_url="http://127.0.0.1:4019")
        assert auto_provider.gpu_handoff_active is False
        assert (await auto_provider.handoff_gpu_vram_if_needed())["skipped"] == "disabled"

        # Non-loopback Ollama URLs are never contacted (SSRF lock)
        assert validate_loopback_ollama_url("http://192.168.1.5:11434") is None
        assert validate_loopback_ollama_url("http://user:pw@127.0.0.1:11434") is None
        assert validate_loopback_ollama_url("http://host.docker.internal:11434/") == "http://host.docker.internal:11434"
        recorded.clear()
        lan_provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            ollama_base_url="http://192.168.1.5:11434",
            gpu_handoff_enabled=True,
        )
        factory_low = _mock_transport_client_factory(self._handler(vram_free_mb=500, recorded=recorded))
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", side_effect=factory_low):
            lan_result = await lan_provider.handoff_gpu_vram_if_needed()
        assert lan_result["evictedModels"] == []
        assert not any("192.168.1.5" in r[1] for r in recorded)

    async def test_ollama_offline_is_fail_soft_and_tryon_still_succeeds(self) -> None:
        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="s",
            ollama_base_url="http://127.0.0.1:11434",
            gpu_handoff_enabled=True,
        )
        recorded: list[tuple[str, str, dict[str, Any] | None]] = []
        factory = _mock_transport_client_factory(
            self._handler(vram_free_mb=None, ollama_offline=True, recorded=recorded)
        )
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", side_effect=factory):
            handoff = await provider.handoff_gpu_vram_if_needed()
            assert handoff["attempted"] is True
            assert handoff["evictedModels"] == []
            assert handoff["ollamaReachable"] is False

            result = await provider.synthesize(
                TryOnGenerationRequest(
                    person_bytes=make_synthetic_portrait_bytes(),
                    garment_bytes=make_synthetic_garment_rgba_bytes(),
                    quality_mode="fast",
                    job_id="job-handoff-1",
                )
            )
        assert result.width == 768 and result.height == 1024
        synth_calls = [r for r in recorded if r[1].endswith("/worker/synthesize-hd")]
        assert len(synth_calls) == 1
        assert synth_calls[0][2] is not None and synth_calls[0][2]["steps"] == 8
