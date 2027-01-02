from __future__ import annotations

import time
from typing import Any, Literal
from urllib.parse import urlparse

import httpx

from app.config import Settings
from app.providers.remote_video_worker_client import (
    RemoteVideoWorkerClient,
    validate_remote_video_worker_url,
)
from app.security.vton_security_shield import ACTIVE_SECURITY_SHIELDS

_LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS = 6.0
_LOCAL_WORKER_HEALTH_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_REMOTE_VIDEO_HEALTH_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}



def clear_local_worker_health_cache() -> None:
    """Clear in-memory `:4019/health` & `:4029/health` probe caches (used in tests and manual resets)."""
    _LOCAL_WORKER_HEALTH_CACHE.clear()
    _REMOTE_VIDEO_HEALTH_CACHE.clear()


def clear_remote_video_worker_health_cache() -> None:
    """Clear in-memory `:4029/health` remote video worker probe cache."""
    _REMOTE_VIDEO_HEALTH_CACHE.clear()


def _empty_remote_video_health(*, configured: bool, endpoint: str = "") -> dict[str, Any]:
    return {
        "configured": configured,
        "online": False,
        "cloudI2vReady": False,
        "tryvibeLoraLoaded": False,
        "endpoint": endpoint,
    }


async def probe_remote_video_worker_health(
    settings: Settings,
    *,
    remote_client: RemoteVideoWorkerClient | None = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """
    Probe `GET {REMOTE_STREAM_VTON_URL}/health` (SSRF-hardened, 1.5s timeout, 6s cache)
    to report truthful `cloudI2vReady` & `tryvibeLoraLoaded` capabilities.
    Returns immediately with ZERO network calls when `REMOTE_STREAM_VTON_URL` is unset or disabled.
    """
    raw_url = (getattr(settings, "remote_stream_vton_url", "") or "").strip()
    raw_pref = (
        getattr(settings, "tryon_live_video_provider", "auto") or "auto"
    ).strip().lower().replace("-", "_")
    if remote_client is None and (
        not raw_url or raw_pref in ("disabled", "none", "off", "false")
    ):
        return _empty_remote_video_health(configured=False, endpoint="")

    if remote_client is not None:
        health_url = f"{remote_client.base_url}/health"
        if not force_refresh:
            cached = _REMOTE_VIDEO_HEALTH_CACHE.get(health_url)
            if cached is not None and (time.monotonic() - cached[0]) < _LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS:
                return dict(cached[1])
        snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)
        try:
            res = await remote_client.probe_health()
            raw_dict = res.raw if isinstance(res.raw, dict) else {}
            snapshot = {
                "configured": True,
                "online": bool(res.ok),
                "cloudI2vReady": bool(raw_dict.get("cloudI2vReady", False)) if res.ok else False,
                "tryvibeLoraLoaded": bool(raw_dict.get("tryvibeLoraLoaded", False)) if res.ok else False,
                "endpoint": health_url,
            }
        except Exception:
            snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)
        _REMOTE_VIDEO_HEALTH_CACHE[health_url] = (time.monotonic(), dict(snapshot))
        return snapshot

    try:
        origin = validate_remote_video_worker_url(
            raw_url,
            configured_remote_url=raw_url,
        )
    except Exception:
        return _empty_remote_video_health(configured=True, endpoint="")

    health_url = f"{origin}/health"
    now_mono = time.monotonic()
    if not force_refresh:
        cached = _REMOTE_VIDEO_HEALTH_CACHE.get(health_url)
        if cached is not None and (now_mono - cached[0]) < _LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS:
            return dict(cached[1])

    snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)
    headers: dict[str, str] = {"Accept": "application/json"}
    secret = (getattr(settings, "remote_stream_vton_secret", "") or "").strip()
    if secret:
        headers["X-TryOn-Worker-Secret"] = secret

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(1.5, connect=1.0)) as client:
            resp = await client.get(health_url, headers=headers, follow_redirects=False)
        if resp.status_code == 200:
            data = resp.json() if resp.content else {}
            if not isinstance(data, dict):
                data = {}
            is_ok = bool(data.get("ok", True))
            snapshot = {
                "configured": True,
                "online": is_ok,
                "cloudI2vReady": bool(data.get("cloudI2vReady", False)) if is_ok else False,
                "tryvibeLoraLoaded": bool(data.get("tryvibeLoraLoaded", False)) if is_ok else False,
                "endpoint": health_url,
            }
    except Exception:
        snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)

    _REMOTE_VIDEO_HEALTH_CACHE[health_url] = (time.monotonic(), dict(snapshot))
    return snapshot


