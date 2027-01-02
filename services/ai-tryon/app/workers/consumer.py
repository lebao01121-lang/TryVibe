from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import inspect
import io
import json
import logging
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable, Literal
from urllib.parse import quote, urlparse
from uuid import uuid4

import httpx
from PIL import Image, ImageOps
from sqlalchemy import select

from app.cache_quota.quota import (
    TryOnCacheQuota,
    compute_v2_step1_cache_key,
    normalize_garment_slot,
    sort_garments_physically,
)
from app.config import REPO_ROOT
from app.db.database import TryOnDatabase
from app.db.models import (
    TempUserImage,
    TryOnDemandEvent,
    TryOnJob,
    TryOnResult,
    TryOnSession,
    utcnow,
)
from app.providers.base import (
    LocalVtonWorkerOfflineError,
    PoseTooCloseError,
    TryOnGenerationRequest,
    VTONProvider,
    VTONRequest,
    VTONStepCategory,
    VtonUpstreamBusyError,
    get_provider_display_badge,
    normalize_cloth_type,
    normalize_quality_mode,
    resolve_quality_mode_steps,
)
from app.providers.local_gpu_provider import _serialize_vision_hints
from app.security.vton_security_shield import (
    MAX_IMAGE_BYTES,
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
)
from app.services.vton_priority_scheduler import (
    GpuRenderSlotMeta,
    _frame_photo_for_shorts,
    _harmonize_shorts_bare_knees,
    _is_short_bottom_garment,
    _prepare_person_bare_legs_for_shorts,
)
from app.storage.minio_client import MinioStorageClient, result_image_url

try:
    import aio_pika
    from aio_pika import DeliveryMode, ExchangeType, Message
    from aio_pika.exceptions import ChannelPreconditionFailed
except ImportError:  # pragma: no cover - optional in bare environments
    aio_pika = None  # type: ignore[assignment]
    DeliveryMode = None  # type: ignore[assignment]
    ExchangeType = None  # type: ignore[assignment]
    Message = None  # type: ignore[assignment]
    ChannelPreconditionFailed = Exception  # type: ignore[assignment,misc]

WorkerTransport = Literal["rabbitmq", "in_memory_fallback"]

logger = logging.getLogger("atelier.ai_tryon.worker")

TRYON_EXCHANGE = "atelier.tryon.direct"
DOMAIN_TOPIC_EXCHANGE = "atelier.domain.topic"
TRYON_QUEUE = "tryon.jobs"
TRYON_LEGACY_QUEUE = "atelier.tryon.jobs"
TRYON_ROUTING_KEY = "tryon.jobs"
TRYON_DLX = "atelier.tryon.dlx"
TRYON_DLQ = "atelier.tryon.dlq"
TRYON_PREFETCH_COUNT = 1
RETRY_TIERS_MS: tuple[int, int, int] = (2_000, 10_000, 30_000)
MAX_TRANSIENT_JOB_RETRIES = 1
WORKER_PROGRESS_POLL_INTERVAL_SECONDS = 1.5

NON_RETRYABLE_TRYON_ERROR_CODES: frozenset[str] = frozenset(
    {
        "POSE_TOO_CLOSE",
        "NO_PERSON_DETECTED",
        "LOCAL_VTON_TIMEOUT",
        "LOCAL_VTON_INFERENCE_FAILED",
        "LOCAL_VTON_WEIGHTS_NOT_INSTALLED",
        "LOCAL_VTON_CANCELLED",
        "LOCAL_VTON_CIRCUIT_OPEN",
        "JOB_CANCELLED",
        "SIMULATED_FAILURE",
    }
)
RETRYABLE_LOCAL_VTON_ERROR_CODES: frozenset[str] = frozenset(
    {
        "LOCAL_VTON_WORKER_BUSY",
        "LOCAL_VTON_WORKER_OFFLINE",
    }
)


def _is_retryable_tryon_exception(exc: Exception) -> bool:
    """
    Smart Retry Policy:
    - NEVER RabbitMQ-retry timeout, inference failure, missing weights, circuit-open,
      cancellation, or pose errors (finalize FAILED immediately & refund +1 quota!).
    - Only retry transient `LOCAL_VTON_WORKER_BUSY` / `LOCAL_VTON_WORKER_OFFLINE` (ConnectError)
      or generic transient upstream failures at most once.
    """
    if isinstance(exc, PoseTooCloseError):
        return False
    code = str(getattr(exc, "code", "") or "").strip()
    if code in NON_RETRYABLE_TRYON_ERROR_CODES:
        return False
    if isinstance(exc, LocalVtonWorkerOfflineError):
        return code in RETRYABLE_LOCAL_VTON_ERROR_CODES
    return True


def _stage_failure_label_for_code(error_code: str, *, is_pose_err: bool = False) -> str:
    if is_pose_err or error_code in ("POSE_TOO_CLOSE", "NO_PERSON_DETECTED"):
        return "Ảnh chụp chưa đạt khung chuẩn — Đã hoàn trả +1 lượt thử đồ AI"
    if error_code == "LOCAL_VTON_TIMEOUT":
        return "Xử lý GPU quá thời gian chờ — Đã hoàn trả +1 lượt thử đồ AI"
    if error_code == "LOCAL_VTON_WORKER_BUSY":
        return "Phòng thử AI đang bận — Đã hoàn trả +1 lượt thử đồ AI"
    if error_code == "LOCAL_VTON_CIRCUIT_OPEN":
        return "GPU AI đang tạm nghỉ phục hồi — Đã hoàn trả +1 lượt thử đồ AI"
    if error_code == "LOCAL_VTON_INFERENCE_FAILED":
        return "Lỗi xử lý GPU AI — Đã hoàn trả +1 lượt thử đồ AI"
    if error_code == "LOCAL_VTON_WEIGHTS_NOT_INSTALLED":
        return "Mô hình AI cục bộ chưa sẵn sàng — Đã hoàn trả +1 lượt thử đồ AI"
    if error_code in ("LOCAL_VTON_CANCELLED", "JOB_CANCELLED"):
        return "Tác vụ thử đồ đã được hủy — Đã hoàn trả +1 lượt thử đồ AI"
    return "Xử lý thất bại — Đã hoàn trả +1 lượt thử đồ AI"


def _normalize_output_768x1024(image_bytes: bytes, content_type: str = "image/webp") -> tuple[bytes, str]:
    """Ensure final synthesized output image has exact 768x1024 dimensions without unnecessary recompression."""
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            if img.size == (768, 1024):
                return image_bytes, content_type
            transposed = ImageOps.exif_transpose(img)
            rgb = transposed.convert("RGB")
            fitted = ImageOps.fit(
                rgb,
                (768, 1024),
                method=Image.Resampling.LANCZOS,
                centering=(0.5, 0.50),
            )
            buf = io.BytesIO()
            if content_type == "image/png":
                fitted.save(buf, format="PNG")
                return buf.getvalue(), "image/png"
            if content_type == "image/jpeg":
                fitted.save(buf, format="JPEG", quality=92)
                return buf.getvalue(), "image/jpeg"
            fitted.save(buf, format="WEBP", quality=90)
            return buf.getvalue(), "image/webp"
    except Exception:
        return image_bytes, content_type


@dataclass(frozen=True)
class RetryTopologySpec:
    exchange: str = TRYON_EXCHANGE
    domain_exchange: str = DOMAIN_TOPIC_EXCHANGE
    queue: str = TRYON_QUEUE
    routing_key: str = TRYON_ROUTING_KEY
    dlx: str = TRYON_DLX
    dlq: str = TRYON_DLQ
    prefetch_count: int = TRYON_PREFETCH_COUNT
    retry_tiers_ms: tuple[int, int, int] = RETRY_TIERS_MS

    def as_dict(self) -> dict[str, Any]:
        return {
            "exchange": self.exchange,
            "exchangeType": "direct",
            "domainExchange": self.domain_exchange,
            "queue": self.queue,
            "routingKey": self.routing_key,
            "prefetchCount": self.prefetch_count,
            "retryQueues": [
                {"queue": f"atelier.tryon.retry.{idx}", "ttlMs": ttl}
                for idx, ttl in enumerate(self.retry_tiers_ms, start=1)
            ],
            "dlx": self.dlx,
            "dlq": self.dlq,
        }


