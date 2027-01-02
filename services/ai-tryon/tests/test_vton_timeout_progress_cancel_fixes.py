from __future__ import annotations

import asyncio
import base64
import json
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from app.cache_quota.quota import TryOnCacheQuota
from app.config import Settings
from app.db.database import TryOnDatabase
from app.db.models import TempUserImage, TryOnJob, TryOnSession, utcnow
from app.main import create_app
from app.providers.auto_provider import CompositeVtonRouter
from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    LocalVtonWorkerOfflineError,
    TryOnGenerationRequest,
    TryOnGenerationResult,
)
from app.providers.circuit_breaker import ProviderCircuitBreaker
from app.providers.local_gpu_provider import (
    WORKER_JOB_ID_HEADER,
    LocalGpuVtonProvider,
)
from app.services.ollama_vision_inspector import (
    HEURISTIC_FALLBACK_MODEL,
    OllamaVisionInspector,
)
from app.workers.consumer import (
    TRYON_PREFETCH_COUNT,
    TryOnQueuedTask,
    TryOnWorkerConsumer,
)
from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


async def _seed_stage2_session(
    db: TryOnDatabase,
    minio: FakeMinioStorageClient,
    *,
    session_id: str,
    user_id: str = "u-fix-1",
    ip_address: str = "10.10.0.5",
) -> tuple[str, str]:
    portrait_b = make_synthetic_portrait_bytes()
    garment_b = make_synthetic_garment_rgba_bytes()
    g_data_uri = "data:image/png;base64," + base64.b64encode(garment_b).decode("ascii")
    obj_key = f"uploads/{session_id}.png"
    minio.seed_object(obj_key, portrait_b, content_type="image/png")

    now = utcnow()
    async with db.session() as db_sess:
        img_id = f"img-{session_id}"
        db_sess.add(
            TempUserImage(
                id=img_id,
                user_id=user_id,
                ip_address=ip_address,
                source="STATIC_UPLOAD",
                minio_object_key=obj_key,
                sha256_hash="a" * 64,
                pose_score=0.98,
                privacy_consent=True,
                expires_at=now + timedelta(minutes=15),
            )
        )
        await db_sess.flush()
        db_sess.add(
            TryOnSession(
                id=session_id,
                user_id=user_id,
                temp_image_id=img_id,
                mode="SINGLE",
                upper_product_id="prod-1",
                status="QUEUED",
                total_steps=1,
                expires_at=now + timedelta(minutes=15),
            )
        )
        await db_sess.flush()
        db_sess.add(
            TryOnJob(
                id=f"job-{session_id}-1",
                session_id=session_id,
                step_order=1,
                product_id="prod-1",
                garment_category="UPPER",
                cache_hash="a" * 64,
                status="QUEUED",
            )
        )
        await db_sess.commit()
    return obj_key, g_data_uri


def _build_stage2_task(
    *,
    session_id: str,
    object_key: str,
    garment_uri: str,
    user_id: str = "u-fix-1",
    ip_address: str = "10.10.0.5",
) -> TryOnQueuedTask:
    return TryOnQueuedTask(
        session_id=session_id,
        temp_image_id=f"img-{session_id}",
        object_key=object_key,
        cache_hash="a" * 64,
        mode="SINGLE",
        upper_product_id="prod-1",
        upper_variant_id="v1",
        lower_product_id=None,
        lower_variant_id=None,
        one_piece_product_id=None,
        one_piece_variant_id=None,
        user_id=user_id,
        guest_session_id=None,
        ip_address=ip_address,
        loyalty_tier="BRONZE",
        correlation_id=f"corr-{session_id}",
        is_stage2=True,
        cache_key=f"tryon:v2:{session_id}",
        person_frame_sha256="a" * 64,
        lighting_preset="atelier",
        garments=(
            {
                "slot": "upper",
                "productId": "prod-1",
                "variantId": "v1",
                "garmentImageUrl": garment_uri,
            },
        ),
    )


