from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

CircuitState = Literal["CLOSED", "OPEN", "HALF_OPEN"]

_QUOTA_OR_AUTH_PATTERNS: tuple[str, ...] = (
    "zerogpu",
    "gpu quota",
    "quota exceeded",
    "exceeded your gpu",
    "out of credits",
    "insufficient credits",
    "payment required",
    "too many requests",
    "unauthorized",
    "forbidden",
)

_REMOTE_SPACE_FATAL_PATTERNS: tuple[str, ...] = (
    "space is sleeping",
    "space is paused",
    "runtime error",
    "build error",
)

# Match HTTP status codes with strict word boundaries so port `4019` NEVER matches `401`!
_FATAL_HTTP_STATUS_RE = re.compile(r"(?<!\d)(?:401|402|403|429)(?!\d)")

_TRANSIENT_NETWORK_PATTERNS: tuple[str, ...] = (
    "connection refused",
    "connecterror",
    "timed out",
    "timeout",
)

_IMMEDIATE_TRIP_PATTERNS: tuple[str, ...] = (
    *_QUOTA_OR_AUTH_PATTERNS,
    *_REMOTE_SPACE_FATAL_PATTERNS,
    *_TRANSIENT_NETWORK_PATTERNS,
)


def _is_local_gpu_key(key: str | None) -> bool:
    return (key or "").strip().lower() == "local_gpu"


def is_quota_or_fatal_error(exc_or_msg: Exception | str, *, key: str | None = None) -> bool:
    """
    Detect quota exhaustion, auth/billing failure, dead Spaces, or remote timeouts that
    warrant immediate circuit trip.
    For `local_gpu`, transient network/connect/timeout errors NEVER immediately trip the
    circuit — they respect `failure_threshold=2` and use a short local cooldown (20s).
    HTTP status codes (401/402/403/429) are matched with strict digit boundaries so
    port numbers like `127.0.0.1:4019` NEVER trigger a false-positive `401` trip!
    """
    text = (
        f"{exc_or_msg.__class__.__name__}: {exc_or_msg}"
        if isinstance(exc_or_msg, Exception)
        else str(exc_or_msg)
    )
    lowered = text.lower()
    if _FATAL_HTTP_STATUS_RE.search(lowered):
        return True
    if _is_local_gpu_key(key):
        return any(tok in lowered for tok in _QUOTA_OR_AUTH_PATTERNS)
    return any(tok in lowered for tok in _IMMEDIATE_TRIP_PATTERNS)


@dataclass
class _CircuitEntry:
    consecutive_failures: int = 0
    total_failures: int = 0
    total_successes: int = 0
    opened_at_mono: float | None = None
    tripped_until_mono: float | None = None
    tripped_until_iso: str | None = None
    last_error: str | None = None
    last_failure_iso: str | None = None
    last_success_iso: str | None = None