@dataclass(frozen=True)
class TryOnQueuedTask:
    session_id: str
    temp_image_id: str
    object_key: str
    cache_hash: str
    mode: str
    upper_product_id: str | None
    upper_variant_id: str | None
    lower_product_id: str | None
    lower_variant_id: str | None
    one_piece_product_id: str | None
    one_piece_variant_id: str | None
    user_id: str | None
    guest_session_id: str | None
    ip_address: str
    loyalty_tier: str | None
    correlation_id: str
    traceparent: str = ""
    simulate_failure: bool = False
    pose_landmarks: dict[str, Any] | list[dict[str, Any]] | None = None
    garment_category: str | None = None
    requires_full_body_framing: bool = False
    vision_hints: dict[str, Any] | None = None
    # Stage 2 async multi-step fields (fully backwards-compatible defaults)
    is_stage2: bool = False
    cache_key: str = ""
    person_frame_sha256: str = ""
    lighting_preset: str = "atelier"
    garments: tuple[dict[str, Any], ...] = ()
    storefront_url: str = "http://127.0.0.1:3000"
    # Optional speed preset: "fast" (8 steps) | "hd" (20 steps) | None (worker default)
    quality_mode: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "temp_image_id": self.temp_image_id,
            "object_key": self.object_key,
            "cache_hash": self.cache_hash,
            "mode": self.mode,
            "upper_product_id": self.upper_product_id,
            "upper_variant_id": self.upper_variant_id,
            "lower_product_id": self.lower_product_id,
            "lower_variant_id": self.lower_variant_id,
            "one_piece_product_id": self.one_piece_product_id,
            "one_piece_variant_id": self.one_piece_variant_id,
            "user_id": self.user_id,
            "guest_session_id": self.guest_session_id,
            "ip_address": self.ip_address,
            "loyalty_tier": self.loyalty_tier,
            "correlation_id": self.correlation_id,
            "traceparent": self.traceparent,
            "simulate_failure": bool(self.simulate_failure),
            "pose_landmarks": self.pose_landmarks,
            "garment_category": self.garment_category,
            "requires_full_body_framing": bool(self.requires_full_body_framing),
            "vision_hints": self.vision_hints,
            "is_stage2": bool(self.is_stage2),
            "cache_key": self.cache_key,
            "person_frame_sha256": self.person_frame_sha256,
            "lighting_preset": self.lighting_preset,
            "garments": [dict(g) for g in self.garments],
            "storefront_url": self.storefront_url,
            "quality_mode": self.quality_mode,
        }

    def to_wire_envelope(self) -> dict[str, Any]:
        return {
            "eventName": "tryon.job.queued",
            "taskType": "tryon_queued_task",
            "jobId": self.session_id,
            "sessionId": self.session_id,
            "mode": self.mode,
            "cacheKey": self.cache_key or self.cache_hash,
            "cacheHash": self.cache_hash,
            "correlationId": self.correlation_id,
            "timestamp": utcnow().isoformat(),
            "task": self.to_dict(),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> TryOnQueuedTask:
        raw_garments = data.get("garments") or ()
        normalized_garments: tuple[dict[str, Any], ...] = tuple(
            dict(g) for g in raw_garments if isinstance(g, dict)
        )
        return cls(
            session_id=str(data["session_id"]),
            temp_image_id=str(data["temp_image_id"]),
            object_key=str(data["object_key"]),
            cache_hash=str(data["cache_hash"]),
            mode=str(data.get("mode") or "SINGLE"),
            upper_product_id=data.get("upper_product_id"),
            upper_variant_id=data.get("upper_variant_id"),
            lower_product_id=data.get("lower_product_id"),
            lower_variant_id=data.get("lower_variant_id"),
            one_piece_product_id=data.get("one_piece_product_id"),
            one_piece_variant_id=data.get("one_piece_variant_id"),
            user_id=data.get("user_id"),
            guest_session_id=data.get("guest_session_id"),
            ip_address=str(data.get("ip_address") or "127.0.0.1"),
            loyalty_tier=data.get("loyalty_tier"),
            correlation_id=str(data.get("correlation_id") or ""),
            traceparent=str(data.get("traceparent") or ""),
            simulate_failure=bool(data.get("simulate_failure", False)),
            pose_landmarks=data.get("pose_landmarks"),
            garment_category=data.get("garment_category"),
            requires_full_body_framing=bool(data.get("requires_full_body_framing", False)),
            vision_hints=_serialize_vision_hints(data.get("vision_hints")),
            is_stage2=bool(data.get("is_stage2", False)),
            cache_key=str(data.get("cache_key") or ""),
            person_frame_sha256=str(data.get("person_frame_sha256") or ""),
            lighting_preset=str(data.get("lighting_preset") or "atelier"),
            garments=normalized_garments,
            storefront_url=str(data.get("storefront_url") or "http://127.0.0.1:3000"),
            quality_mode=normalize_quality_mode(
                data.get("quality_mode")
                if data.get("quality_mode") is not None
                else data.get("qualityMode")
            ),
        )

    @classmethod
    def from_wire_payload(cls, payload: dict[str, Any]) -> TryOnQueuedTask:
        task_dict = payload.get("task")
        if isinstance(task_dict, dict):
            return cls.from_dict(task_dict)
        return cls.from_dict(payload)


@asynccontextmanager
async def _acquire_p1_gpu_slot(scheduler: Any | None, *, job_id: str = "") -> Any:
    if scheduler is not None and hasattr(scheduler, "acquire_gpu_slot"):
        async with scheduler.acquire_gpu_slot(
            "P1_PRIVATE_USER_TRYON",
            job_id=job_id or None,
        ):
            yield
    else:
        yield


class TryOnWorkerConsumer:
    """Durable RabbitMQ (`aio-pika` connect_robust) VTON worker with 3-tier retry -> DLQ & in-memory fallback."""

    def __init__(
        self,
        *,
        rabbitmq_url: str,
        provider: VTONProvider,
        cache_quota: TryOnCacheQuota,
        db: TryOnDatabase | None = None,
        minio: MinioStorageClient | None = None,
        bff_url: str = "http://127.0.0.1:4000",
        catalog_url: str = "http://127.0.0.1:4002",
        internal_secret: str = "Atelier_Internal_Svc_2026!",
        purge_ttl_minutes: int = 15,
        presign_get_ttl_seconds: int = 900,
        prefetch_count: int = TRYON_PREFETCH_COUNT,
        priority_scheduler: Any | None = None,
    ) -> None:
        self.rabbitmq_url = rabbitmq_url
        self.provider = provider
        self.cache_quota = cache_quota
        self.db = db
        self.minio = minio
        self.bff_url = bff_url.rstrip("/")
        self.catalog_url = catalog_url.rstrip("/")
        self.internal_secret = internal_secret
        self.purge_ttl_minutes = purge_ttl_minutes
        self.presign_get_ttl_seconds = presign_get_ttl_seconds
        self.topology = RetryTopologySpec(prefetch_count=prefetch_count)
        self.priority_scheduler = priority_scheduler

        self._connection: Any | None = None
        self._channel: Any | None = None
        self._direct_exchange: Any | None = None
        self._dlx_exchange: Any | None = None
        self._domain_exchange: Any | None = None
        self._main_queue: Any | None = None
        self._consumer_tag: str | None = None
        self._rabbitmq_connected: bool = False
        self._worker_transport: WorkerTransport = "in_memory_fallback"

        self._queue: asyncio.Queue[TryOnQueuedTask] = asyncio.Queue()
        self._worker_tasks: list[asyncio.Task[None]] = []
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._inflight_tasks: dict[str, asyncio.Task[Any]] = {}
        self.progress_poll_interval_seconds: float = WORKER_PROGRESS_POLL_INTERVAL_SECONDS
        self._running = False
        self._catalog_image_cache: dict[str, str] = {}
        self._catalog_slug_by_id: dict[str, str] = {}
        self._catalog_meta_cache: dict[str, tuple[str | None, str | None]] = {}
        self._catalog_cache_loaded_at: float = 0.0

    def _resolve_local_gpu_provider(self) -> Any | None:
        """Locate the active `LocalGpuVtonProvider` (direct or wrapped by `CompositeVtonRouter`)."""
        if hasattr(self.provider, "fetch_job_progress") or hasattr(self.provider, "cancel_job"):
            return self.provider
        nested = getattr(self.provider, "local_gpu_provider", None)
        if nested is not None and (
            hasattr(nested, "fetch_job_progress") or hasattr(nested, "cancel_job")
        ):
            return nested
        return None

    async def cancel_inflight_job(self, job_id: str) -> dict[str, bool]:
        """
        Cooperatively cancel an active try-on job across both the local GPU worker
        (`POST :4019/worker/cancel/{job_id}`) and the in-flight consumer asyncio task.
        """
        cleaned_id = (job_id or "").strip()
        worker_cancel_attempted = False
        worker_cancelled = False
        task_cancelled = False

        if not cleaned_id:
            return {
                "workerCancelAttempted": False,
                "workerCancelled": False,
                "taskCancelled": False,
            }

        local_gpu = self._resolve_local_gpu_provider()
        if local_gpu is not None and callable(getattr(local_gpu, "cancel_job", None)):
            worker_cancel_attempted = True
            try:
                worker_cancelled = bool(await local_gpu.cancel_job(cleaned_id))
            except Exception:
                worker_cancelled = False

        inflight = self._inflight_tasks.get(cleaned_id)
        if inflight is not None and not inflight.done():
            inflight.cancel()
            task_cancelled = True

        return {
            "workerCancelAttempted": worker_cancel_attempted,
            "workerCancelled": worker_cancelled,
            "taskCancelled": task_cancelled,
        }

    @staticmethod
    def _compute_step_progress_band(step_index: int, total_steps: int) -> tuple[int, int]:
        """Map worker denoising progress `[0..100]` cleanly into the current step's UI progress band."""
        if total_steps <= 1:
            return (45, 82)
        if step_index <= 1:
            return (45, 70)
        if step_index == 2:
            return (72, 82) if total_steps == 2 else (72, 79)
        return (80, 82)

    @property
    def rabbitmq_connected(self) -> bool:
        return bool(
            self._rabbitmq_connected
            and self._connection is not None
            and not getattr(self._connection, "is_closed", False)
            and self._channel is not None
            and not getattr(self._channel, "is_closed", False)
        )

    @property
    def worker_transport(self) -> WorkerTransport:
        return "rabbitmq" if self.rabbitmq_connected else "in_memory_fallback"

    def _start_fallback_workers(self) -> None:
        if self._worker_tasks:
            return
        self._worker_tasks = [
            asyncio.create_task(
                self._worker_loop(idx),
                name=f"tryon-worker-fallback-{idx}",
            )
            for idx in range(self.topology.prefetch_count)
        ]

    async def _probe_rabbitmq_tcp(self, timeout_seconds: float = 1.5) -> bool:
        if not self.rabbitmq_url:
            return False
        parsed = urlparse(self.rabbitmq_url)
        host = parsed.hostname or "127.0.0.1"
        default_port = 5671 if parsed.scheme == "amqps" else 5672
        port = parsed.port or default_port
        try:
            _, writer = await asyncio.wait_for(
                asyncio.open_connection(host, port),
                timeout=timeout_seconds,
            )
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return True
        except Exception:
            return False

    async def start(self) -> None:
        """
        Bootstrap durable `aio-pika` (`connect_robust`) consumer on `tryon.jobs` with
        3-tier delayed retries (`2s -> 10s -> 30s`) and DLQ (`atelier.tryon.dlq`).
        Falls back cleanly to in-memory `asyncio.Queue` ONLY if RabbitMQ is unreachable.
        """
        if self._running:
            return
        self._running = True

        if aio_pika is not None and self.rabbitmq_url:
            tcp_ok = await self._probe_rabbitmq_tcp(timeout_seconds=1.5)
            if tcp_ok:
                try:
                    self._connection = await asyncio.wait_for(
                        aio_pika.connect_robust(self.rabbitmq_url, timeout=5),
                        timeout=6.0,
                    )
                    close_cbs = getattr(self._connection, "close_callbacks", None)
                    if close_cbs is not None and hasattr(close_cbs, "add"):
                        close_cbs.add(self._on_rabbitmq_closed)
                    reconnect_cbs = getattr(self._connection, "reconnect_callbacks", None)
                    if reconnect_cbs is not None and hasattr(reconnect_cbs, "add"):
                        reconnect_cbs.add(self._on_rabbitmq_reconnected)

                    self._channel = await self._connection.channel()
                    self._main_queue = await self.declare_topology(self._channel)
                    self._consumer_tag = await self._main_queue.consume(
                        self._on_rabbitmq_message,
                        no_ack=False,
                    )
                    self._rabbitmq_connected = True
                    self._worker_transport = "rabbitmq"
                    logger.info(
                        "Started durable RabbitMQ consumer on '%s' (prefetch=%d, retryTiersMs=%s, dlq='%s')",
                        self.topology.queue,
                        self.topology.prefetch_count,
                        self.topology.retry_tiers_ms,
                        self.topology.dlq,
                    )
                    return
                except Exception as exc:
                    logger.warning(
                        "RabbitMQ durable consumer bootstrap failed (%s: %s); falling back to in-memory asyncio.Queue.",
                        exc.__class__.__name__,
                        str(exc)[:220],
                    )
                    await self._close_rabbitmq_resources()
            else:
                logger.info(
                    "RabbitMQ broker unreachable at %s; starting in-memory asyncio.Queue fallback workers.",
                    urlparse(self.rabbitmq_url).netloc or self.rabbitmq_url,
                )

        self._rabbitmq_connected = False
        self._worker_transport = "in_memory_fallback"
        self._start_fallback_workers()

    def _on_rabbitmq_closed(self, *_args: Any, **_kwargs: Any) -> None:
        self._rabbitmq_connected = False
        self._worker_transport = "in_memory_fallback"
        logger.warning("RabbitMQ connection closed; worker transport degraded until reconnect.")

    def _on_rabbitmq_reconnected(self, *_args: Any, **_kwargs: Any) -> None:
        self._rabbitmq_connected = True
        self._worker_transport = "rabbitmq"
        logger.info("RabbitMQ robust connection restored; workerTransport=rabbitmq.")

    async def _close_rabbitmq_resources(self) -> None:
        self._rabbitmq_connected = False
        self._worker_transport = "in_memory_fallback"
        if self._main_queue is not None and self._consumer_tag:
            try:
                cancel_res = self._main_queue.cancel(self._consumer_tag)
                if inspect.isawaitable(cancel_res):
                    await asyncio.wait_for(cancel_res, timeout=3.0)
            except Exception:
                pass
        self._consumer_tag = None
        self._main_queue = None
        self._direct_exchange = None
        self._dlx_exchange = None
        self._domain_exchange = None
        if self._channel is not None:
            ch = self._channel
            self._channel = None
            try:
                if not getattr(ch, "is_closed", False):
                    close_res = ch.close()
                    if inspect.isawaitable(close_res):
                        await asyncio.wait_for(close_res, timeout=5.0)
            except Exception:
                pass
        if self._connection is not None:
            conn = self._connection
            self._connection = None
            try:
                if not getattr(conn, "is_closed", False):
                    close_res = conn.close()
                    if inspect.isawaitable(close_res):
                        await asyncio.wait_for(close_res, timeout=5.0)
            except Exception:
                pass

    async def stop(self) -> None:
        self._running = False
        for bg in list(self._bg_tasks):
            bg.cancel()
        if self._bg_tasks:
            await asyncio.gather(*list(self._bg_tasks), return_exceptions=True)
            self._bg_tasks.clear()
        await self._close_rabbitmq_resources()
        for task in self._worker_tasks:
            task.cancel()
        for task in self._worker_tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._worker_tasks.clear()

    @staticmethod
    def _persistent_json_message(
        body: bytes | dict[str, Any],
        headers: dict[str, Any] | None = None,
    ) -> Any:
        raw = body if isinstance(body, (bytes, bytearray)) else json.dumps(body).encode("utf-8")
        kwargs: dict[str, Any] = {
            "body": bytes(raw),
            "delivery_mode": DeliveryMode.PERSISTENT,
            "content_type": "application/json",
        }
        if headers is not None:
            kwargs["headers"] = headers
        return Message(**kwargs)

    async def enqueue(self, item: TryOnQueuedTask) -> None:
        """
        Publish full serialized `TryOnQueuedTask` with `DeliveryMode.PERSISTENT` to RabbitMQ
        (`atelier.tryon.direct` -> `tryon.jobs`) when connected (ZERO double-execution!).
        Falls back to local `asyncio.Queue` ONLY when RabbitMQ is unavailable.
        """
        if self.rabbitmq_connected and self._direct_exchange is not None and Message is not None:
            try:
                await self._direct_exchange.publish(
                    self._persistent_json_message(
                        item.to_wire_envelope(),
                        headers={
                            "x-retry-attempt": 0,
                            "x-retry-count": 0,
                            "x-correlation-id": item.correlation_id,
                            "x-fast-dlq": bool(item.simulate_failure),
                        },
                    ),
                    routing_key=self.topology.routing_key,
                )
                return
            except Exception as exc:
                logger.warning(
                    "RabbitMQ publish failed for session %s (%s); falling back to local asyncio.Queue.",
                    item.session_id,
                    exc.__class__.__name__,
                )
                self._rabbitmq_connected = False
                self._worker_transport = "in_memory_fallback"

        if self._running:
            self._start_fallback_workers()
            await self._queue.put(item)
        else:
            asyncio.create_task(
                self.execute_session(item),
                name=f"tryon-job-fallback-{item.session_id[:8]}",
            )

    async def _worker_loop(self, worker_index: int) -> None:
        while self._running:
            item = await self._queue.get()
            try:
                await self.execute_session(item)
            except Exception as exc:
                logger.exception(
                    "Fallback worker %d unhandled error for session %s: %s",
                    worker_index,
                    item.session_id,
                    exc,
                )
            finally:
                self._queue.task_done()

    async def _publish_rabbitmq_nonfatal(
        self,
        *,
        exchange_name: str,
        exchange_type: str,
        routing_key: str,
        payload: dict[str, Any],
    ) -> None:
        if aio_pika is None or ExchangeType is None or Message is None:
            return
        try:
            if (
                exchange_name == self.topology.domain_exchange
                and self.rabbitmq_connected
                and self._domain_exchange is not None
            ):
                await self._domain_exchange.publish(
                    self._persistent_json_message(payload),
                    routing_key=routing_key,
                )
                return
            if not self.rabbitmq_connected:
                return
            if self._channel is not None and not getattr(self._channel, "is_closed", False):
                ex_type = (
                    ExchangeType.TOPIC if exchange_type == "topic" else ExchangeType.DIRECT
                )
                exchange = await self._channel.declare_exchange(
                    exchange_name,
                    ex_type,
                    durable=True,
                )
                await exchange.publish(
                    self._persistent_json_message(payload),
                    routing_key=routing_key,
                )
        except Exception:
            # Non-fatal telemetry mirror
            pass

    async def _emit_realtime_event(
        self,
        *,
        event_name: str,
        session_id: str,
        payload: dict[str, Any],
        correlation_id: str,
        traceparent: str = "",
    ) -> None:
        # 1. Push directly to BFF Socket.io internal broadcaster
        url = f"{self.bff_url}/internal/realtime/tryon-event"
        body = {
            "event": event_name,
            "sessionId": session_id,
            "payload": payload,
        }
        headers = {
            "x-internal-secret": self.internal_secret,
            "X-Correlation-Id": correlation_id,
            "Content-Type": "application/json",
        }
        if traceparent:
            headers["traceparent"] = traceparent
        try:
            async with httpx.AsyncClient(timeout=2.5) as client:
                await client.post(url, json=body, headers=headers)
        except Exception as exc:
            logger.debug(
                "BFF realtime broadcast skipped for %s (%s)",
                session_id,
                exc.__class__.__name__,
            )

        # 2. Mirror to RabbitMQ domain topic exchange (non-fatal, tracked for clean lifespan stop)
        rmq_routing = event_name.replace(":", ".")
        bg_task = asyncio.create_task(
            self._publish_rabbitmq_nonfatal(
                exchange_name=self.topology.domain_exchange,
                exchange_type="topic",
                routing_key=rmq_routing,
                payload={
                    "eventName": rmq_routing,
                    "sessionId": session_id,
                    "payload": payload,
                    "correlationId": correlation_id,
                    "timestamp": utcnow().isoformat(),
                },
            )
        )
        self._bg_tasks.add(bg_task)
        bg_task.add_done_callback(self._bg_tasks.discard)

    @staticmethod
    def _pick_best_garment_url(prod: dict[str, Any], var: dict[str, Any] | None = None) -> str:
        """Strictly prefer transparent RGBA 3:4 try-on flat-lay / 2:3 rack cutout URLs."""
        candidates: list[Any] = []
        if var is not None:
            candidates.extend(
                [
                    var.get("tryonFlatPreviewUrl"),
                    var.get("tryonFlatUrl"),
                    var.get("rackCutout2x3Url"),
                    var.get("rackFrontUrl"),
                    var.get("frontCutoutUrl"),
                    var.get("lookbookMainUrl"),
                ]
            )
        candidates.extend(
            [
                prod.get("tryonFlatAssetUrl"),
                prod.get("tryonFlatPreviewUrl"),
                prod.get("rackCutout2x3Url"),
                prod.get("rackFrontUrl"),
                prod.get("frontCutoutUrl"),
                prod.get("primaryImageUrl"),
            ]
        )
        for cand in candidates:
            if isinstance(cand, str) and cand.strip():
                return cand.strip()
        return ""

    @staticmethod
    def _extract_catalog_meta(prod: dict[str, Any]) -> tuple[str | None, str | None]:
        cat = (
            str(
                prod.get("tryonGarmentCategory")
                or prod.get("tryon_garment_category")
                or ""
            )
            .strip()
            .upper()
            or None
        )
        oslot = (
            str(prod.get("outfitSlot") or prod.get("outfit_slot") or "")
            .strip()
            .upper()
            or None
        )
        return cat, oslot

    async def _refresh_catalog_cache(self) -> None:
        now = time.monotonic()
        mapping: dict[str, str] = {}
        slug_map: dict[str, str] = {}
        meta_map: dict[str, tuple[str | None, str | None]] = {}
        endpoints = (
            f"{self.catalog_url}/v1/catalog/admin/products",
            f"{self.catalog_url}/v1/catalog/products",
        )
        async with httpx.AsyncClient(timeout=3.0) as client:
            for endpoint in endpoints:
                try:
                    resp = await client.get(endpoint, params={"pageSize": 100})
                    if resp.status_code != 200:
                        continue
                    raw = resp.json()
                    data = raw.get("data") if isinstance(raw, dict) else None
                    products = (
                        data.get("items", [])
                        if isinstance(data, dict)
                        else (data if isinstance(data, list) else [])
                    )
                    for prod in products:
                        if not isinstance(prod, dict):
                            continue
                        pid = str(prod.get("id") or prod.get("productId") or "").strip()
                        slug = str(prod.get("slug") or "").strip()
                        if pid and slug:
                            slug_map[pid] = slug
                        cat, oslot = self._extract_catalog_meta(prod)
                        if cat or oslot:
                            if pid and pid not in meta_map:
                                meta_map[pid] = (cat, oslot)
                            if slug and slug not in meta_map:
                                meta_map[slug] = (cat, oslot)

                        variants = prod.get("variants") or []
                        first_var = variants[0] if isinstance(variants, list) and variants and isinstance(variants[0], dict) else None
                        best_prod_url = self._pick_best_garment_url(prod, first_var)
                        if best_prod_url:
                            if pid and pid not in mapping:
                                mapping[pid] = best_prod_url
                            if slug and slug not in mapping:
                                mapping[slug] = best_prod_url

                        for var in variants if isinstance(variants, list) else []:
                            if not isinstance(var, dict):
                                continue
                            vid = str(var.get("id") or "").strip()
                            vurl = self._pick_best_garment_url(prod, var) or best_prod_url
                            if vid and vurl:
                                if pid and f"{pid}:{vid}" not in mapping:
                                    mapping[f"{pid}:{vid}"] = vurl
                                if slug and f"{slug}:{vid}" not in mapping:
                                    mapping[f"{slug}:{vid}"] = vurl
                except Exception:
                    continue

        if mapping or meta_map:
            if mapping:
                self._catalog_image_cache = mapping
            if slug_map:
                self._catalog_slug_by_id = slug_map
            if meta_map:
                self._catalog_meta_cache = meta_map
            self._catalog_cache_loaded_at = now

    async def reconcile_catalog_garment_slot(
        self,
        product_id: str | None,
        requested_slot: str | None,
        requested_category: str | None,
    ) -> tuple[str, str | None]:
        """Reconcile client slot/category against authoritative catalog metadata (fail-soft when offline/unknown)."""
        norm_slot = normalize_garment_slot(requested_slot)
        pid = (product_id or "").strip()
        if not pid or pid.startswith("custom-garment-") or pid.startswith("garment-"):
            return norm_slot, requested_category

        now = time.monotonic()
        is_stale = (
            self._catalog_cache_loaded_at > 0.0
            and now - self._catalog_cache_loaded_at > 90.0
        )
        if (not self._catalog_meta_cache and self._catalog_cache_loaded_at == 0.0) or is_stale:
            try:
                await self._refresh_catalog_cache()
            except Exception:
                pass

        meta = self._catalog_meta_cache.get(pid)
        if not meta:
            return norm_slot, requested_category

        cat = (meta[0] or "").strip().upper() or None
        oslot = (meta[1] or "").strip().upper() or None
        if cat == "NONE" or oslot in ("ACCESSORY", "FOOTWEAR", "HEADWEAR", "SOCKS", "COMPANION"):
            return norm_slot, "NONE"
        if cat == "OVERALL" or oslot == "ONE_PIECE":
            return "onePiece", "OVERALL"
        if cat == "LOWER" or oslot == "BOTTOM":
            return "lower", "LOWER"
        if cat == "UPPER" or oslot in ("TOP", "OUTERWEAR"):
            return ("outerwear" if oslot == "OUTERWEAR" else "upper"), "UPPER"
        return norm_slot, requested_category

    def _garment_bucket_guard(self) -> tuple[tuple[str, str] | None, str | None]:
        """`(allowed public/garment buckets, private bucket)` for Shield 2 MinIO bucket locks."""
        if self.minio is None:
            return None, None
        return (self.minio.garments_bucket, self.minio.public_bucket), self.minio.private_bucket

    async def _fetch_url_or_minio_bytes(
        self,
        image_url: str,
        *,
        storefront_url: str = "http://127.0.0.1:3000",
    ) -> bytes | None:
        if not image_url:
            return None
        allowed_buckets, private_bucket = self._garment_bucket_guard()
        return await OutboundUrlAndSsrfGuard.resolve_public_or_garment_asset_bytes(
            image_url,
            minio=self.minio,
            minio_endpoint_url=self.minio.endpoint_url if self.minio is not None else None,
            allowed_minio_buckets=allowed_buckets,
            private_bucket=private_bucket,
            storefront_url=storefront_url or "http://127.0.0.1:3000",
            max_bytes=MAX_IMAGE_BYTES,
            min_bytes=129,
            timeout_seconds=6.0,
        )

    async def _resolve_garment_image(
        self,
        product_id: str | None,
        variant_id: str | None = None,
    ) -> tuple[bytes | None, str | None, str]:
        """Resolve real RGBA garment cutout from catalog-lookbook, MinIO, or real-assets manifest (NEVER polygon!)."""
        if not product_id:
            return None, None, ""

        now = time.monotonic()
        if now - self._catalog_cache_loaded_at > 90.0 or not self._catalog_image_cache:
            await self._refresh_catalog_cache()

        image_url = (
            self._catalog_image_cache.get(f"{product_id}:{variant_id}")
            if variant_id
            else None
        ) or self._catalog_image_cache.get(product_id)

        # If cache missed (e.g. newly seeded product), try refreshing once + direct product endpoint
        if not image_url:
            await self._refresh_catalog_cache()
            image_url = (
                self._catalog_image_cache.get(f"{product_id}:{variant_id}")
                if variant_id
                else None
            ) or self._catalog_image_cache.get(product_id)

        if not image_url:
            cleaned_pid = str(product_id or "").strip()
            if (
                cleaned_pid
                and "/" not in cleaned_pid
                and "\\" not in cleaned_pid
                and ".." not in cleaned_pid
                and "\x00" not in cleaned_pid
            ):
                encoded_pid = quote(cleaned_pid, safe="")
                try:
                    async with httpx.AsyncClient(timeout=2.5) as client:
                        resp = await client.get(f"{self.catalog_url}/v1/catalog/products/{encoded_pid}")
                        if resp.status_code == 200:
                            raw = resp.json()
                            prod = raw.get("data") if isinstance(raw, dict) else raw
                            if isinstance(prod, dict):
                                slug = str(prod.get("slug") or "").strip()
                                if slug:
                                    self._catalog_slug_by_id[product_id] = slug
                                cat, oslot = self._extract_catalog_meta(prod)
                                if cat or oslot:
                                    self._catalog_meta_cache[product_id] = (cat, oslot)
                                    prod_pid = str(prod.get("id") or prod.get("productId") or "").strip()
                                    if prod_pid:
                                        self._catalog_meta_cache[prod_pid] = (cat, oslot)
                                    if slug:
                                        self._catalog_meta_cache[slug] = (cat, oslot)
                                matched_var = None
                                for v in prod.get("variants") or []:
                                    if isinstance(v, dict) and variant_id and str(v.get("id") or "") == variant_id:
                                        matched_var = v
                                        break
                                if matched_var is None and prod.get("variants"):
                                    first_v = prod["variants"][0]
                                    if isinstance(first_v, dict):
                                        matched_var = first_v
                                image_url = self._pick_best_garment_url(prod, matched_var) or None
                except Exception:
                    pass

        if image_url:
            fetched = await self._fetch_url_or_minio_bytes(image_url)
            if fetched:
                return fetched, image_url, self._catalog_slug_by_id.get(product_id, product_id)

        return None, image_url, product_id

    async def _invoke_provider_step(
        self,
        *,
        person_bytes: bytes,
        garment_bytes: bytes | None,
        garment_url: str | None,
        slot: str,
        garment_name: str,
        color_hex: str | None,
        color_name: str | None,
        lighting_preset: str,
        pose_landmarks: dict[str, Any] | list[dict[str, Any]] | None,
        step_order: int,
        total_steps: int,
        correlation_id: str,
        garment_category: str | None = None,
        requires_full_body_framing: bool = False,
        vision_hints: dict[str, Any] | None = None,
        job_id: str = "",
        quality_mode: str | None = None,
        prefer_synthesize: bool = True,
        skip_person_enhance: bool = False,
    ) -> tuple[bytes, str, str, str, str, float, int]:
        """
        Invoke Stage 2 `provider.synthesize(TryOnGenerationRequest)` when `prefer_synthesize` and supported,
        with clean fallback to `provider.render_step(...)`.
        """
        cloth_type = normalize_cloth_type(slot)
        if prefer_synthesize and hasattr(self.provider, "synthesize"):
            gen_req = TryOnGenerationRequest(
                person_bytes=person_bytes,
                garment_bytes=garment_bytes,
                garment_image_url=garment_url,
                cloth_type=cloth_type,
                garment_name=garment_name,
                color_hex=color_hex,
                color_name=color_name,
                lighting_preset=lighting_preset,
                pose_landmarks=pose_landmarks,
                garment_category=garment_category,
                requires_full_body_framing=requires_full_body_framing,
                vision_hints=vision_hints,
                preserve_inner_top=bool(cloth_type == "outerwear" and step_order >= 2),
                skip_person_enhance=skip_person_enhance,
                step_order=step_order,
                total_steps=total_steps,
                correlation_id=correlation_id,
                job_id=job_id,
                quality_mode=normalize_quality_mode(quality_mode),
                steps=resolve_quality_mode_steps(quality_mode),
            )
            async with _acquire_p1_gpu_slot(getattr(self, "priority_scheduler", None), job_id=job_id):
                gen_res = await self.provider.synthesize(gen_req)
            provider_used = str(
                getattr(gen_res, "provider_used", None)
                or getattr(gen_res, "provider_type", None)
                or self.provider.provider_type
            )
            provider_badge = str(
                getattr(gen_res, "provider_badge", None)
                or get_provider_display_badge(provider_used)
            )
            return (
                gen_res.result_bytes,
                getattr(gen_res, "content_type", "image/webp") or "image/webp",
                provider_used,
                provider_badge,
                getattr(gen_res, "external_job_id", "") or f"{provider_used}_step_{step_order}",
                float(getattr(gen_res, "estimated_cost_usd", 0.0) or 0.0),
                int(getattr(gen_res, "latency_ms", 1) or 1),
            )

        category: VTONStepCategory = (
            "LOWER"
            if cloth_type == "lower"
            else ("OVERALL" if cloth_type == "overall" else "UPPER")
        )
        render_kwargs: dict[str, Any] = {
            "person_image_bytes": person_bytes,
            "garment_image_bytes": garment_bytes,
            "garment_image_url": garment_url,
            "garment_category": category,
            "garment_label": garment_name,
            "step_order": step_order,
            "total_steps": total_steps,
            "pose_landmarks": pose_landmarks,
        }
        render_sig = inspect.signature(self.provider.render_step)
        if "semantic_garment_category" in render_sig.parameters:
            render_kwargs["semantic_garment_category"] = garment_category
        if "requires_full_body_framing" in render_sig.parameters:
            render_kwargs["requires_full_body_framing"] = bool(requires_full_body_framing)
        if "vision_hints" in render_sig.parameters and vision_hints is not None:
            render_kwargs["vision_hints"] = vision_hints
        async with _acquire_p1_gpu_slot(getattr(self, "priority_scheduler", None), job_id=job_id):
            step_res = await self.provider.render_step(**render_kwargs)
        provider_used = str(
            (getattr(step_res, "provider_used", None) if prefer_synthesize else None)
            or step_res.provider_type
        )
        provider_badge = (
            step_res.provider_display_badge
            or get_provider_display_badge(provider_used)
        )
        return (
            step_res.image_bytes,
            step_res.content_type,
            provider_used,
            provider_badge,
            step_res.external_job_id,
            step_res.estimated_cost_usd,
            step_res.latency_ms,
        )

    async def _sync_stage2_progress(
        self,
        *,
        task: TryOnQueuedTask,
        status_val: str,
        db_status: str,
        progress_pct: int,
        stage_label: str,
        step_current: int,
        step_total: int,
        quota_remaining: int,
        expires_at_iso: str,
        expires_in_seconds: int,
        provider_used: str | None = None,
        provider_badge: str | None = None,
        job_status: str | None = None,
    ) -> None:
        await self._update_session_progress(
            session_id=task.session_id,
            status=db_status,
            progress_pct=progress_pct,
            step_order=step_current,
            step_message=stage_label,
            job_status=job_status,
        )
        state_payload: dict[str, Any] = {
            "jobId": task.session_id,
            "sessionId": task.session_id,
            "userId": task.user_id,
            "guestSessionId": task.guest_session_id,
            "status": status_val,
            "mode": task.mode,
            "progressPct": progress_pct,
            "stageLabel": stage_label,
            "stepMessage": stage_label,
            "stepCurrent": step_current,
            "stepOrder": step_current,
            "stepTotal": step_total,
            "totalSteps": step_total,
            "resultUrl": None,
            "providerUsed": provider_used,
            "providerBadge": provider_badge,
            "providerDisplayBadge": provider_badge,
            "cacheHit": False,
            "cacheKey": task.cache_key,
            "errorCode": None,
            "errorMessage": None,
            "expiresAt": expires_at_iso,
            "expiresInSeconds": expires_in_seconds,
            "quotaRemaining": quota_remaining,
            "remainingQuota": quota_remaining,
        }
        await self.cache_quota.set_job_state(
            task.session_id,
            state_payload,
            ttl_seconds=self.presign_get_ttl_seconds,
        )
        await self._emit_realtime_event(
            event_name="tryon:progress",
            session_id=task.session_id,
            correlation_id=task.correlation_id,
            traceparent=task.traceparent,
            payload=state_payload,
        )

    @staticmethod
    def _build_legacy_garment_plan(task: TryOnQueuedTask) -> list[dict[str, Any]]:
        if task.mode == "MIX_MATCH_OUTFIT":
            return [
                {
                    "slot": "upper",
                    "productId": task.upper_product_id or task.one_piece_product_id or "garment-upper",
                    "variantId": task.upper_variant_id or task.one_piece_variant_id,
                    "_pct": 45,
                    "_label": "Bước 1/2: Đang ướm phom Áo (45%)",
                },
                {
                    "slot": "lower",
                    "productId": task.lower_product_id or "garment-lower",
                    "variantId": task.lower_variant_id,
                    "_pct": 85,
                    "_label": "Bước 2/2: Đang hoàn thiện Quần nam (85%)",
                },
            ]
        if task.one_piece_product_id:
            return [{
                "slot": "onePiece",
                "productId": task.one_piece_product_id,
                "variantId": task.one_piece_variant_id,
                "_pct": 60,
                "_label": "Bước 1/1: Đang dựng phom Trang phục nguyên bộ (60%)",
            }]
        if task.lower_product_id and not task.upper_product_id:
            return [{
                "slot": "lower",
                "productId": task.lower_product_id,
                "variantId": task.lower_variant_id,
                "_pct": 60,
                "_label": "Bước 1/1: Đang dựng phom Quần nam (60%)",
            }]
        return [{
            "slot": "upper",
            "productId": task.upper_product_id or "garment-upper",
            "variantId": task.upper_variant_id,
            "_pct": 60,
            "_label": "Bước 1/1: Đang dựng phom Áo (60%)",
        }]

    async def _run_tryon_session_pipeline(
        self,
        task: TryOnQueuedTask,
        *,
        stage2_mode: bool,
        defer_failure_finalization: bool = False,
        raise_on_transient_error: bool = False,
    ) -> None:
        if self.db is None or self.minio is None:
            raise RuntimeError("Worker requires initialized TryOnDatabase and MinioStorageClient.")

        started = time.perf_counter()
        quota_snap = await self.cache_quota.get_dual_quota(
            user_id=task.user_id,
            ip_address=task.ip_address,
            loyalty_tier=task.loyalty_tier,
        )

        if stage2_mode:
            ordered_garments = sort_garments_physically([dict(g) for g in task.garments])
            if not ordered_garments:
                raise RuntimeError("No garments provided for Stage 2 try-on synthesis.")
        else:
            ordered_garments = self._build_legacy_garment_plan(task)

        total_steps = len(ordered_garments)
        initial_expires_iso = (utcnow() + timedelta(minutes=self.purge_ttl_minutes)).isoformat()

        async def _check_cancelled() -> bool:
            if not await self.cache_quota.is_job_cancelled(task.session_id):
                return False
            refunded = await self.cache_quota.refund_quota(
                task.user_id,
                task.ip_address,
                loyalty_tier=task.loyalty_tier,
                job_id=task.session_id,
            )
            await self._finalize_session_rows(
                task.session_id,
                status="CANCELLED",
                skip_terminal=True,
                step_message="Đã hủy tác vụ thử đồ — Đã hoàn trả +1 lượt thử AI",
                completed_at=utcnow(),
            )
            await self.cache_quota.set_job_state(
                task.session_id,
                {
                    "jobId": task.session_id,
                    "sessionId": task.session_id,
                    "status": "CANCELLED",
                    "progressPct": 0,
                    "stageLabel": "Đã hủy tác vụ thử đồ",
                    "stepCurrent": 0,
                    "stepTotal": total_steps,
                    "resultUrl": None,
                    "providerUsed": None,
                    "providerBadge": None,
                    "cacheHit": False,
                    "cacheKey": task.cache_key,
                    "errorCode": "JOB_CANCELLED",
                    "errorMessage": "Tác vụ thử đồ đã được người dùng hủy.",
                    "expiresAt": initial_expires_iso,
                    "expiresInSeconds": self.presign_get_ttl_seconds,
                    "quotaRemaining": refunded.remaining_quota,
                },
                ttl_seconds=300,
            )
            return True

        async def _emit_step_progress(
            *,
            db_status: str,
            progress_pct: int,
            stage_label: str,
            step_current: int,
            provider_used: str | None = None,
            provider_badge: str | None = None,
            job_status: str | None = None,
        ) -> None:
            if stage2_mode:
                await self._sync_stage2_progress(
                    task=task,
                    status_val="PROCESSING",
                    db_status=db_status,
                    progress_pct=progress_pct,
                    stage_label=stage_label,
                    step_current=step_current,
                    step_total=total_steps,
                    quota_remaining=quota_snap.remaining_quota,
                    expires_at_iso=initial_expires_iso,
                    expires_in_seconds=self.presign_get_ttl_seconds,
                    provider_used=provider_used,
                    provider_badge=provider_badge,
                    job_status=job_status,
                )
            else:
                await self._update_session_progress(
                    session_id=task.session_id,
                    status=db_status,
                    progress_pct=progress_pct,
                    step_order=step_current,
                    step_message=stage_label,
                    job_status=job_status,
                )
                await self._emit_realtime_event(
                    event_name="tryon:progress",
                    session_id=task.session_id,
                    correlation_id=task.correlation_id,
                    traceparent=task.traceparent,
                    payload={
                        "sessionId": task.session_id,
                        "status": db_status,
                        "mode": task.mode,
                        "providerUsed": provider_used or self.provider.provider_type,
                        **(
                            {"providerDisplayBadge": provider_badge}
                            if provider_badge is not None
                            else {}
                        ),
                        "progressPct": progress_pct,
                        "stepOrder": step_current,
                        "totalSteps": total_steps,
                        "stepMessage": stage_label,
                        "remainingQuota": quota_snap.remaining_quota,
                    },
                )

        current_task = asyncio.current_task()
        if current_task is not None:
            self._inflight_tasks[task.session_id] = current_task

        try:
            if stage2_mode and await _check_cancelled():
                return

            if stage2_mode:
                await _emit_step_progress(
                    db_status="PROCESSING_STEP_1",
                    progress_pct=15,
                    stage_label="Đang phân tích khung dáng & tách lớp trang phục cũ...",
                    step_current=1,
                    job_status="PROCESSING",
                )

            current_image_bytes = await self.minio.get_object_bytes(key=task.object_key)
            if not current_image_bytes:
                raise RuntimeError(
                    f"Source portrait object '{task.object_key}' not found in {self.minio.private_bucket}."
                )

            if task.simulate_failure:
                if not stage2_mode:
                    await _emit_step_progress(
                        db_status="PROCESSING_STEP_1",
                        progress_pct=25,
                        stage_label="Bước 1: Đang kết nối mô hình VTON...",
                        step_current=1,
                    )
                await asyncio.sleep(0.08)
                raise RuntimeError(
                    "Simulated VTON provider failure (simulateFailure=true) — automatic quota refund triggered."
                )

            final_content_type = "image/webp"
            actual_provider_used = str(self.provider.provider_type)
            actual_provider_badge = get_provider_display_badge(actual_provider_used)

            for idx, garment in enumerate(ordered_garments, start=1):
                if stage2_mode and await _check_cancelled():
                    return

                slot_norm = normalize_garment_slot(str(garment.get("slot") or "upper"))
                prod_id = str(garment.get("productId") or garment.get("product_id") or "").strip()
                var_id = str(garment.get("variantId") or garment.get("variant_id") or "").strip() or None
                garment_name = str(garment.get("name") or prod_id or "garment").strip()
                raw_garment_url = str(
                    garment.get("garmentImageUrl")
                    or garment.get("garment_image_url")
                    or garment.get("cleanGarmentUrl768x1024")
                    or ""
                ).strip()
                color_hex = str(garment.get("colorHex") or garment.get("color_hex") or "").strip() or None
                color_name = str(garment.get("colorName") or garment.get("color_name") or "").strip() or None

                db_step_status = "PROCESSING_STEP_1" if idx == 1 else "PROCESSING_STEP_2"
                if not stage2_mode:
                    step_pct = int(garment.get("_pct", 60))
                    step_label = str(garment.get("_label", ""))
                elif idx == 1:
                    step_pct = 45
                    step_label = f"Đang ướm phom vải & xử lý cổ áo (Bước 1/{total_steps})..."
                elif idx == 2:
                    step_pct = 72
                    step_label = (
                        f"Đang khoác thêm lớp áo ngoài (Bước 2/{total_steps})..."
                        if slot_norm == "outerwear"
                        else f"Đang phối tiếp trang phục thân dưới (Bước 2/{total_steps})..."
                    )
                else:
                    step_pct = 80
                    step_label = f"Đang khoác thêm lớp áo ngoài (Bước {idx}/{total_steps})..."

                step1_cache_key = ""
                if stage2_mode and idx == 1 and total_steps >= 2 and task.person_frame_sha256:
                    step1_cache_key = compute_v2_step1_cache_key(
                        person_frame_sha256=task.person_frame_sha256,
                        step1_garment=garment,
                        lighting_preset=task.lighting_preset,
                        quality_mode=task.quality_mode,
                    )
                    cached_step1 = await self.cache_quota.get_cached(step1_cache_key)
                    cached_s1_key = (
                        str(cached_step1.get("step1ObjectKey"))
                        if isinstance(cached_step1, dict) and cached_step1.get("step1ObjectKey")
                        else None
                    )
                    if cached_s1_key and await self.minio.head_object(key=cached_s1_key):
                        s1_bytes = await self.minio.get_object_bytes(key=cached_s1_key)
                        if s1_bytes:
                            current_image_bytes = s1_bytes
                            final_content_type = str(cached_step1.get("contentType") or "image/webp")
                            actual_provider_used = str(cached_step1.get("providerUsed") or actual_provider_used)
                            actual_provider_badge = str(cached_step1.get("providerBadge") or actual_provider_badge)
                            await _emit_step_progress(
                                db_status=db_step_status,
                                progress_pct=step_pct,
                                stage_label=f"Tái sử dụng lớp áo từ bộ nhớ đệm (Bước 1/{total_steps})...",
                                step_current=1,
                                provider_used=actual_provider_used,
                                provider_badge=actual_provider_badge,
                                job_status="PROCESSING",
                            )
                            await self._mark_job_completed(
                                session_id=task.session_id,
                                step_order=1,
                                external_job_id="step1_cache_hit",
                                estimated_cost_usd=0.0,
                                api_latency_ms=1,
                            )
                            continue

                await _emit_step_progress(
                    db_status=db_step_status,
                    progress_pct=step_pct,
                    stage_label=step_label,
                    step_current=idx,
                    provider_used=actual_provider_used,
                    provider_badge=actual_provider_badge,
                    job_status="PROCESSING",
                )

                garment_bytes: bytes | None = None
                garment_url: str | None = raw_garment_url or None
                if raw_garment_url:
                    garment_bytes = await self._fetch_url_or_minio_bytes(
                        raw_garment_url,
                        storefront_url=task.storefront_url,
                    )
                if not garment_bytes and prod_id:
                    resolved_bytes, resolved_url, resolved_label = await self._resolve_garment_image(
                        prod_id,
                        var_id,
                    )
                    if resolved_bytes:
                        garment_bytes = resolved_bytes
                    if resolved_url and not garment_url:
                        garment_url = resolved_url
                    if resolved_label and (not stage2_mode or not garment_name):
                        garment_name = resolved_label

                step_garment_category = (
                    str(
                        garment.get("garmentCategory")
                        or garment.get("garment_category")
                        or task.garment_category
                        or ""
                    ).strip()
                    or None
                )
                slot_norm, step_garment_category = await self.reconcile_catalog_garment_slot(
                    prod_id,
                    slot_norm,
                    step_garment_category,
                )
                step_vision_hints = task.vision_hints
                if slot_norm == "lower" and isinstance(step_vision_hints, dict) and (
                    "sleeveStyleHint" in step_vision_hints
                    or "sleeve_style_hint" in step_vision_hints
                ):
                    # Avoid leaking upper-garment short_sleeve hint into lower-body mask truncation
                    step_vision_hints = {
                        k: v
                        for k, v in step_vision_hints.items()
                        if k not in ("sleeveStyleHint", "sleeve_style_hint")
                    } or None
                step_pose_landmarks = task.pose_landmarks
                bare_leg_bytes: bytes | None = None
                paste_back: Callable[[bytes], bytes] | None = None
                if (
                    slot_norm == "lower"
                    and garment_bytes
                    and await asyncio.to_thread(
                        _is_short_bottom_garment,
                        GpuRenderSlotMeta(
                            slot="BOTTOM",
                            product_id=prod_id,
                            gender_affinity="",
                            title=garment_name,
                            garment_category=step_garment_category,
                            # Base64 text can contain "short" by chance.
                            image_url=None if (garment_url or "").startswith("data:") else garment_url,
                        ),
                        garment_bytes,
                    )
                ):
                    framed = await asyncio.to_thread(
                        _frame_photo_for_shorts, current_image_bytes, garment_bytes
                    )
                    if framed is not None:
                        framed_bytes, paste_back = framed
                        current_image_bytes, bare_leg_bytes = [
                            await asyncio.to_thread(
                                _prepare_person_bare_legs_for_shorts,
                                framed_bytes,
                                start_frac=start_frac,
                            )
                            for start_frac in (0.36, 0.22)
                        ]
                        if bare_leg_bytes is framed_bytes:
                            # Already bare-legged, so there is nothing to blend back in.
                            bare_leg_bytes = None
                        # The renderer reads this hint as "stop the garment above the knee".
                        step_vision_hints = {**(step_vision_hints or {}), "sleeveStyleHint": "short_sleeve"}
                        # The landmarks belong to the photo, not to the re-framed picture.
                        step_pose_landmarks = None
                raw_g_full_body = garment.get("requiresFullBodyFraming")
                if raw_g_full_body is None:
                    raw_g_full_body = garment.get("requires_full_body_framing")
                step_full_body = (
                    bool(raw_g_full_body)
                    if raw_g_full_body is not None
                    else bool(task.requires_full_body_framing)
                )

                poller_task: asyncio.Task[None] | None = None
                if stage2_mode:
                    band_start, band_end = self._compute_step_progress_band(idx, total_steps)
                    local_gpu_provider = self._resolve_local_gpu_provider()
                    if local_gpu_provider is not None and callable(
                        getattr(local_gpu_provider, "fetch_job_progress", None)
                    ):
                        async def _poll_worker_progress(
                            *,
                            _step_idx: int = idx,
                            _db_step_status: str = db_step_status,
                            _band_start: int = band_start,
                            _band_end: int = band_end,
                            _fallback_label: str = step_label,
                        ) -> None:
                            last_pct = _band_start
                            last_label = _fallback_label
                            interval = max(0.01, float(self.progress_poll_interval_seconds or 1.5))
                            while True:
                                await asyncio.sleep(interval)
                                if await self.cache_quota.is_job_cancelled(task.session_id):
                                    if callable(getattr(local_gpu_provider, "cancel_job", None)):
                                        try:
                                            await local_gpu_provider.cancel_job(task.session_id)
                                        except Exception:
                                            pass
                                    return
                                try:
                                    prog = await local_gpu_provider.fetch_job_progress(task.session_id)
                                except Exception:
                                    continue
                                if not isinstance(prog, dict):
                                    continue
                                raw_pct_val = prog.get("progressPct")
                                mapped_pct = last_pct
                                if isinstance(raw_pct_val, (int, float)):
                                    clamped = max(0.0, min(100.0, float(raw_pct_val)))
                                    mapped_pct = max(
                                        _band_start,
                                        min(
                                            _band_end,
                                            int(round(_band_start + (_band_end - _band_start) * (clamped / 100.0))),
                                        ),
                                    )
                                raw_step, raw_total = prog.get("step"), prog.get("totalSteps")
                                worker_msg = str(prog.get("message") or "").strip()
                                if (
                                    isinstance(raw_step, int)
                                    and isinstance(raw_total, int)
                                    and raw_total > 0
                                    and raw_step > 0
                                ):
                                    live_label = (
                                        f"Đang dệt phom vải AI (Bước {_step_idx}/{total_steps} · bước {raw_step}/{raw_total})..."
                                        if total_steps > 1
                                        else f"Đang dệt phom vải AI (bước {raw_step}/{raw_total})..."
                                    )
                                else:
                                    live_label = worker_msg or _fallback_label
                                if mapped_pct > last_pct or (live_label != last_label and mapped_pct >= last_pct):
                                    last_pct, last_label = max(last_pct, mapped_pct), live_label
                                    try:
                                        await _emit_step_progress(
                                            db_status=_db_step_status,
                                            progress_pct=last_pct,
                                            stage_label=last_label,
                                            step_current=_step_idx,
                                            provider_used=actual_provider_used,
                                            provider_badge=actual_provider_badge,
                                            job_status="PROCESSING",
                                        )
                                    except Exception:
                                        pass

                        poller_task = asyncio.create_task(
                            _poll_worker_progress(),
                            name=f"tryon-progress-{task.session_id[:8]}-{idx}",
                        )

                try:
                    (
                        step_bytes,
                        step_ct,
                        step_provider_used,
                        step_provider_badge,
                        step_ext_id,
                        step_cost_usd,
                        step_latency_ms,
                    ) = await self._invoke_provider_step(
                        person_bytes=current_image_bytes,
                        garment_bytes=garment_bytes,
                        garment_url=garment_url,
                        slot=slot_norm,
                        garment_name=garment_name,
                        color_hex=color_hex,
                        color_name=color_name,
                        lighting_preset=task.lighting_preset,
                        pose_landmarks=step_pose_landmarks,
                        step_order=idx,
                        total_steps=total_steps,
                        correlation_id=task.correlation_id,
                        garment_category=step_garment_category,
                        requires_full_body_framing=step_full_body,
                        vision_hints=step_vision_hints,
                        job_id=task.session_id,
                        prefer_synthesize=stage2_mode,
                        skip_person_enhance=paste_back is not None,
                        **(
                            {"quality_mode": task.quality_mode}
                            if task.quality_mode is not None
                            else {}
                        ),
                    )
                finally:
                    if poller_task is not None:
                        poller_task.cancel()
                        await asyncio.gather(poller_task, return_exceptions=True)

                current_image_bytes = step_bytes
                final_content_type = step_ct
                if bare_leg_bytes is not None:
                    current_image_bytes = await asyncio.to_thread(
                        _harmonize_shorts_bare_knees, current_image_bytes, bare_leg_bytes
                    )
                if paste_back is not None:
                    current_image_bytes = await asyncio.to_thread(paste_back, current_image_bytes)
                    final_content_type = "image/webp"
                actual_provider_used = step_provider_used
                actual_provider_badge = step_provider_badge

                await self._mark_job_completed(
                    session_id=task.session_id,
                    step_order=idx,
                    external_job_id=step_ext_id,
                    estimated_cost_usd=step_cost_usd,
                    api_latency_ms=step_latency_ms,
                )

                if stage2_mode and idx == 1 and total_steps >= 2 and step1_cache_key:
                    s1_ext = (
                        "png"
                        if final_content_type == "image/png"
                        else ("jpg" if final_content_type == "image/jpeg" else "webp")
                    )
                    s1_obj_key = f"intermediate/{task.session_id}_step1.{s1_ext}"
                    try:
                        await self.minio.put_object_bytes(
                            key=s1_obj_key,
                            data=current_image_bytes,
                            content_type=final_content_type,
                        )
                        await self.cache_quota.set_cached(
                            step1_cache_key,
                            {
                                "step1ObjectKey": s1_obj_key,
                                "contentType": final_content_type,
                                "providerUsed": actual_provider_used,
                                "providerBadge": actual_provider_badge,
                                "sessionId": task.session_id,
                                "createdAt": utcnow().isoformat(),
                            },
                            ttl_seconds=self.presign_get_ttl_seconds,
                        )
                    except Exception as cache_exc:
                        logger.debug("Step 1 intermediate cache store skipped: %s", cache_exc)

            if stage2_mode:
                if await _check_cancelled():
                    return
                await _emit_step_progress(
                    db_status="PROCESSING_STEP_2" if total_steps > 1 else "PROCESSING_STEP_1",
                    progress_pct=85,
                    stage_label="Đang dệt nếp gấp & cân bằng ánh sáng phòng...",
                    step_current=total_steps,
                    provider_used=actual_provider_used,
                    provider_badge=actual_provider_badge,
                )

            result_object_key = await self._store_session_result(
                task.session_id,
                current_image_bytes,
                fit_768x1024=stage2_mode,
            )
            result_url = result_image_url(task.session_id)

            now = utcnow()
            expires_at = now + timedelta(minutes=self.purge_ttl_minutes)
            expires_at_iso = expires_at.isoformat()
            total_duration_ms = max(1, int((time.perf_counter() - started) * 1000))
            done_msg = (
                "Hoàn tất ướm thử"
                if stage2_mode
                else "Hoàn tất ướm thử AI — Ảnh tự động xóa sau 15 phút"
            )
            cache_store_key = (task.cache_key or task.cache_hash) if stage2_mode else task.cache_hash

            if stage2_mode:
                await self.cache_quota.set_cached(
                    cache_store_key,
                    {
                        "resultObjectKey": result_object_key,
                        "sessionId": task.session_id,
                        "jobId": task.session_id,
                        "mode": task.mode,
                        "stepTotal": total_steps,
                        "providerUsed": actual_provider_used,
                        "providerBadge": actual_provider_badge,
                        "providerDisplayBadge": actual_provider_badge,
                        "lightingPreset": task.lighting_preset,
                        "createdAt": now.isoformat(),
                        "expiresAt": expires_at_iso,
                    },
                    ttl_seconds=self.presign_get_ttl_seconds,
                )
                demand_signals: dict[str, str | None] = {}
                for g in ordered_garments:
                    pid = str(g.get("productId") or g.get("product_id") or "").strip()
                    if pid and pid not in demand_signals:
                        demand_signals[pid] = (
                            str(g.get("variantId") or g.get("variant_id") or "").strip() or None
                        )
                completed_payload: dict[str, Any] = {
                    "jobId": task.session_id,
                    "sessionId": task.session_id,
                    "userId": task.user_id,
                    "guestSessionId": task.guest_session_id,
                    "status": "COMPLETED",
                    "mode": task.mode,
                    "providerUsed": actual_provider_used,
                    "providerBadge": actual_provider_badge,
                    "providerDisplayBadge": actual_provider_badge,
                    "cleanCollarApplied": True,
                    "progressPct": 100,
                    "stageLabel": done_msg,
                    "stepMessage": done_msg,
                    "stepCurrent": total_steps,
                    "stepOrder": total_steps,
                    "stepTotal": total_steps,
                    "totalSteps": total_steps,
                    "resultUrl": result_url,
                    "resultImageUrl": result_url,
                    "sanitizedMinioPresignedUrl": result_url,
                    "cacheHit": False,
                    "cacheKey": task.cache_key,
                    "errorCode": None,
                    "errorMessage": None,
                    "expiresAt": expires_at_iso,
                    "purgeAt": expires_at_iso,
                    "expiresInSeconds": self.presign_get_ttl_seconds,
                    "totalDurationMs": total_duration_ms,
                    "quotaRemaining": quota_snap.remaining_quota,
                    "remainingQuota": quota_snap.remaining_quota,
                    "isPurged": False,
                }
                await self.cache_quota.set_job_state(
                    task.session_id,
                    completed_payload,
                    ttl_seconds=self.presign_get_ttl_seconds,
                )
                await self._persist_completed_session(
                    task,
                    result_object_key=result_object_key,
                    now=now,
                    result_expires_at=expires_at,
                    demand_signals=demand_signals,
                    signal_type="THU_THANH_CONG",
                    provider_used=actual_provider_used[:32],
                    provider_display_badge=actual_provider_badge[:96],
                    step_order=total_steps,
                    step_message=done_msg,
                    total_duration_ms=total_duration_ms,
                    expires_at=expires_at,
                )
            else:
                product_ids = (task.upper_product_id, task.lower_product_id, task.one_piece_product_id)
                await self._persist_completed_session(
                    task,
                    result_object_key=result_object_key,
                    now=now,
                    result_expires_at=expires_at,
                    demand_signals={pid: None for pid in product_ids if pid},
                    signal_type="TRYON_COMPLETED",
                    provider_used=actual_provider_used,
                    provider_display_badge=actual_provider_badge,
                    step_order=total_steps,
                    step_message=done_msg,
                    total_duration_ms=total_duration_ms,
                )
                await self.cache_quota.set_cached(
                    cache_store_key,
                    {
                        "resultObjectKey": result_object_key,
                        "sessionId": task.session_id,
                        "mode": task.mode,
                        "providerUsed": actual_provider_used,
                        "providerDisplayBadge": actual_provider_badge,
                        "createdAt": now.isoformat(),
                        "expiresAt": expires_at_iso,
                    },
                    ttl_seconds=self.presign_get_ttl_seconds,
                )
                completed_payload = {
                    "sessionId": task.session_id,
                    "status": "COMPLETED",
                    "mode": task.mode,
                    "providerUsed": actual_provider_used,
                    "providerDisplayBadge": actual_provider_badge,
                    "progressPct": 100,
                    "stepOrder": total_steps,
                    "totalSteps": total_steps,
                    "stepMessage": done_msg,
                    "resultUrl": result_url,
                    "sanitizedMinioPresignedUrl": result_url,
                    "errorCode": None,
                    "errorMessage": None,
                    "expiresAt": expires_at_iso,
                    "purgeAt": expires_at_iso,
                    "totalDurationMs": total_duration_ms,
                    "remainingQuota": quota_snap.remaining_quota,
                    "isPurged": False,
                }

            await self._emit_realtime_event(
                event_name="tryon:completed",
                session_id=task.session_id,
                correlation_id=task.correlation_id,
                traceparent=task.traceparent,
                payload=completed_payload,
            )

        except asyncio.CancelledError:
            if stage2_mode and await self.cache_quota.is_job_cancelled(task.session_id):
                local_gpu = self._resolve_local_gpu_provider()
                if local_gpu is not None and callable(getattr(local_gpu, "cancel_job", None)):
                    try:
                        await local_gpu.cancel_job(task.session_id)
                    except Exception:
                        pass
                await _check_cancelled()
                return
            raise

        except Exception as exc:
            if stage2_mode and await self.cache_quota.is_job_cancelled(task.session_id):
                await _check_cancelled()
                return

            is_pose_err = isinstance(exc, PoseTooCloseError) or getattr(exc, "code", "") in (
                "POSE_TOO_CLOSE",
                "NO_PERSON_DETECTED",
            )
            is_upstream_domain_err = isinstance(
                exc, (LocalVtonWorkerOfflineError, VtonUpstreamBusyError)
            )
            default_err_code = "VTON_SYNTHESIS_FAILED" if stage2_mode else "VTON_PROVIDER_ERROR"
            error_code = (
                str(getattr(exc, "code", "") or "POSE_TOO_CLOSE")
                if is_pose_err
                else (
                    str(getattr(exc, "code", "") or "LOCAL_VTON_WORKER_OFFLINE")
                    if (stage2_mode and is_upstream_domain_err)
                    else ("SIMULATED_FAILURE" if task.simulate_failure else default_err_code)
                )
            )
            can_defer = (
                (not is_pose_err)
                and (not task.simulate_failure)
                and _is_retryable_tryon_exception(exc)
                if stage2_mode
                else (not is_pose_err)
            )
            if can_defer and defer_failure_finalization:
                raise

            if stage2_mode:
                error_msg = (
                    str(getattr(exc, "message", "") or exc)
                    if (is_pose_err or is_upstream_domain_err)
                    else "Không thể xử lý ảnh thử đồ lúc này — Đã hoàn trả lại +1 lượt thử đồ AI."
                )
                stage_fail_label = _stage_failure_label_for_code(error_code, is_pose_err=is_pose_err)
                refunded_snap = await self.cache_quota.refund_quota(
                    task.user_id,
                    task.ip_address,
                    loyalty_tier=task.loyalty_tier,
                    job_id=task.session_id,
                )
            else:
                error_msg = (
                    str(getattr(exc, "message", "") or exc)
                    if is_pose_err
                    else (str(exc) or exc.__class__.__name__)
                )
                stage_fail_label = (
                    "Ảnh chụp quá gần khuôn mặt — Đã hoàn trả lại +1 lượt thử đồ AI"
                    if is_pose_err
                    else "Xử lý thất bại — Đã hoàn trả lại +1 lượt thử đồ AI"
                )
                refunded_snap = await self.cache_quota.refund_dual_quota(
                    user_id=task.user_id,
                    ip_address=task.ip_address,
                    loyalty_tier=task.loyalty_tier,
                )

            total_duration_ms = max(1, int((time.perf_counter() - started) * 1000))
            now = utcnow()
            default_badge = get_provider_display_badge(self.provider.provider_type)
            await self._finalize_session_rows(
                task.session_id,
                status="FAILED",
                error_code=error_code[:64],
                error_message=error_msg,
                provider_display_badge=default_badge,
                step_message=stage_fail_label,
                total_duration_ms=total_duration_ms,
                completed_at=now,
            )

            failed_payload: dict[str, Any] = {
                "sessionId": task.session_id,
                "status": "FAILED",
                "mode": task.mode,
                "providerUsed": str(self.provider.provider_type),
                "providerDisplayBadge": default_badge,
                "progressPct": 0,
                "stepOrder": 0,
                "totalSteps": total_steps,
                "stepMessage": stage_fail_label,
                "resultUrl": None,
                "errorCode": error_code,
                "message": error_msg,
                "errorMessage": error_msg,
                "totalDurationMs": total_duration_ms,
                "remainingQuota": refunded_snap.remaining_quota,
                "quotaRefunded": True,
            }
            if stage2_mode:
                err_details = getattr(exc, "details", None)
                failed_payload.update(
                    {
                        "jobId": task.session_id,
                        "userId": task.user_id,
                        "guestSessionId": task.guest_session_id,
                        "providerBadge": default_badge,
                        "stageLabel": stage_fail_label,
                        "stepCurrent": 0,
                        "stepTotal": total_steps,
                        "resultImageUrl": None,
                        "cacheHit": False,
                        "cacheKey": task.cache_key,
                        "expiresAt": initial_expires_iso,
                        "expiresInSeconds": 0,
                        "quotaRemaining": refunded_snap.remaining_quota,
                    }
                )
                if isinstance(err_details, dict) and err_details:
                    failed_payload["errorDetails"] = err_details
                await self.cache_quota.set_job_state(
                    task.session_id,
                    failed_payload,
                    ttl_seconds=300,
                )

            await self._emit_realtime_event(
                event_name="tryon:failed",
                session_id=task.session_id,
                correlation_id=task.correlation_id,
                traceparent=task.traceparent,
                payload=failed_payload,
            )
            if (
                (not is_pose_err)
                and error_code != "LOCAL_VTON_CANCELLED"
                and raise_on_transient_error
            ):
                raise
        finally:
            if (
                current_task is not None
                and self._inflight_tasks.get(task.session_id) is current_task
            ):
                self._inflight_tasks.pop(task.session_id, None)

    async def _execute_stage2_session(
        self,
        task: TryOnQueuedTask,
        *,
        defer_failure_finalization: bool = False,
        raise_on_transient_error: bool = False,
    ) -> None:
        await self._run_tryon_session_pipeline(
            task,
            stage2_mode=True,
            defer_failure_finalization=defer_failure_finalization,
            raise_on_transient_error=raise_on_transient_error,
        )

    async def execute_session(
        self,
        task: TryOnQueuedTask,
        *,
        defer_failure_finalization: bool = False,
        raise_on_transient_error: bool = False,
    ) -> None:
        await self._run_tryon_session_pipeline(
            task,
            stage2_mode=bool(task.is_stage2 and task.garments),
            defer_failure_finalization=defer_failure_finalization,
            raise_on_transient_error=raise_on_transient_error,
        )

    async def _update_session_progress(
        self,
        *,
        session_id: str,
        status: str,
        progress_pct: int,
        step_order: int,
        step_message: str,
        job_status: str | None = None,
    ) -> None:
        if self.db is None:
            return
        async with self.db.session() as db_sess:
            sess_row = await db_sess.get(TryOnSession, session_id)
            if sess_row is not None:
                sess_row.status = status
                sess_row.progress_pct = progress_pct
                sess_row.step_order = step_order
                sess_row.step_message = step_message
            if job_status is not None:
                job_res = await db_sess.execute(
                    select(TryOnJob).where(
                        TryOnJob.session_id == session_id,
                        TryOnJob.step_order == step_order,
                    )
                )
                job = job_res.scalar_one_or_none()
                if job is not None:
                    job.status = job_status
            await db_sess.commit()

    async def _mark_job_completed(
        self,
        *,
        session_id: str,
        step_order: int,
        external_job_id: str,
        estimated_cost_usd: float,
        api_latency_ms: int,
    ) -> None:
        if self.db is None:
            return
        async with self.db.session() as db_sess:
            job_res = await db_sess.execute(
                select(TryOnJob).where(
                    TryOnJob.session_id == session_id,
                    TryOnJob.step_order == step_order,
                )
            )
            job = job_res.scalar_one_or_none()
            if job is not None:
                job.status = "COMPLETED"
                job.external_job_id = external_job_id
                job.estimated_cost_usd = estimated_cost_usd
                job.api_latency_ms = api_latency_ms
            await db_sess.commit()

    async def _finalize_session_rows(
        self,
        session_id: str,
        *,
        status: str,
        skip_terminal: bool = False,
        **fields: Any,
    ) -> None:
        """Set TryOnSession `status` + fields and flip its QUEUED/PROCESSING jobs to the same status."""
        async with self.db.session() as db_sess:
            sess_row = await db_sess.get(TryOnSession, session_id)
            if sess_row is not None and not (
                skip_terminal and sess_row.status in ("COMPLETED", "FAILED")
            ):
                sess_row.status = status
                for attr, value in fields.items():
                    setattr(sess_row, attr, value)
            jobs_res = await db_sess.execute(
                select(TryOnJob).where(TryOnJob.session_id == session_id)
            )
            for job in jobs_res.scalars().all():
                if job.status in ("QUEUED", "PROCESSING"):
                    job.status = status
            await db_sess.commit()

    async def _store_session_result(
        self,
        session_id: str,
        image_bytes: bytes,
        *,
        fit_768x1024: bool,
    ) -> str:
        """Shield 3: strip EXIF -> clean WebP at private `results/{id}.webp`; returns the object key."""
        clean = await asyncio.to_thread(
            MagicBytesAndPillowSanitizer.sanitize_and_reencode_image,
            image_bytes,
        )
        if fit_768x1024:
            clean, _ = await asyncio.to_thread(_normalize_output_768x1024, clean, "image/webp")
        object_key = f"results/{session_id}.webp"
        await self.minio.put_object_bytes(key=object_key, data=clean, content_type="image/webp")
        return object_key

    async def _persist_completed_session(
        self,
        task: TryOnQueuedTask,
        *,
        result_object_key: str,
        now: datetime,
        result_expires_at: datetime,
        demand_signals: dict[str, str | None],
        signal_type: str,
        **session_fields: Any,
    ) -> None:
        """One commit: TryOnSession=COMPLETED, TryOnResult (15-min purge) & anonymous `{productId: skuId}` demand signals."""
        async with self.db.session() as db_sess:
            sess_row = await db_sess.get(TryOnSession, task.session_id)
            if sess_row is not None:
                sess_row.status = "COMPLETED"
                sess_row.error_code = None
                sess_row.error_message = None
                sess_row.progress_pct = 100
                sess_row.completed_at = now
                for attr, value in session_fields.items():
                    setattr(sess_row, attr, value)
            db_sess.add(
                TryOnResult(
                    id=str(uuid4()),
                    session_id=task.session_id,
                    result_object_key=result_object_key,
                    is_purged=False,
                    satisfaction_rating=None,
                    expires_at=result_expires_at,
                    created_at=now,
                )
            )
            for pid, sku_id in demand_signals.items():
                db_sess.add(
                    TryOnDemandEvent(
                        id=str(uuid4()),
                        product_id=pid,
                        sku_id=sku_id,
                        session_id=task.session_id,
                        user_id=task.user_id,
                        signal_type=signal_type,
                        created_at=now,
                    )
                )
            await db_sess.commit()

    # -------------------------------------------------------------------------
    # Durable RabbitMQ topology & 3-tier retry -> DLQ consumer methods (P2-4.1)
    # -------------------------------------------------------------------------

    async def _reopen_channel_after_precondition(self, channel: Any) -> Any:
        conn = self._connection or getattr(channel, "connection", None)
        if conn is not None and not getattr(conn, "is_closed", False):
            new_ch = await conn.channel()
            await new_ch.set_qos(prefetch_count=self.topology.prefetch_count)
            self._channel = new_ch
            return new_ch
        return channel

    async def _declare_exchange_safe(
        self,
        channel: Any,
        name: str,
        exchange_type: Any,
        *,
        durable: bool = True,
    ) -> tuple[Any, Any]:
        try:
            ex = await channel.declare_exchange(name, exchange_type, durable=durable)
            return channel, ex
        except ChannelPreconditionFailed as exc:
            logger.warning(
                "Exchange '%s' already exists with different attributes (%s); attaching passively.",
                name,
                exc,
            )
            channel = await self._reopen_channel_after_precondition(channel)
            ex = await channel.declare_exchange(name, exchange_type, passive=True)
            return channel, ex

    async def _declare_queue_safe(
        self,
        channel: Any,
        name: str,
        *,
        durable: bool = True,
        arguments: dict[str, Any] | None = None,
    ) -> tuple[Any, Any]:
        try:
            q = await channel.declare_queue(
                name,
                durable=durable,
                arguments=arguments,
            )
            return channel, q
        except ChannelPreconditionFailed as exc:
            logger.warning(
                "Queue '%s' already exists with different arguments (%s); attaching passively without crashing.",
                name,
                exc,
            )
            channel = await self._reopen_channel_after_precondition(channel)
            q = await channel.declare_queue(name, passive=True)
            return channel, q

    async def declare_topology(self, channel: Any) -> Any:
        await channel.set_qos(prefetch_count=self.topology.prefetch_count)

        async def _declare_exchanges(ch: Any) -> tuple[Any, Any, Any, Any]:
            ch, direct_ex = await self._declare_exchange_safe(
                ch, self.topology.exchange, ExchangeType.DIRECT, durable=True
            )
            ch, dlx_ex = await self._declare_exchange_safe(
                ch, self.topology.dlx, ExchangeType.DIRECT, durable=True
            )
            ch, domain_ex = await self._declare_exchange_safe(
                ch, self.topology.domain_exchange, ExchangeType.TOPIC, durable=True
            )
            return ch, direct_ex, dlx_ex, domain_ex

        channel, direct_exchange, dlx_exchange, domain_exchange = await _declare_exchanges(channel)

        async def _declare_queue_rebind(
            name: str,
            *,
            arguments: dict[str, Any] | None = None,
        ) -> Any:
            nonlocal channel, direct_exchange, dlx_exchange, domain_exchange
            prev_ch = channel
            channel, q = await self._declare_queue_safe(channel, name, durable=True, arguments=arguments)
            if channel is not prev_ch:
                channel, direct_exchange, dlx_exchange, domain_exchange = await _declare_exchanges(channel)
            return q

        # Dead-Letter Queue bound to `atelier.tryon.dlx` with BOTH `atelier.tryon.dlq` AND `tryon.jobs`
        dlq = await _declare_queue_rebind(self.topology.dlq)
        await dlq.bind(dlx_exchange, routing_key=self.topology.dlq)
        await dlq.bind(dlx_exchange, routing_key=self.topology.routing_key)

        # 3 Durable Delayed Retry Queues (2s -> 10s -> 30s) -> dead-letter back to `tryon.jobs`
        for idx, ttl_ms in enumerate(self.topology.retry_tiers_ms, start=1):
            retry_queue_name = f"atelier.tryon.retry.{idx}"
            retry_queue = await _declare_queue_rebind(
                retry_queue_name,
                arguments={
                    "x-message-ttl": ttl_ms,
                    "x-dead-letter-exchange": self.topology.exchange,
                    "x-dead-letter-routing-key": self.topology.routing_key,
                },
            )
            await retry_queue.bind(direct_exchange, routing_key=retry_queue_name)

        # Primary durable queue `tryon.jobs` -> dead-letters rejected messages to `atelier.tryon.dlx` / `atelier.tryon.dlq`
        main_queue = await _declare_queue_rebind(
            self.topology.queue,
            arguments={
                "x-dead-letter-exchange": self.topology.dlx,
                "x-dead-letter-routing-key": self.topology.dlq,
            },
        )
        await main_queue.bind(direct_exchange, routing_key=self.topology.routing_key)

        self._channel = channel
        self._direct_exchange = direct_exchange
        self._dlx_exchange = dlx_exchange
        self._domain_exchange = domain_exchange
        return main_queue

    async def _publish_retry_or_dlq_task(
        self,
        *,
        original_body: bytes,
        task: TryOnQueuedTask,
        headers: dict[str, Any],
        attempt: int,
        fast_dlq: bool,
        error_reason: str,
        error_code: str = "",
        max_retries_override: int | None = None,
    ) -> str:
        """
        Route failed task to delayed retry tier `atelier.tryon.retry.{1..N}` (if attempt < max_retries and not fast_dlq),
        or publish full error envelope to `atelier.tryon.dlx` -> `atelier.tryon.dlq` (`DeliveryMode.PERSISTENT`).
        """
        max_retries = (
            max_retries_override
            if max_retries_override is not None
            else len(self.topology.retry_tiers_ms)
        )
        if (not fast_dlq) and attempt < max_retries:
            next_attempt = attempt + 1
            retry_routing_key = f"atelier.tryon.retry.{next_attempt}"
            next_headers = {
                **headers,
                "x-retry-attempt": next_attempt,
                "x-retry-count": next_attempt,
                "x-last-error": error_reason[:500],
                "x-session-id": task.session_id,
                "x-correlation-id": task.correlation_id,
            }
            exchange = self._direct_exchange or (
                await self._channel.get_exchange(self.topology.exchange)
                if self._channel is not None
                else None
            )
            if exchange is not None and Message is not None:
                await exchange.publish(
                    self._persistent_json_message(original_body, headers=next_headers),
                    routing_key=retry_routing_key,
                )
            return retry_routing_key

        resolved_dlq_code = (
            "SIMULATED_FAILURE"
            if task.simulate_failure
            else (error_code or "VTON_WORKER_RETRIES_EXHAUSTED")
        )
        dlq_envelope = {
            "eventName": "tryon.job.dead_lettered",
            "sessionId": task.session_id,
            "jobId": task.session_id,
            "correlationId": task.correlation_id,
            "errorCode": resolved_dlq_code,
            "errorMessage": error_reason[:1000],
            "retryAttempts": attempt,
            "maxRetries": max_retries,
            "fastDlq": fast_dlq,
            "failedAt": utcnow().isoformat(),
            "task": task.to_dict(),
        }
        dlq_headers = {
            **headers,
            "x-retry-attempt": attempt,
            "x-retry-count": attempt,
            "x-dead-lettered": True,
            "x-fast-dlq": fast_dlq,
            "x-last-error": error_reason[:500],
            "x-session-id": task.session_id,
            "x-correlation-id": task.correlation_id,
        }
        dlx = self._dlx_exchange or (
            await self._channel.get_exchange(self.topology.dlx)
            if self._channel is not None
            else None
        )
        if dlx is not None and Message is not None:
            await dlx.publish(
                self._persistent_json_message(dlq_envelope, headers=dlq_headers),
                routing_key=self.topology.dlq,
            )
        return self.topology.dlq

    async def _on_rabbitmq_message(self, message: Any) -> None:
        """Primary durable `tryon.jobs` consumer callback with strict manual ack/nack & 3-tier retry -> DLQ."""
        raw_headers = dict(getattr(message, "headers", None) or {})
        try:
            attempt = int(
                raw_headers.get("x-retry-attempt", raw_headers.get("x-retry-count", 0)) or 0
            )
        except (TypeError, ValueError):
            attempt = 0

        try:
            payload = json.loads(message.body.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("Expected JSON object payload on tryon.jobs")
        except Exception as exc:
            logger.error(
                "Corrupt/non-JSON tryon.jobs message (%s); nack(requeue=False) -> %s",
                exc,
                self.topology.dlq,
            )
            await message.nack(requeue=False)
            return

        # 1. Full TryOnQueuedTask message (primary Stage 1 & Stage 2 durable pipeline)
        is_queued_task = isinstance(payload.get("task"), dict) or (
            "session_id" in payload and "object_key" in payload
        )
        if is_queued_task:
            try:
                task = TryOnQueuedTask.from_wire_payload(payload)
            except Exception as exc:
                logger.error(
                    "Invalid TryOnQueuedTask schema (%s); nack(requeue=False) -> %s",
                    exc,
                    self.topology.dlq,
                )
                await message.nack(requeue=False)
                return

            fast_dlq = bool(task.simulate_failure or raw_headers.get("x-fast-dlq"))
            max_retries = min(MAX_TRANSIENT_JOB_RETRIES, len(self.topology.retry_tiers_ms))
            can_retry = (not fast_dlq) and (attempt < max_retries)

            try:
                await self.execute_session(
                    task,
                    defer_failure_finalization=can_retry,
                    raise_on_transient_error=True,
                )
                await message.ack()
                return
            except Exception as exc:
                error_reason = str(exc) or exc.__class__.__name__
                err_code = str(getattr(exc, "code", "") or "").strip()
                is_cancelled = await self.cache_quota.is_job_cancelled(task.session_id)
                will_retry = (
                    can_retry
                    and (not is_cancelled)
                    and _is_retryable_tryon_exception(exc)
                )
                if will_retry:
                    next_attempt = attempt + 1
                    retry_label = (
                        f"Phòng thử AI đang bận — Đang tự động thử lại lần "
                        f"{next_attempt}/{max_retries}..."
                        if err_code == "LOCAL_VTON_WORKER_BUSY"
                        else (
                            f"Tạm gián đoạn kết nối GPU — Đang tự động thử lại lần "
                            f"{next_attempt}/{max_retries}..."
                        )
                    )
                    step_total = max(1, len(task.garments)) if task.is_stage2 else (
                        2 if task.mode == "MIX_MATCH_OUTFIT" else 1
                    )
                    try:
                        quota_snap = await self.cache_quota.get_dual_quota(
                            user_id=task.user_id,
                            ip_address=task.ip_address,
                            loyalty_tier=task.loyalty_tier,
                        )
                        expires_at_iso = (
                            utcnow() + timedelta(minutes=self.purge_ttl_minutes)
                        ).isoformat()
                        await self._sync_stage2_progress(
                            task=task,
                            status_val="QUEUED",
                            db_status="QUEUED",
                            progress_pct=10,
                            stage_label=retry_label,
                            step_current=1,
                            step_total=step_total,
                            quota_remaining=quota_snap.remaining_quota,
                            expires_at_iso=expires_at_iso,
                            expires_in_seconds=self.presign_get_ttl_seconds,
                            job_status="QUEUED",
                        )
                    except Exception:
                        pass
                try:
                    destination = await self._publish_retry_or_dlq_task(
                        original_body=message.body,
                        task=task,
                        headers=raw_headers,
                        attempt=attempt,
                        fast_dlq=(fast_dlq or not will_retry),
                        error_reason=error_reason,
                        error_code=err_code,
                        max_retries_override=max_retries,
                    )
                    logger.warning(
                        "Try-on session %s attempt=%d failed (%s, code=%s); routed -> %s",
                        task.session_id,
                        attempt,
                        error_reason[:180],
                        err_code or "UNKNOWN",
                        destination,
                    )
                    await message.ack()
                except Exception as route_exc:
                    logger.exception(
                        "Failed to route try-on session %s to retry/DLQ (%s); nack(requeue=False)",
                        task.session_id,
                        route_exc,
                    )
                    await message.nack(requeue=False)
                return

        # 2. Legacy Phase 0 VTONRequest payload compatibility
        if "garment_sku_id" in payload and "person_image_fingerprint" in payload:
            await self.handle_message(self._channel, message)
            return

        logger.warning(
            "Unrecognized message payload on tryon.jobs (keys=%s); nack(requeue=False) -> %s",
            list(payload.keys())[:8],
            self.topology.dlq,
        )
        await message.nack(requeue=False)

    async def process_payload(self, payload: dict[str, Any]) -> dict[str, Any]:
        request = VTONRequest(
            user_id=str(payload["user_id"]),
            garment_sku_id=str(payload["garment_sku_id"]),
            garment_image_url=str(payload.get("garment_image_url", "")),
            person_image_fingerprint=str(payload["person_image_fingerprint"]),
            garment_category=payload.get("garment_category", "TOP"),
            aspect_ratio=payload.get("aspect_ratio", "2:3"),
            correlation_id=str(payload.get("correlation_id", "")),
        )
        cache_key = self.cache_quota.compute_cache_key(
            person_fingerprint=request.person_image_fingerprint,
            garment_sku_id=request.garment_sku_id,
            garment_category=request.garment_category,
            provider=self.provider.name,
            aspect_ratio=request.aspect_ratio,
        )
        cached = await self.cache_quota.get_cached(cache_key)
        if cached is not None:
            return {"cacheHit": True, "cacheKey": cache_key, "result": cached}

        result = await self.provider.generate(request)
        serialized = {
            "jobId": result.job_id,
            "provider": result.provider,
            "status": result.status,
            "resultBucket": result.result_bucket,
            "resultObjectKey": result.result_object_key,
            "previewUrl": result.preview_url,
            "expiresAt": result.expires_at.isoformat(),
        }
        await self.cache_quota.set_cached(cache_key, serialized)
        return {"cacheHit": False, "cacheKey": cache_key, "result": serialized}

    async def route_failure(
        self,
        channel: Any,
        body: bytes,
        headers: dict[str, Any],
        error_reason: str,
    ) -> str:
        retry_count = int(headers.get("x-retry-attempt", headers.get("x-retry-count", 0)) or 0)
        next_headers = {**headers, "x-last-error": error_reason}

        if retry_count < len(self.topology.retry_tiers_ms):
            tier = retry_count + 1
            next_headers["x-retry-attempt"] = tier
            next_headers["x-retry-count"] = tier
            retry_routing_key = f"atelier.tryon.retry.{tier}"
            exchange = await channel.get_exchange(self.topology.exchange)
            await exchange.publish(
                self._persistent_json_message(body, headers=next_headers),
                routing_key=retry_routing_key,
            )
            return retry_routing_key

        dlx = await channel.get_exchange(self.topology.dlx)
        next_headers["x-retry-attempt"] = retry_count
        next_headers["x-retry-count"] = retry_count
        next_headers["x-dead-lettered"] = True
        await dlx.publish(
            self._persistent_json_message(body, headers=next_headers),
            routing_key=self.topology.dlq,
        )
        return self.topology.dlq

    async def handle_message(self, channel: Any, message: Any) -> None:
        try:
            payload = json.loads(message.body.decode("utf-8"))
            if isinstance(payload, dict) and (
                isinstance(payload.get("task"), dict)
                or ("session_id" in payload and "object_key" in payload)
            ):
                self._channel = channel
                await self._on_rabbitmq_message(message)
                return
            await self.process_payload(payload)
            await message.ack()
        except Exception as exc:
            headers = dict(message.headers or {})
            destination = await self.route_failure(
                channel=channel,
                body=message.body,
                headers=headers,
                error_reason=str(exc),
            )
            logger.warning("Try-on message failed (%s); routed to %s", exc, destination)
            await message.ack()