class TestLocalGpuProviderDistinctErrorsAndCancel:
    async def test_read_and_write_timeout_emit_504_timeout_and_trigger_worker_cancel(
        self,
    ) -> None:
        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="secret-dev",
        )
        req = TryOnGenerationRequest(
            person_bytes=make_synthetic_portrait_bytes(),
            garment_bytes=make_synthetic_garment_rgba_bytes(),
            job_id="job-timeout-42",
        )

        posted_calls: list[dict[str, Any]] = []

        async def _post(url: str, **kwargs: Any) -> MagicMock:
            posted_calls.append({"url": url, "headers": kwargs.get("headers") or {}, "json": kwargs.get("json")})
            if url.endswith("/worker/synthesize-hd"):
                raise httpx.ReadTimeout("worker read timed out")
            return MagicMock(status_code=200, content=b'{"jobId":"job-timeout-42","cancelled":true}')

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=_post)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            with pytest.raises(LocalVtonWorkerOfflineError) as exc_info:
                await provider.synthesize(req)

        assert exc_info.value.code == "LOCAL_VTON_TIMEOUT"
        assert exc_info.value.status_code == 504
        assert len(posted_calls) == 2
        assert posted_calls[0]["url"] == "http://127.0.0.1:4019/worker/synthesize-hd"
        assert posted_calls[0]["headers"].get(WORKER_JOB_ID_HEADER) == "job-timeout-42"
        assert posted_calls[0]["json"]["job_id"] == "job-timeout-42"
        assert posted_calls[1]["url"] == "http://127.0.0.1:4019/worker/cancel/job-timeout-42"

        # WriteTimeout also maps to LOCAL_VTON_TIMEOUT (504) & triggers cancel
        posted_calls.clear()

        async def _post_write_timeout(url: str, **kwargs: Any) -> MagicMock:
            posted_calls.append({"url": url})
            if url.endswith("/worker/synthesize-hd"):
                raise httpx.WriteTimeout("worker write timed out")
            return MagicMock(status_code=200, content=b'{"cancelled":true}')

        mock_client.post = AsyncMock(side_effect=_post_write_timeout)
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            with pytest.raises(LocalVtonWorkerOfflineError) as wt_exc:
                await provider.synthesize(req)
        assert wt_exc.value.code == "LOCAL_VTON_TIMEOUT"
        assert wt_exc.value.status_code == 504
        assert posted_calls[1]["url"] == "http://127.0.0.1:4019/worker/cancel/job-timeout-42"

    async def test_connect_error_and_worker_http_detail_codes_stay_distinct(self) -> None:
        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="secret-dev",
        )
        req = TryOnGenerationRequest(
            person_bytes=make_synthetic_portrait_bytes(),
            garment_bytes=make_synthetic_garment_rgba_bytes(),
            job_id="job-codes-1",
        )

        mock_client = AsyncMock()
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        # 1. ConnectError -> 503 LOCAL_VTON_WORKER_OFFLINE (never cancels unreachable worker)
        mock_client.post = AsyncMock(side_effect=httpx.ConnectError("connection refused"))
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            with pytest.raises(LocalVtonWorkerOfflineError) as conn_exc:
                await provider.synthesize(req)
        assert conn_exc.value.code == "LOCAL_VTON_WORKER_OFFLINE"
        assert conn_exc.value.status_code == 503
        assert mock_client.post.await_count == 1

        # 2. FastAPI HTTPException detail dict codes preserved with exact status codes
        cases = [
            (503, {"detail": {"code": "LOCAL_VTON_WORKER_BUSY", "message": "GPU queue full"}}, "LOCAL_VTON_WORKER_BUSY", 503),
            (503, {"detail": {"code": "LOCAL_VTON_WEIGHTS_NOT_INSTALLED", "message": "Missing CatVTON"}}, "LOCAL_VTON_WEIGHTS_NOT_INSTALLED", 503),
            (499, {"detail": {"code": "LOCAL_VTON_CANCELLED", "message": "Cancelled by client"}}, "LOCAL_VTON_CANCELLED", 409),
            (409, {"detail": {"code": "LOCAL_VTON_CANCELLED", "message": "Cancelled"}}, "LOCAL_VTON_CANCELLED", 409),
            (500, {"detail": {"code": "LOCAL_VTON_INFERENCE_FAILED", "message": "CUDA OOM"}}, "LOCAL_VTON_INFERENCE_FAILED", 500),
        ]
        for http_status, body, expected_code, expected_status in cases:
            resp = MagicMock(
                status_code=http_status,
                headers={"content-type": "application/json"},
                text=json.dumps(body),
            )
            resp.json.return_value = body
            mock_client.post = AsyncMock(return_value=resp)
            with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
                with pytest.raises(LocalVtonWorkerOfflineError) as err:
                    await provider.synthesize(req)
            assert err.value.code == expected_code
            assert err.value.status_code == expected_status

        # 3. fetch_job_progress returns dict on 200 and None on 404/network error
        prog_resp = MagicMock(status_code=200, content=b"{}")
        prog_resp.json.return_value = {
            "jobId": "job-codes-1",
            "status": "PROCESSING",
            "stage": "denoising",
            "progressPct": 60,
            "step": 12,
            "totalSteps": 20,
            "message": "Step 12/20",
        }
        mock_client.get = AsyncMock(return_value=prog_resp)
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            prog = await provider.fetch_job_progress("job-codes-1")
        assert prog is not None and prog["step"] == 12 and prog["progressPct"] == 60

        mock_client.get = AsyncMock(return_value=MagicMock(status_code=404, content=b""))
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            assert await provider.fetch_job_progress("job-codes-1") is None