class ProviderCircuitBreaker:
    """
    Thread-safe per-provider / per-space circuit breaker.
    Trips OPEN for `cooldown_seconds` (default 180s = 3 minutes) after consecutive failures
    or immediately upon quota exhaustion / timeout / unreachable upstream so users never stall.
    """

    def __init__(
        self,
        *,
        cooldown_seconds: float = 180.0,
        local_gpu_cooldown_seconds: float = 20.0,
        failure_threshold: int = 2,
    ) -> None:
        self.cooldown_seconds = max(15.0, float(cooldown_seconds))
        self.local_gpu_cooldown_seconds = max(5.0, float(local_gpu_cooldown_seconds))
        self.failure_threshold = max(1, int(failure_threshold))
        self._lock = threading.Lock()
        self._entries: dict[str, _CircuitEntry] = {}

    def _entry(self, key: str) -> _CircuitEntry:
        norm = key.strip().lower()
        entry = self._entries.get(norm)
        if entry is None:
            entry = _CircuitEntry()
            self._entries[norm] = entry
        return entry

    def state(self, key: str) -> CircuitState:
        with self._lock:
            entry = self._entries.get(key.strip().lower())
            if entry is None or entry.tripped_until_mono is None:
                return "CLOSED"
            if time.monotonic() < entry.tripped_until_mono:
                return "OPEN"
            return "HALF_OPEN"

    def is_open(self, key: str) -> bool:
        return self.state(key) == "OPEN"

    def allow_request(self, key: str) -> bool:
        return not self.is_open(key)

    def remaining_cooldown_seconds(self, key: str) -> float:
        with self._lock:
            entry = self._entries.get(key.strip().lower())
            if entry is None or entry.tripped_until_mono is None:
                return 0.0
            rem = entry.tripped_until_mono - time.monotonic()
            return max(0.0, round(rem, 1))

    def record_success(self, key: str) -> None:
        now_iso = datetime.now(timezone.utc).isoformat()
        with self._lock:
            entry = self._entry(key)
            entry.consecutive_failures = 0
            entry.total_successes += 1
            entry.opened_at_mono = None
            entry.tripped_until_mono = None
            entry.tripped_until_iso = None
            entry.last_error = None
            entry.last_success_iso = now_iso

    def record_failure(
        self,
        key: str,
        reason: str = "",
        *,
        trip_immediately: bool = False,
        cooldown_override: float | None = None,
    ) -> bool:
        """
        Record a failure for `key`. Returns True if the circuit is now OPEN.
        For `local_gpu`, transient connect/timeout errors respect `failure_threshold=2`
        and open with dedicated short cooldown (`local_gpu_cooldown_seconds`, default 20s).
        """
        now_mono = time.monotonic()
        now_utc = datetime.now(timezone.utc)
        norm_key = key.strip().lower()
        short_reason = (reason or "unknown_error").strip()[:280]
        is_local = _is_local_gpu_key(norm_key)
        should_trip_now = bool(trip_immediately) or is_quota_or_fatal_error(
            short_reason,
            key=norm_key,
        )

        with self._lock:
            entry = self._entry(norm_key)
            entry.consecutive_failures += 1
            entry.total_failures += 1
            entry.last_error = short_reason
            entry.last_failure_iso = now_utc.isoformat()

            if should_trip_now or entry.consecutive_failures >= self.failure_threshold:
                if cooldown_override is not None:
                    cd = max(5.0 if is_local else 15.0, float(cooldown_override))
                elif is_local:
                    cd = self.local_gpu_cooldown_seconds
                else:
                    cd = self.cooldown_seconds
                entry.opened_at_mono = now_mono
                entry.tripped_until_mono = now_mono + cd
                entry.tripped_until_iso = (now_utc + timedelta(seconds=cd)).isoformat()
                return True
            return False

    def reset_if_healthy(self, key: str = "local_gpu") -> bool:
        """
        Immediately close an OPEN/HALF_OPEN or degraded circuit when an active health probe
        confirms the worker (e.g. `:4019/health`) returned `200 OK`.
        Returns True if state was cleared/reset, False if already clean.
        """
        norm_key = key.strip().lower()
        now_iso = datetime.now(timezone.utc).isoformat()
        with self._lock:
            entry = self._entries.get(norm_key)
            if entry is None:
                return False
            was_degraded = (
                entry.tripped_until_mono is not None or entry.consecutive_failures > 0
            )
            if not was_degraded:
                return False
            entry.consecutive_failures = 0
            entry.opened_at_mono = None
            entry.tripped_until_mono = None
            entry.tripped_until_iso = None
            entry.last_error = None
            entry.last_success_iso = now_iso
            return True

    def reset(self, key: str | None = None) -> None:
        with self._lock:
            if key is None:
                self._entries.clear()
            else:
                self._entries.pop(key.strip().lower(), None)

    def status_snapshot(self) -> dict[str, Any]:
        """Return JSON-serializable circuit breaker telemetry for `/ready`."""
        now_mono = time.monotonic()
        providers_snap: dict[str, Any] = {}
        with self._lock:
            for key, entry in sorted(self._entries.items()):
                if entry.tripped_until_mono is None:
                    cur_state: CircuitState = "CLOSED"
                    remaining = 0.0
                elif now_mono < entry.tripped_until_mono:
                    cur_state = "OPEN"
                    remaining = round(entry.tripped_until_mono - now_mono, 1)
                else:
                    cur_state = "HALF_OPEN"
                    remaining = 0.0

                providers_snap[key] = {
                    "state": cur_state,
                    "consecutiveFailures": entry.consecutive_failures,
                    "totalFailures": entry.total_failures,
                    "totalSuccesses": entry.total_successes,
                    "remainingCooldownSeconds": remaining,
                    "trippedUntil": entry.tripped_until_iso if cur_state == "OPEN" else None,
                    "lastError": entry.last_error,
                    "lastFailureAt": entry.last_failure_iso,
                    "lastSuccessAt": entry.last_success_iso,
                }

        return {
            "cooldownSeconds": int(self.cooldown_seconds),
            "localGpuCooldownSeconds": round(self.local_gpu_cooldown_seconds, 1),
            "failureThreshold": self.failure_threshold,
            "providers": providers_snap,
        }