def _resolve_local_worker_health_url(endpoint: str) -> str:
    cleaned = (endpoint or "").strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlparse(cleaned)
    if parsed.scheme and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}/health"
    return f"{cleaned}/health"


def _infer_worker_device_backend(data: dict[str, Any]) -> Literal["cuda", "mps", "cpu"]:
    raw_backend = str(
        data.get("deviceBackend") or data.get("device_backend") or ""
    ).strip().lower()
    if raw_backend in ("cuda", "mps", "cpu"):
        return raw_backend  # type: ignore[return-value]
    if data.get("mpsAvailable") is True or data.get("mps_available") is True:
        return "mps"
    if data.get("cudaAvailable") is True or data.get("cuda_available") is True:
        return "cuda"
    gpu_name_low = str(data.get("gpuName") or data.get("gpu_name") or "").strip().lower()
    if "mps" in gpu_name_low or "apple silicon" in gpu_name_low or "apple m" in gpu_name_low:
        return "mps"
    if any(tok in gpu_name_low for tok in ("nvidia", "rtx", "gtx", "cuda", "tesla", "quadro", "a100", "l4", "t4")):
        return "cuda"
    return "cpu"


def _empty_local_worker_health(*, configured: bool, endpoint: str = "") -> dict[str, Any]:
    return {
        "configured": configured,
        "online": False,
        "weightsReady": False,
        "motionReelReady": False,
        "loraLoaded": False,
        "vramFreeMb": 0,
        "gpuName": "",
        "deviceBackend": "cpu",
        "mpsAvailable": False,
        "cudaAvailable": False,
        "endpoint": endpoint,
    }