class TestAutoProviderDistinctCodes:
    async def test_timeout_triggers_cancel_and_cb_open_emits_circuit_open(self) -> None:
        spy_tier4 = StubSuccessVtonProvider()
        spy_tier4.validate_pose = AsyncMock(return_value=(None, None))  # type: ignore[attr-defined]

        cb = ProviderCircuitBreaker(cooldown_seconds=180.0, local_gpu_cooldown_seconds=20.0, failure_threshold=2)

        class _SlowLocalProvider:
            endpoint_url = "http://127.0.0.1:4019"
            cancel_calls: list[str] = []

            async def synthesize(self, _req: TryOnGenerationRequest) -> TryOnGenerationResult:
                raise asyncio.TimeoutError("router deadline hit")

            async def cancel_job(self, job_id: str) -> bool:
                self.cancel_calls.append(job_id)
                return True

        slow_local = _SlowLocalProvider()
        router = CompositeVtonRouter(
            local_gpu_provider=slow_local,  # type: ignore[arg-type]
            photometric_provider=spy_tier4,  # type: ignore[arg-type]
            circuit_breaker=cb,
            engine_strategy="self_hosted",
            allow_zerogpu_fallback=False,
        )
        req = TryOnGenerationRequest(
            person_bytes=make_synthetic_portrait_bytes(),
            garment_bytes=make_synthetic_garment_rgba_bytes(),
            job_id="job-router-to-1",
        )

        with pytest.raises(LocalVtonWorkerOfflineError) as to_err:
            await router.synthesize(req)
        assert to_err.value.code == "LOCAL_VTON_TIMEOUT"
        assert to_err.value.status_code == 504
        assert slow_local.cancel_calls == ["job-router-to-1"]

        # Second failure opens the local_gpu circuit -> third call raises LOCAL_VTON_CIRCUIT_OPEN with cooldownSeconds!
        with pytest.raises(LocalVtonWorkerOfflineError):
            await router.synthesize(req)
        assert cb.state("local_gpu") == "OPEN"

        with pytest.raises(LocalVtonWorkerOfflineError) as open_err:
            await router.synthesize(req)
        assert open_err.value.code == "LOCAL_VTON_CIRCUIT_OPEN"
        assert open_err.value.status_code == 503
        assert float(open_err.value.details.get("cooldownSeconds", 0)) > 0.0


class TestConsumerPrefetchProgressSmartRetryAndCancel:
    def test_prefetch_count_is_single_flight_one(self) -> None:
        assert TRYON_PREFETCH_COUNT == 1

    async def test_live_progress_poller_streams_steps_into_45_to_82_band(
        self,
        isolated_db: TryOnDatabase,
        memory_cache_quota: TryOnCacheQuota,
        fake_minio: FakeMinioStorageClient,
    ) -> None:
        sid = "sess-live-progress"
        obj_key, g_uri = await _seed_stage2_session(isolated_db, fake_minio, session_id=sid)

        class _ProgressLocalProvider:
            name = "local_gpu"
            provider_type = "SELF_HOSTED_CATVTON_LOCAL"
            seen_job_ids: list[str] = []
            _poll_idx = 0
            _snapshots = [
                {"jobId": sid, "status": "PROCESSING", "stage": "denoising", "progressPct": 30, "step": 6, "totalSteps": 20, "message": "Step 6/20"},
                {"jobId": sid, "status": "PROCESSING", "stage": "denoising", "progressPct": 60, "step": 12, "totalSteps": 20, "message": "Step 12/20"},
                {"jobId": sid, "status": "PROCESSING", "stage": "denoising", "progressPct": 95, "step": 19, "totalSteps": 20, "message": "Step 19/20"},
            ]

            async def synthesize(self, request: TryOnGenerationRequest) -> TryOnGenerationResult:
                self.seen_job_ids.append(request.job_id)
                await asyncio.sleep(0.12)
                return TryOnGenerationResult(
                    result_bytes=make_image_bytes(width=768, height=1024, fmt="WEBP"),
                    content_type="image/webp",
                    provider_used="SELF_HOSTED_CATVTON_LOCAL",
                    provider_type="LOCAL_GPU_VTON",
                    provider_badge=GENERATIVE_VTON_BADGE,
                    latency_ms=120,
                    external_job_id="local-prog-1",
                )

            async def fetch_job_progress(self, _job_id: str) -> dict[str, Any] | None:
                if self._poll_idx >= len(self._snapshots):
                    return self._snapshots[-1]
                snap = self._snapshots[self._poll_idx]
                self._poll_idx += 1
                return snap

            async def cancel_job(self, _job_id: str) -> bool:
                return True

        prog_provider = _ProgressLocalProvider()
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:5672",
            provider=prog_provider,  # type: ignore[arg-type]
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker.progress_poll_interval_seconds = 0.02
        emitted: list[tuple[str, dict[str, Any]]] = []

        async def _capture_emit(*, event_name: str, payload: dict[str, Any], **_kw: Any) -> None:
            emitted.append((event_name, dict(payload)))

        worker._emit_realtime_event = _capture_emit  # type: ignore[method-assign]

        task = _build_stage2_task(session_id=sid, object_key=obj_key, garment_uri=g_uri)
        await worker.execute_session(task)

        assert prog_provider.seen_job_ids == [sid]
        progress_events = [p for name, p in emitted if name == "tryon:progress"]
        denoising_events = [
            p for p in progress_events if "Đang dệt phom vải AI (bước" in str(p.get("stageLabel", ""))
        ]
        assert len(denoising_events) >= 2
        assert all(45 <= int(p["progressPct"]) <= 82 for p in denoising_events)
        assert any("bước 12/20" in str(p["stageLabel"]) for p in denoising_events)

    async def test_smart_retry_no_retry_storm_on_timeout_and_max_1_retry_on_busy(
        self,
        isolated_db: TryOnDatabase,
        memory_cache_quota: TryOnCacheQuota,
        fake_minio: FakeMinioStorageClient,
    ) -> None:
        # 1. LOCAL_VTON_TIMEOUT on attempt=0 -> NEVER retried, immediately FAILED + +1 quota refunded + DLQ
        sid_to = "sess-no-retry-timeout"
        obj_to, g_to = await _seed_stage2_session(isolated_db, fake_minio, session_id=sid_to, user_id="u-rt-1")
        before_q = await memory_cache_quota.get_dual_quota(user_id="u-rt-1", ip_address="10.10.0.5", loyalty_tier="BRONZE")
        await memory_cache_quota.deduct_dual_quota(user_id="u-rt-1", ip_address="10.10.0.5", loyalty_tier="BRONZE")

        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:5672",
            provider=StubSuccessVtonProvider(
                error=LocalVtonWorkerOfflineError("Worker timed out", code="LOCAL_VTON_TIMEOUT", status_code=504)
            ),
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]
        worker._direct_exchange = MagicMock(publish=AsyncMock())
        worker._dlx_exchange = MagicMock(publish=AsyncMock())

        task_to = _build_stage2_task(session_id=sid_to, object_key=obj_to, garment_uri=g_to, user_id="u-rt-1")
        msg_to = MagicMock(
            body=json.dumps(task_to.to_wire_envelope()).encode("utf-8"),
            headers={"x-retry-attempt": 0},
            ack=AsyncMock(),
            nack=AsyncMock(),
        )
        await worker._on_rabbitmq_message(msg_to)

        msg_to.ack.assert_awaited_once()
        worker._direct_exchange.publish.assert_not_awaited()
        worker._dlx_exchange.publish.assert_awaited_once()
        async with isolated_db.session() as db_sess:
            row = await db_sess.get(TryOnSession, sid_to)
            assert row is not None and row.status == "FAILED" and row.error_code == "LOCAL_VTON_TIMEOUT"
        after_q = await memory_cache_quota.get_dual_quota(user_id="u-rt-1", ip_address="10.10.0.5", loyalty_tier="BRONZE")
        assert after_q.remaining_quota == before_q.remaining_quota

        # 2. LOCAL_VTON_WORKER_BUSY -> retries ONCE on attempt=0 (updates Redis & Socket.io), finalizes FAILED on attempt=1!
        sid_busy = "sess-busy-max1"
        obj_busy, g_busy = await _seed_stage2_session(isolated_db, fake_minio, session_id=sid_busy, user_id="u-rt-2")
        before_b = await memory_cache_quota.get_dual_quota(user_id="u-rt-2", ip_address="10.10.0.5", loyalty_tier="BRONZE")
        await memory_cache_quota.deduct_dual_quota(user_id="u-rt-2", ip_address="10.10.0.5", loyalty_tier="BRONZE")

        worker.provider = StubSuccessVtonProvider(
            error=LocalVtonWorkerOfflineError("Worker busy", code="LOCAL_VTON_WORKER_BUSY", status_code=503)
        )
        worker._direct_exchange.publish.reset_mock()
        worker._dlx_exchange.publish.reset_mock()
        worker._emit_realtime_event.reset_mock()

        task_busy = _build_stage2_task(session_id=sid_busy, object_key=obj_busy, garment_uri=g_busy, user_id="u-rt-2")
        msg_busy_0 = MagicMock(
            body=json.dumps(task_busy.to_wire_envelope()).encode("utf-8"),
            headers={"x-retry-attempt": 0},
            ack=AsyncMock(),
            nack=AsyncMock(),
        )
        await worker._on_rabbitmq_message(msg_busy_0)
        worker._direct_exchange.publish.assert_awaited_once()
        assert worker._direct_exchange.publish.call_args.kwargs["routing_key"] == "atelier.tryon.retry.1"
        worker._dlx_exchange.publish.assert_not_awaited()
        retry_state = await memory_cache_quota.get_job_state(sid_busy)
        assert retry_state is not None and retry_state["status"] == "QUEUED"
        assert "thử lại lần 1/1" in str(retry_state["stageLabel"])
        worker._emit_realtime_event.assert_awaited()

        # Attempt 1 -> max 1 retry exhausted: finalizes FAILED + refunds +1 quota + DLQ!
        worker._direct_exchange.publish.reset_mock()
        msg_busy_1 = MagicMock(
            body=json.dumps(task_busy.to_wire_envelope()).encode("utf-8"),
            headers={"x-retry-attempt": 1},
            ack=AsyncMock(),
            nack=AsyncMock(),
        )
        await worker._on_rabbitmq_message(msg_busy_1)
        worker._direct_exchange.publish.assert_not_awaited()
        worker._dlx_exchange.publish.assert_awaited_once()
        async with isolated_db.session() as db_sess:
            row_b = await db_sess.get(TryOnSession, sid_busy)
            assert row_b is not None and row_b.status == "FAILED" and row_b.error_code == "LOCAL_VTON_WORKER_BUSY"
        after_b = await memory_cache_quota.get_dual_quota(user_id="u-rt-2", ip_address="10.10.0.5", loyalty_tier="BRONZE")
        assert after_b.remaining_quota == before_b.remaining_quota

    async def test_cancel_endpoint_triggers_worker_cancel_and_cancels_inflight_task(
        self,
        isolated_db: TryOnDatabase,
        memory_cache_quota: TryOnCacheQuota,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        sid = "sess-cancel-inflight"
        obj_key, g_uri = await _seed_stage2_session(isolated_db, fake_minio, session_id=sid, user_id="u-cancel-1")

        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            local_vton_endpoint="http://127.0.0.1:4019",
            local_vton_worker_secret="secret-cancel",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota

        started_evt = asyncio.Event()
        worker_cancelled_ids: list[str] = []

        class _CancellableProvider:
            name = "local_gpu"
            provider_type = "SELF_HOSTED_CATVTON_LOCAL"

            async def synthesize(self, _req: TryOnGenerationRequest) -> TryOnGenerationResult:
                started_evt.set()
                await asyncio.sleep(30.0)
                raise RuntimeError("unreachable")

            async def cancel_job(self, job_id: str) -> bool:
                worker_cancelled_ids.append(job_id)
                return True

        c_provider = _CancellableProvider()
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=c_provider,  # type: ignore[arg-type]
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]
        app.state.provider = c_provider
        app.state.worker_consumer = worker

        task = _build_stage2_task(session_id=sid, object_key=obj_key, garment_uri=g_uri, user_id="u-cancel-1")
        exec_task = asyncio.create_task(worker.execute_session(task))
        await asyncio.wait_for(started_evt.wait(), timeout=2.0)

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.post(
                f"/v1/tryon/jobs/{sid}/cancel",
                headers={
                    "x-user-id": "u-cancel-1",
                    "x-internal-secret": settings.internal_service_secret,
                },
            )
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "CANCELLED"
        assert body["quotaRefunded"] is True

        await asyncio.wait_for(exec_task, timeout=2.0)
        assert sid in worker_cancelled_ids
        assert await memory_cache_quota.is_job_cancelled(sid) is True