async def probe_local_vton_worker_health(
    settings: Settings,
    *,
    provider: Any = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """
    Actively probe `GET {LOCAL_VTON_ENDPOINT}/health` with 1.5s timeout and 6s in-memory cache.
    Automatically triggers `circuit_breaker.reset_if_healthy("local_gpu")` when `:4019/health`
    returns `200 OK` so the self-hosted GPU worker self-heals immediately on restart.
    """
    raw_endpoint = (settings.local_vton_endpoint or "").strip()
    if not raw_endpoint:
        return _empty_local_worker_health(configured=False, endpoint="")

    health_url = _resolve_local_worker_health_url(raw_endpoint)
    cb = getattr(provider, "circuit_breaker", None)
    cb_open = bool(cb is not None and hasattr(cb, "is_open") and cb.is_open("local_gpu"))

    now_mono = time.monotonic()
    if not force_refresh and not cb_open:
        cached = _LOCAL_WORKER_HEALTH_CACHE.get(health_url)
        if cached is not None and (now_mono - cached[0]) < _LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS:
            return dict(cached[1])

    snapshot = _empty_local_worker_health(configured=True, endpoint=health_url)
    probe_timeout = (
        httpx.Timeout(1.5, connect=0.8)
        if getattr(settings, "in_process_cpu_engine_active", False)
        else httpx.Timeout(1.5, connect=1.0)
    )
    try:
        async with httpx.AsyncClient(timeout=probe_timeout) as client:
            resp = await client.get(health_url)
        if resp.status_code == 200:
            data = resp.json() if resp.content else {}
            if not isinstance(data, dict):
                data = {}
            is_ok = bool(data.get("ok", True))
            raw_motion_ready = (
                data.get("motionReelReady")
                if "motionReelReady" in data
                else data.get("motion_reel_ready")
            )
            weights_ready_val = bool(data.get("weightsReady", False)) if is_ok else False
            motion_reel_ready_val = (
                bool(raw_motion_ready) if raw_motion_ready is not None else weights_ready_val
            ) if is_ok else False
            device_backend = _infer_worker_device_backend(data) if is_ok else "cpu"
            snapshot = {
                "configured": True,
                "online": is_ok,
                "weightsReady": weights_ready_val,
                "motionReelReady": motion_reel_ready_val,
                "loraLoaded": bool(data.get("loraLoaded", False)) if is_ok else False,
                "vramFreeMb": max(0, int(data.get("vramFreeMb", 0) or 0)) if is_ok else 0,
                "gpuName": str(data.get("gpuName", "") or "") if is_ok else "",
                "deviceBackend": device_backend,
                "mpsAvailable": bool(data.get("mpsAvailable", device_backend == "mps")) if is_ok else False,
                "cudaAvailable": bool(data.get("cudaAvailable", device_backend == "cuda")) if is_ok else False,
                "endpoint": health_url,
            }
            if is_ok and cb is not None and hasattr(cb, "reset_if_healthy"):
                cb.reset_if_healthy("local_gpu")
    except Exception:
        snapshot = _empty_local_worker_health(configured=True, endpoint=health_url)

    _LOCAL_WORKER_HEALTH_CACHE[health_url] = (time.monotonic(), dict(snapshot))
    return snapshot


DECART_CLIENT_TOKENS_URL = "https://api.decart.ai/v1/client/tokens"
DECART_FREE_SETUP_URL = "https://platform.decart.ai"
DECART_DEFAULT_VTON_MODEL = "lucy-vton-latest"
FAL_REALTIME_TOKENS_URL = "https://rest.alpha.fal.ai/tokens/"
FAL_BILLING_SETUP_URL = "https://fal.ai/dashboard/billing"
FAL_DEFAULT_REALTIME_VTON_MODEL = "decart/lucy2-vton/realtime"


def _resolve_live_video_provider(
    settings: Settings,
) -> Literal["decart_lucy", "fal_lucy", "remote_gpu", "none"]:
    """
    Resolve active Live Video Mirror provider honoring `TRYON_LIVE_VIDEO_PROVIDER` and `TRYON_ENGINE_STRATEGY`:
      - `disabled`: always `"none"`
      - `decart_lucy`: `"decart_lucy"` when explicitly opted-in AND `DECART_API_KEY` non-empty, else `"none"`
      - `fal_lucy`: `"fal_lucy"` ONLY when explicitly opted-in (`TRYON_LIVE_VIDEO_PROVIDER=fal_lucy`)
        AND `FAL_KEY` is non-empty (preserves strict `self_hosted` isolation under `auto`!)
      - `remote_gpu`: `"remote_gpu"` when `REMOTE_STREAM_VTON_URL` non-empty, else `"none"`
      - `auto`: in `self_hosted` mode, never silently enables cloud `decart_lucy` (uses `"remote_gpu"`
        when `REMOTE_STREAM_VTON_URL` is configured, else `"none"`); in `auto`/`cloud_only` mode, uses
        `"decart_lucy"` when `DECART_API_KEY` non-empty, else `"remote_gpu"`, else `"none"`.
    """
    has_decart = bool((getattr(settings, "decart_api_key", "") or "").strip())
    has_fal = bool((getattr(settings, "fal_key", "") or "").strip())
    has_remote = bool((getattr(settings, "remote_stream_vton_url", "") or "").strip())
    strategy = (
        getattr(settings, "tryon_engine_strategy", "auto") or "auto"
    ).strip().lower().replace("-", "_")
    is_self_hosted = strategy in ("self_hosted", "selfhosted", "local", "local_only")
    raw_pref = (
        getattr(settings, "tryon_live_video_provider", "auto") or "auto"
    ).strip().lower().replace("-", "_")

    if raw_pref in ("disabled", "none", "off", "false"):
        return "none"
    if raw_pref == "decart_lucy":
        return "decart_lucy" if has_decart else "none"
    if raw_pref in ("fal_lucy", "fal_realtime", "fal"):
        return "fal_lucy" if has_fal else "none"
    if raw_pref == "remote_gpu":
        return "remote_gpu" if has_remote else "none"
    if has_decart and not is_self_hosted:
        return "decart_lucy"
    if has_remote:
        return "remote_gpu"
    return "none"


def build_tryon_capabilities(
    settings: Settings,
    *,
    worker_health: dict[str, Any] | None = None,
    remote_video_health: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Compute canonical `TryOnCapabilitiesDTO` matching `@atelier/contracts` (ZERO `OFFLINE_LOCAL_3D`).
    Strictly honors `TRYON_ENGINE_STRATEGY` (`self_hosted | auto | cloud_only`),
    `TRYON_ALLOW_ZEROGPU_FALLBACK`, `TRYON_LIVE_VIDEO_PROVIDER`, and REAL `:4019/health` readiness.
    """
    has_local_vton = bool((settings.local_vton_endpoint or "").strip())
    has_fashn = bool((settings.fashn_api_key or "").strip())
    has_fal = bool((settings.fal_key or "").strip())
    has_zerogpu = bool(settings.tryon_allow_zerogpu_fallback and settings.hf_vton_enabled)

    live_video_provider = _resolve_live_video_provider(settings)
    stream_vton_available = live_video_provider != "none"
    if live_video_provider == "fal_lucy":
        live_video_model = (
            (getattr(settings, "fal_realtime_vton_model", "") or FAL_DEFAULT_REALTIME_VTON_MODEL).strip()
            or FAL_DEFAULT_REALTIME_VTON_MODEL
        )
        live_video_setup_url = FAL_BILLING_SETUP_URL
    else:
        live_video_model = (
            (getattr(settings, "decart_vton_model", "") or DECART_DEFAULT_VTON_MODEL).strip()
            or DECART_DEFAULT_VTON_MODEL
        )
        live_video_setup_url = DECART_FREE_SETUP_URL

    wh = worker_health if isinstance(worker_health, dict) else {}
    local_worker_online = bool(wh.get("online", False)) if has_local_vton else False
    weights_ready = bool(wh.get("weightsReady", False)) if local_worker_online else False
    lora_loaded = bool(wh.get("loraLoaded", False)) if local_worker_online else False
    vram_free_mb = max(0, int(wh.get("vramFreeMb", 0) or 0)) if local_worker_online else 0
    gpu_name = str(wh.get("gpuName", "") or "") if local_worker_online else ""
    device_backend: Literal["cuda", "mps", "cpu"] = (
        _infer_worker_device_backend(wh) if local_worker_online else "cpu"
    )
    local_vton_ready = has_local_vton and local_worker_online and weights_ready
    raw_motion_ready = wh.get("motionReelReady") if local_worker_online else None
    offline_motion_reel_ready = (
        (bool(raw_motion_ready) if raw_motion_ready is not None else weights_ready)
        if (has_local_vton and local_worker_online)
        else False
    )
    in_process_cpu_fallback = (
        bool(getattr(settings, "in_process_cpu_engine_active", False)) and not local_vton_ready
    )
    cloud_i2v_ready = (
        bool(remote_video_health.get("cloudI2vReady", False))
        if isinstance(remote_video_health, dict) and bool(remote_video_health.get("online", True))
        else False
    )

    stream_max_seconds = int(settings.tryon_stream_max_seconds)
    strategy = (settings.tryon_engine_strategy or "auto").strip().lower().replace("-", "_")
    is_self_hosted = strategy in ("self_hosted", "selfhosted", "local", "local_only")
    is_cloud_only = strategy in ("cloud_only", "cloud", "tier2", "tier2_cloud_hd_image")

    allow_local = not is_cloud_only
    allow_cloud = not is_self_hosted
    effective_local_ready = allow_local and (local_vton_ready or in_process_cpu_fallback)

    active_providers: list[str] = []
    if allow_local:
        if local_vton_ready:
            active_providers.append("SELF_HOSTED_CATVTON_LOCAL")
        elif in_process_cpu_fallback:
            active_providers.append("SELF_HOSTED_ONNX_CPU")
    if live_video_provider == "decart_lucy":
        active_providers.append("decart_lucy")
    elif live_video_provider == "fal_lucy" and is_self_hosted:
        active_providers.append("fal_lucy")
    elif live_video_provider == "remote_gpu":
        active_providers.append("remote_stream_vton")
    if allow_cloud:
        if has_fashn:
            active_providers.append("fashn_vton")
        if has_fal:
            active_providers.append("fal_catvton")
        if has_zerogpu:
            active_providers.append("hf_zerogpu")

    hd_image_vton_available = effective_local_ready or (
        allow_cloud and (has_fashn or has_fal or has_zerogpu)
    )
    active_tier: Literal[
        "TIER3_REALTIME_VIDEO_WEBRTC",
        "TIER2_CLOUD_HD_IMAGE",
        "TIER1_ZEROGPU_FREE",
        "UNCONFIGURED",
    ]
    if not is_self_hosted and not is_cloud_only and strategy in ("zerogpu", "tier1", "tier1_zerogpu_free"):
        active_tier = "TIER1_ZEROGPU_FREE" if has_zerogpu else "UNCONFIGURED"
    elif stream_vton_available:
        active_tier = "TIER3_REALTIME_VIDEO_WEBRTC"
    elif effective_local_ready or (allow_cloud and (has_fashn or has_fal)):
        active_tier = "TIER2_CLOUD_HD_IMAGE"
    elif allow_cloud and has_zerogpu:
        active_tier = "TIER1_ZEROGPU_FREE"
    else:
        active_tier = "UNCONFIGURED"

    effective_gpu_name = (
        ""
        if not allow_local
        else (
            gpu_name
            if local_worker_online and gpu_name
            else (
                getattr(settings, "in_process_cpu_device_label", "Apple Silicon (ONNX CPU)")
                if in_process_cpu_fallback
                else ""
            )
        )
    )

    payload: dict[str, Any] = {
        "activeTier": active_tier,
        "engineStrategy": "self_hosted" if is_self_hosted else ("cloud_only" if is_cloud_only else (strategy or "auto")),
        "selfHostedOnly": is_self_hosted,
        "realtimeVideoAvailable": stream_vton_available,
        "hdImageVtonAvailable": hd_image_vton_available,
        "activeProviders": active_providers,
        "maxStreamSeconds": stream_max_seconds,
        "streamMaxSeconds": stream_max_seconds,
        "streamVtonAvailable": stream_vton_available,
        "liveVideoProvider": live_video_provider,
        "liveVideoModel": live_video_model,
        "liveVideoFreeSetupUrl": live_video_setup_url if is_self_hosted else DECART_FREE_SETUP_URL,
        "localWorkerOnline": allow_local and (local_worker_online or in_process_cpu_fallback),
        "weightsReady": allow_local and (weights_ready or in_process_cpu_fallback),
        "offlineMotionReelReady": allow_local and (offline_motion_reel_ready or in_process_cpu_fallback),
        "cloudI2vReady": cloud_i2v_ready,
        "loraLoaded": lora_loaded if allow_local else False,
        "vramFreeMb": vram_free_mb if allow_local else 0,
        "gpuName": effective_gpu_name,
        "smoothLiveMirror60Fps": True,
        "depth3dVideoReady": True,
        "deviceBackend": device_backend if allow_local else "cpu",
        "retentionSeconds": int(settings.tryon_retention_seconds),
        "requiresPrivacyConsent": True,
        "securityShieldsActive": list(ACTIVE_SECURITY_SHIELDS),
    }
    if allow_local:
        payload["inProcessCpuEngine"] = in_process_cpu_fallback
    return payload