class TestOllamaVisionVramEvictionOnTimeout:
    async def test_evicts_model_vram_on_timeout_and_cancellation(self, tmp_path: Path) -> None:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            ollama_base_url="http://127.0.0.1:11434",
            ollama_vision_model="qwen3.5:4b",
            ollama_vision_timeout_seconds=5.0,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        inspector = OllamaVisionInspector(settings=settings)
        portrait_bytes = make_synthetic_portrait_bytes()

        calls: list[dict[str, Any]] = []

        async def _post_timeout(url: str, *, json: dict[str, Any]) -> MagicMock:
            calls.append({"url": url, "json": json})
            if url.endswith("/api/chat"):
                raise httpx.ReadTimeout("ollama timed out")
            return MagicMock(status_code=200, content=b"{}")

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=_post_timeout)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient", return_value=mock_cm):
            res = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=portrait_bytes,
            )

        assert res["ok"] is True
        assert res["aiProvider"] == "heuristic_fallback"
        assert res["model"] == HEURISTIC_FALLBACK_MODEL
        assert res["vramReleased"] is True
        assert len(calls) == 2
        assert calls[0]["url"] == "http://127.0.0.1:11434/api/chat"
        assert calls[1]["url"] == "http://127.0.0.1:11434/api/generate"
        assert calls[1]["json"] == {"model": "qwen3.5:4b", "prompt": "", "keep_alive": 0}

        # CancelledError also fires keep_alive=0 eviction before re-raising
        calls.clear()

        async def _post_cancel(url: str, *, json: dict[str, Any]) -> MagicMock:
            calls.append({"url": url, "json": json})
            if url.endswith("/api/chat"):
                raise asyncio.CancelledError()
            return MagicMock(status_code=200, content=b"{}")

        mock_client.post = AsyncMock(side_effect=_post_cancel)
        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient", return_value=mock_cm):
            with pytest.raises(asyncio.CancelledError):
                await inspector.inspect(
                    task="PORTRAIT_PREFLIGHT",
                    image_bytes=portrait_bytes,
                )

        assert len(calls) == 2
        assert calls[1]["url"] == "http://127.0.0.1:11434/api/generate"
        assert calls[1]["json"] == {"model": "qwen3.5:4b", "prompt": "", "keep_alive": 0}
