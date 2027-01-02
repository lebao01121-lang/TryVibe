from __future__ import annotations

import ast
import base64
import hashlib
import importlib.util
import io
import warnings
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from PIL import Image

from app.api.tryon_v1 import _validate_runtime_tunnel_url, build_tryon_capabilities
from app.config import Settings
from app.db.database import _ThreadedAsyncSession
from app.db.models import TempUserImage, TryOnJob, TryOnResult, TryOnSession, utcnow
from app.main import create_app
from app.providers.auto_provider import CompositeVtonRouter
from app.providers.base import (
    LocalVtonWorkerOfflineError,
    TryOnGenerationRequest,
    VtonUpstreamBusyError,
)
from app.providers.fal_provider import FalCatVtonProvider
from app.providers.fashn_provider import FashnVtonProvider
from app.providers.hf_gradio_provider import (
    HuggingFaceZeroGpuVtonProvider,
    _call_single_space_sync,
)
from app.providers.local_gpu_provider import (
    WORKER_SECRET_HEADER,
    LocalGpuVtonProvider,
    LocalOrRemoteGpuProvider,
)
from app.providers.mock_provider import get_vton_provider
from app.security.vton_security_shield import (
    ACTIVE_SECURITY_SHIELDS,
    ALLOWED_API_ORIGINS,
    ALLOWED_HF_SPACES,
    ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS,
    PROTECTED_CSKH_EVIDENCE_PREFIXES,
    ForbiddenMinioBucketError,
    InvalidImageMagicBytesError,
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
    PrivacyConsentAndRoomAuthGuard,
    PrivacyConsentRequiredError,
    RoomAuthorizationError,
    SsrfUrlBlockedError,
    StrictAutoPurge15Min,
    UntrustedAiProviderError,
    VerifiedEndpointAllowlist,
    _is_protected_cskh_evidence_key,
    cleanup_gradio_temp_dir,
    purge_expired_private_tryon_objects,
    sanitize_and_reencode_image,
    validate_hf_space,
    validate_live_video_token_endpoint,
    validate_outbound_url,
    validate_provider_endpoint,
)
from app.providers.photometric_inpaint_provider import resolve_bytes_or_url
from app.services.lookbook_studio import LookbookStudioService
from app.tasks.auto_purge import TryOnAutoPurgeTask
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer

from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _make_jpeg_with_fake_exif(width: int = 1600, height: int = 2134) -> bytes:
    """Build a valid JPEG containing fake Camera Make/Model, Software & GPS EXIF tags."""
    img = Image.new("RGB", (width, height), (220, 200, 185))
    exif = Image.Exif()
    exif[271] = "TryVibe Secret Camera Make"   # Make
    exif[272] = "iPhone 16 Pro GPS Leak"      # Model
    exif[305] = "GPS-Tracker-Software-v9"     # Software
    exif[274] = 1                             # Orientation
    exif[34853] = {
        1: "N",
        2: (21.0, 1.0, 42.0),
        3: "E",
        4: (105.0, 51.0, 15.0),
    }  # GPSInfo IFD
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92, exif=exif.tobytes())
    return buf.getvalue()


# =============================================================================
# Shield 1 — VerifiedEndpointAllowlist
# =============================================================================


class TestShield1VerifiedEndpointAllowlist:
    @pytest.mark.parametrize(
        "space_id",
        [
            "yisol/IDM-VTON",
            "zhengchong/CatVTON",
            "fashn-ai/fashn-vton-1-5",
            "levihsu/OOTDiffusion",
        ],
    )
    def test_allows_official_hf_spaces(self, space_id: str) -> None:
        assert VerifiedEndpointAllowlist.validate_hf_space(space_id) == space_id
        assert validate_hf_space(space_id) == space_id
        assert space_id in ALLOWED_HF_SPACES

    @pytest.mark.parametrize(
        "rogue_space",
        [
            "hacker-clone/steal-photo-vton",
            "Kwai-Kolors/Kolors-Virtual-Try-On",
            "https://evil.com/yisol/IDM-VTON",
            "yisol/IDM-VTON?redirect=evil.com",
            "../yisol/IDM-VTON",
            "",
        ],
    )
    def test_blocks_untrusted_hf_spaces(self, rogue_space: str) -> None:
        with pytest.raises(UntrustedAiProviderError) as exc_info:
            VerifiedEndpointAllowlist.validate_hf_space(rogue_space)
        assert exc_info.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"
        assert exc_info.value.status_code == 403

    @pytest.mark.parametrize(
        "endpoint",
        [
            "https://fal.run/fal-ai/cat-vton",
            "https://queue.fal.run/fal-ai/cat-vton",
            "https://rest.alpha.fal.ai/tokens/",
            "https://api.fashn.ai/v1/run",
            "https://api.decart.ai/v1/stream",
        ],
    )
    def test_allows_official_api_origins(self, endpoint: str) -> None:
        assert validate_provider_endpoint(endpoint) == endpoint
        assert len(ALLOWED_API_ORIGINS) == 5

    def test_live_video_token_allowlist_allows_only_decart_https(self) -> None:
        assert ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS == frozenset(
            {"https://api.decart.ai", "https://rest.alpha.fal.ai"}
        )
        ok_decart = "https://api.decart.ai/v1/client/tokens"
        ok_fal = "https://rest.alpha.fal.ai/tokens/"
        assert validate_live_video_token_endpoint(ok_decart) == ok_decart
        assert validate_live_video_token_endpoint(ok_fal) == ok_fal
        for bad_url in (
            "http://api.decart.ai/v1/client/tokens",
            "http://rest.alpha.fal.ai/tokens/",
            "https://api.fashn.ai/v1/client/tokens",
            "https://evil-decart.attacker.com/v1/client/tokens",
            "https://user:pass@api.decart.ai/v1/client/tokens",
        ):
            with pytest.raises(UntrustedAiProviderError) as exc_info:
                validate_live_video_token_endpoint(bad_url)
            assert exc_info.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"
            assert exc_info.value.status_code == 403

    def test_allows_owner_configured_remote_stream_url_and_blocks_rogue_origins(self) -> None:
        configured = "https://gpu-stream.tryvibe.internal:8443"
        assert (
            validate_provider_endpoint(
                "https://gpu-stream.tryvibe.internal:8443/v1/offer",
                remote_stream_url=configured,
            )
            == "https://gpu-stream.tryvibe.internal:8443/v1/offer"
        )
        # Owner-configured LOCAL_VTON_ENDPOINT (port 4019) is permitted while other local ports stay blocked
        assert (
            validate_provider_endpoint(
                "http://127.0.0.1:4019/worker/synthesize-hd",
                local_vton_endpoint="http://127.0.0.1:4019",
                remote_stream_url="",
            )
            == "http://127.0.0.1:4019/worker/synthesize-hd"
        )

        for bad_url in (
            "https://evil-vton-proxy.attacker.com/v1/run",
            "http://queue.fal.run/fal-ai/cat-vton",
            "https://user:pass@api.fashn.ai/v1/run",
            "http://127.0.0.1:4000/health",
            "ftp://api.fashn.ai/v1/run",
        ):
            with pytest.raises(UntrustedAiProviderError) as exc_info:
                validate_provider_endpoint(
                    bad_url,
                    remote_stream_url="",
                    local_vton_endpoint="http://127.0.0.1:4019",
                )
            assert exc_info.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"

    async def test_providers_enforce_shield_1_allowlist(self, tmp_path: Path) -> None:
        with pytest.raises(UntrustedAiProviderError) as hf_init_err:
            HuggingFaceZeroGpuVtonProvider(
                spaces=("hacker-clone/steal-photo-vton",),
                tmp_dir=tmp_path,
            )
        assert hf_init_err.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"

        with pytest.raises(UntrustedAiProviderError) as hf_sync_err:
            _call_single_space_sync(
                space_id="hacker-clone/steal-photo-vton",
                human_path=str(tmp_path / "h.png"),
                garment_path=str(tmp_path / "g.png"),
                cloth_type="upper",
                english_prompt="silk shirt",
                hf_token="",
                download_dir=str(tmp_path),
            )
        assert hf_sync_err.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"

        req = TryOnGenerationRequest(
            person_bytes=make_image_bytes(width=768, height=1024, fmt="PNG"),
            garment_bytes=make_image_bytes(width=768, height=1024, fmt="PNG"),
        )
        rogue_fal = FalCatVtonProvider(
            fal_key="test-key",
            endpoint_url="https://evil-fal-clone.io/v1/steal",
        )
        with pytest.raises(UntrustedAiProviderError) as fal_err:
            await rogue_fal.synthesize(req)
        assert fal_err.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"

        rogue_fashn = FashnVtonProvider(
            api_key="test-key",
            api_url="https://evil-fashn-clone.io/v1/run",
        )
        with pytest.raises(UntrustedAiProviderError) as fashn_err:
            await rogue_fashn.synthesize(req)
        assert fashn_err.value.code == "UNTRUSTED_AI_PROVIDER_BLOCKED"


# =============================================================================
# Shield 2 — OutboundUrlAndSsrfGuard
# =============================================================================


class TestShield2OutboundUrlAndSsrfGuard:
    @pytest.mark.parametrize(
        "blocked_url",
        [
            "http://127.0.0.1:4000/health",
            "http://169.254.169.254/latest/meta-data",
            "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
            "https://127.0.0.1/internal",
            "https://10.0.0.5/secret.png",
            "https://172.16.0.10/secret.png",
            "https://192.168.1.1/admin",
            "https://0.0.0.0/root",
            "https://[::1]/secret",
            "https://[fc00::1]/private",
            "https://[fe80::1]/link-local",
            "https://localhost/admin",
            "file:///etc/passwd",
            "ftp://example.com/garment.jpg",
            "http://example.com/non-https.jpg",
            "https://user:pass@example.com/garment.jpg",
        ],
    )
    def test_blocks_ssrf_and_non_https_urls(self, blocked_url: str) -> None:
        with pytest.raises(SsrfUrlBlockedError) as exc_info:
            OutboundUrlAndSsrfGuard.validate_url(
                blocked_url,
                allow_configured_minio=True,
                minio_endpoint_url="http://127.0.0.1:9000",
            )
        assert exc_info.value.code == "SSRF_URL_BLOCKED"
        assert exc_info.value.status_code == 400

    def test_blocks_dns_rebinding_to_private_or_metadata_ips(self) -> None:
        for spoofed_ip in ("127.0.0.1", "169.254.169.254", "10.1.2.3", "::1", "::ffff:127.0.0.1"):
            fake_resolver = MagicMock(return_value=[(2, 1, 6, "", (spoofed_ip, 443))])
            with pytest.raises(SsrfUrlBlockedError) as exc_info:
                validate_outbound_url(
                    "https://evil-rebind.example.com/garment.jpg",
                    resolver=fake_resolver,
                )
            assert exc_info.value.code == "SSRF_URL_BLOCKED"

    def test_allows_configured_minio_and_public_https_only(self) -> None:
        minio_url = "http://127.0.0.1:9000/atelier-garments/blazer.webp"
        assert (
            OutboundUrlAndSsrfGuard.validate_url(
                minio_url,
                allow_configured_minio=True,
                minio_endpoint_url="http://127.0.0.1:9000",
            )
            == minio_url
        )
        # External AI download context disables local MinIO allowance
        with pytest.raises(SsrfUrlBlockedError):
            OutboundUrlAndSsrfGuard.validate_url(
                minio_url,
                allow_configured_minio=False,
                minio_endpoint_url="http://127.0.0.1:9000",
            )

        # Public HTTPS URL resolving to a global IP passes cleanly
        public_resolver = MagicMock(return_value=[(2, 1, 6, "", ("93.184.216.34", 443))])
        pub_url = "https://cdn.atelier.example.com/garments/silk-dress.webp"
        assert validate_outbound_url(pub_url, resolver=public_resolver) == pub_url


# =============================================================================
# Shield 3 — MagicBytesAndPillowSanitizer
# =============================================================================


class TestShield3MagicBytesAndPillowSanitizer:
    @pytest.mark.parametrize(
        "spoofed_bytes",
        [
            b"This is a plain .txt file renamed to fake_portrait.jpg!",
            b"<html><script>alert('xss')</script></html>",
            b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 64,
            b"\xff\xd8\xff\xe0\x00\x10JFIF" + b"\x00" * 64,  # spoofed JPEG prefix, invalid structure
            b"",
            b"tiny",
        ],
    )
    def test_rejects_spoofed_magic_bytes_with_http_400(self, spoofed_bytes: bytes) -> None:
        with pytest.raises(InvalidImageMagicBytesError) as exc_info:
            sanitize_and_reencode_image(spoofed_bytes)
        assert exc_info.value.status_code == 400
        assert exc_info.value.code == "INVALID_IMAGE_MAGIC_BYTES"

    def test_rejects_oversized_payload_over_10mb(self) -> None:
        oversized = b"\xff\xd8\xff" + b"\x00" * (10 * 1024 * 1024 + 1)
        with pytest.raises(InvalidImageMagicBytesError) as exc_info:
            MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(oversized)
        assert exc_info.value.status_code == 400
        assert exc_info.value.code == "INVALID_IMAGE_MAGIC_BYTES"

    def test_strips_100_percent_exif_gps_and_reencodes_clean_webp(self) -> None:
        jpeg_with_exif = _make_jpeg_with_fake_exif(width=2048, height=2730)
        # Confirm input JPEG actually contains our fake EXIF & GPS payload
        with Image.open(io.BytesIO(jpeg_with_exif)) as before:
            assert len(before.getexif()) >= 3
        assert b"TryVibe Secret Camera Make" in jpeg_with_exif
        assert b"GPS-Tracker-Software-v9" in jpeg_with_exif

        clean_webp = sanitize_and_reencode_image(jpeg_with_exif, max_dim=(1024, 1365))

        # 1. Authentic WebP Magic Bytes
        assert clean_webp[:4] == b"RIFF"
        assert clean_webp[8:12] == b"WEBP"

        # 2. Clamped dimensions <= (1024, 1365) preserving aspect ratio
        with Image.open(io.BytesIO(clean_webp)) as after:
            assert after.format == "WEBP"
            assert after.width <= 1024 and after.height <= 1365
            assert after.size == (1024, 1365)
            assert len(after.getexif()) == 0
            assert "exif" not in after.info
            assert "icc_profile" not in after.info

        # 3. Zero residual EXIF/GPS strings in output binary
        assert b"TryVibe Secret Camera Make" not in clean_webp
        assert b"iPhone 16 Pro GPS Leak" not in clean_webp
        assert b"GPS-Tracker-Software-v9" not in clean_webp

# =============================================================================
# Shield 4 — PrivacyConsentAndRoomAuthGuard
# =============================================================================


class TestShield4PrivacyConsentAndRoomAuth:
    @pytest.mark.parametrize("bad_consent", [False, None, "true", 1, 0, ""])
    def test_rejects_missing_or_non_true_privacy_consent(self, bad_consent: Any) -> None:
        with pytest.raises(PrivacyConsentRequiredError) as exc_info:
            PrivacyConsentAndRoomAuthGuard.require_privacy_consent(bad_consent)
        assert exc_info.value.status_code == 400
        assert exc_info.value.code == "PRIVACY_CONSENT_REQUIRED"

    def test_accepts_explicit_true_privacy_consent(self) -> None:
        assert PrivacyConsentAndRoomAuthGuard.require_privacy_consent(True) is True
        assert PrivacyConsentAndRoomAuthGuard.parse_multipart_consent("true") is True
        assert PrivacyConsentAndRoomAuthGuard.parse_multipart_consent("false") is False

    def test_enforces_strict_owner_matching_for_jobs_and_rooms(self) -> None:
        # Matching authenticated owner passes
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id="user-a",
            job_guest_session_id=None,
            caller_user_id="user-a",
            caller_guest_session_id=None,
        )
        # Cross-user access blocked
        with pytest.raises(RoomAuthorizationError) as user_err:
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id="user-a",
                job_guest_session_id=None,
                caller_user_id="user-b",
                caller_guest_session_id=None,
            )
        assert user_err.value.status_code == 403

        # Matching guest owner passes
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=None,
            job_guest_session_id="guest-alpha",
            caller_user_id=None,
            caller_guest_session_id="guest-alpha",
        )
        # Cross-guest access blocked
        with pytest.raises(RoomAuthorizationError) as guest_err:
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=None,
                job_guest_session_id="guest-alpha",
                caller_user_id=None,
                caller_guest_session_id="guest-beta",
            )
        assert guest_err.value.status_code == 403

        # Privileged admin/internal bypass works
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id="user-a",
            job_guest_session_id=None,
            caller_user_id=None,
            caller_guest_session_id=None,
            is_privileged=True,
        )

        # R2-L06a (V-30a): Ownerless job/session (empty user_id AND empty guest_session_id) fails closed (403)
        with pytest.raises(RoomAuthorizationError) as ownerless_err:
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=None,
                job_guest_session_id=None,
                caller_user_id=None,
                caller_guest_session_id=None,
            )
        assert ownerless_err.value.status_code == 403
        with pytest.raises(RoomAuthorizationError) as ownerless_ws_err:
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id="   ",
                job_guest_session_id="",
                caller_user_id="",
                caller_guest_session_id="   ",
            )
        assert ownerless_ws_err.value.status_code == 403


# =============================================================================
# Shield 5 — StrictAutoPurge15Min
# =============================================================================


class TestShield5StrictAutoPurge15Min:
    def test_cleanup_gradio_temp_dir_immediately_deletes_files_on_disk(
        self,
        tmp_path: Path,
    ) -> None:
        gradio_dir = tmp_path / "gradio-tmp"
        nested = gradio_dir / "session_abc"
        nested.mkdir(parents=True, exist_ok=True)
        f1 = gradio_dir / "person_leak.png"
        f2 = nested / "output_raw.webp"
        f1.write_bytes(b"biometric-portrait-data")
        f2.write_bytes(b"vton-output-data")

        deleted = cleanup_gradio_temp_dir(gradio_dir)
        assert len(deleted) >= 2
        assert not f1.exists()
        assert not f2.exists()
        assert not nested.exists()
        assert gradio_dir.exists()  # Root dir preserved cleanly

    async def test_purge_expired_private_tryon_objects_across_all_client_types(
        self,
        fake_minio: FakeMinioStorageClient,
    ) -> None:
        now = datetime.now(timezone.utc)
        expired_ts = now - timedelta(seconds=960)  # 16 min old (> 900s)
        fresh_ts = now - timedelta(seconds=180)    # 3 min old (< 900s)

        # 1) TryVibe async MinioStorageClient
        fake_minio.seed_object("uploads/old-portrait.webp", b"old", last_modified=expired_ts)
        fake_minio.seed_object("uploads/fresh-portrait.webp", b"fresh", last_modified=fresh_ts)

        deleted = await purge_expired_private_tryon_objects(
            fake_minio,
            "atelier-private-tryon",
            retention_seconds=900,
            now=now,
        )
        assert deleted == ["uploads/old-portrait.webp"]
        assert await fake_minio.head_object(key="uploads/old-portrait.webp") is False
        assert await fake_minio.head_object(key="uploads/fresh-portrait.webp") is True

        # 2) Official sync `minio.Minio` SDK interface
        removed_sdk: list[tuple[str, str]] = []
        fake_sdk = MagicMock()
        fake_sdk.list_objects = MagicMock(
            return_value=[
                SimpleNamespace(object_name="results/exp-sdk.webp", last_modified=expired_ts),
                SimpleNamespace(object_name="results/new-sdk.webp", last_modified=fresh_ts),
            ]
        )
        fake_sdk.remove_object = MagicMock(
            side_effect=lambda b, k: removed_sdk.append((b, k))
        )
        deleted_sdk = await StrictAutoPurge15Min.purge_expired_private_tryon_objects(
            fake_sdk,
            "atelier-private-tryon",
            retention_seconds=900,
            now=now,
        )
        assert deleted_sdk == ["results/exp-sdk.webp"]
        assert removed_sdk == [("atelier-private-tryon", "results/exp-sdk.webp")]

        # 3) TryOnAutoPurgeTask integrates Shield 5 seamlessly
        purger = TryOnAutoPurgeTask(
            minio=fake_minio,  # type: ignore[arg-type]
            retention_seconds=900,
            interval_seconds=60,
        )
        assert purger.status_summary()["shield"] == "StrictAutoPurge15Min"
        assert purger.status_summary()["retentionSeconds"] == 900

    async def test_purge_expired_private_tryon_objects_preserves_protected_cskh_evidence(
        self,
        fake_minio: FakeMinioStorageClient,
    ) -> None:
        assert PROTECTED_CSKH_EVIDENCE_PREFIXES == ("chat-proofs/", "chat-receipts/")
        assert _is_protected_cskh_evidence_key("chat-proofs/redacted/p1.png") is True
        assert _is_protected_cskh_evidence_key("/chat-receipts/rec1.png") is True
        assert _is_protected_cskh_evidence_key("uploads/u1.png") is False
        assert _is_protected_cskh_evidence_key("results/r1.webp") is False

        now = datetime.now(timezone.utc)
        expired_ts = now - timedelta(seconds=1800)  # 30 min old (> 900s)

        # Path A: Async MinioStorageClient
        fake_minio.seed_object("uploads/u1.png", b"expired-upload", last_modified=expired_ts)
        fake_minio.seed_object("results/r1.webp", b"expired-result", last_modified=expired_ts)
        fake_minio.seed_object(
            "chat-proofs/redacted/p1.png",
            b"cskh-redacted-proof",
            last_modified=expired_ts,
        )
        fake_minio.seed_object(
            "chat-receipts/rec1.png",
            b"cskh-masked-receipt",
            last_modified=expired_ts,
        )

        deleted_async = await purge_expired_private_tryon_objects(
            fake_minio,
            "atelier-private-tryon",
            retention_seconds=900,
            now=now,
        )
        assert sorted(deleted_async) == ["results/r1.webp", "uploads/u1.png"]
        assert await fake_minio.head_object(key="uploads/u1.png") is False
        assert await fake_minio.head_object(key="results/r1.webp") is False
        assert await fake_minio.head_object(key="chat-proofs/redacted/p1.png") is True
        assert await fake_minio.head_object(key="chat-receipts/rec1.png") is True

        # Path B: Official sync `minio.Minio` SDK client
        removed_sdk: list[tuple[str, str]] = []
        fake_sdk = MagicMock()
        fake_sdk.list_objects = MagicMock(
            return_value=[
                SimpleNamespace(object_name="uploads/u1.png", last_modified=expired_ts),
                SimpleNamespace(object_name="results/r1.webp", last_modified=expired_ts),
                SimpleNamespace(object_name="chat-proofs/redacted/p1.png", last_modified=expired_ts),
                SimpleNamespace(object_name="chat-receipts/rec1.png", last_modified=expired_ts),
            ]
        )
        fake_sdk.remove_object = MagicMock(
            side_effect=lambda b, k: removed_sdk.append((b, k))
        )

        deleted_sdk = await StrictAutoPurge15Min.purge_expired_private_tryon_objects(
            fake_sdk,
            "atelier-private-tryon",
            retention_seconds=900,
            now=now,
        )
        assert deleted_sdk == ["uploads/u1.png", "results/r1.webp"]
        assert removed_sdk == [
            ("atelier-private-tryon", "uploads/u1.png"),
            ("atelier-private-tryon", "results/r1.webp"),
        ]

        # Path C: Raw `boto3` S3 client (`list_objects_v2` + `delete_object`)
        removed_boto: list[tuple[str, str]] = []
        fake_boto = MagicMock(spec=["list_objects_v2", "delete_object"])
        fake_boto.list_objects_v2 = MagicMock(
            return_value={
                "Contents": [
                    {"Key": "uploads/u1.png", "LastModified": expired_ts},
                    {"Key": "results/r1.webp", "LastModified": expired_ts},
                    {"Key": "chat-proofs/redacted/p1.png", "LastModified": expired_ts},
                    {"Key": "chat-receipts/rec1.png", "LastModified": expired_ts},
                ],
                "IsTruncated": False,
            }
        )
        fake_boto.delete_object = MagicMock(
            side_effect=lambda Bucket, Key: removed_boto.append((Bucket, Key))
        )

        deleted_boto = await StrictAutoPurge15Min.purge_expired_private_tryon_objects(
            fake_boto,
            "atelier-private-tryon",
            retention_seconds=900,
            now=now,
        )
        assert deleted_boto == ["uploads/u1.png", "results/r1.webp"]
        assert removed_boto == [
            ("atelier-private-tryon", "uploads/u1.png"),
            ("atelier-private-tryon", "results/r1.webp"),
        ]


# =============================================================================
# FastAPI Integration: Capabilities DTO + API Shields + Clean aio_pika Shutdown
# =============================================================================


class TestFastApiCapabilitiesAndShieldsIntegration:
    def test_capabilities_tiers_and_zero_offline_local_3d(self) -> None:
        # Default ZeroGPU Free
        cap_free = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="auto",
                tryon_allow_zerogpu_fallback=True,
                hf_vton_enabled=True,
                fal_key="",
                fashn_api_key="",
                decart_api_key="",
                remote_stream_vton_url="",
            )
        )
        assert cap_free["activeTier"] == "TIER1_ZEROGPU_FREE"
        assert cap_free["realtimeVideoAvailable"] is False
        assert cap_free["hdImageVtonAvailable"] is True
        assert cap_free["maxStreamSeconds"] == 40
        assert cap_free["retentionSeconds"] == 900
        assert cap_free["requiresPrivacyConsent"] is True
        assert cap_free["securityShieldsActive"] == list(ACTIVE_SECURITY_SHIELDS)
        assert "OFFLINE_LOCAL_3D" not in str(cap_free)

        # Default fail-closed Local AI 0đ (`self_hosted`, `allow_zerogpu_fallback=False`)
        default_settings = Settings(_env_file=None)
        assert default_settings.tryon_engine_strategy == "self_hosted"
        assert default_settings.tryon_allow_zerogpu_fallback is False
        assert default_settings.tryon_retention_seconds == 900
        assert default_settings.tryon_purge_ttl_minutes == 15

        cap_default_fail_closed = build_tryon_capabilities(
            Settings(
                _env_file=None,
                fashn_api_key="fashn-live-key",
                decart_api_key="",
                remote_stream_vton_url="",
            )
        )
        assert cap_default_fail_closed["activeTier"] == "UNCONFIGURED"
        assert cap_default_fail_closed["activeProviders"] == []

        # Tier 2 Cloud HD Image (FASHN / FAL) — ONLY when explicitly opting into `auto`/`cloud_only`
        cap_cloud = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="auto",
                fashn_api_key="fashn-live-key",
                decart_api_key="",
                remote_stream_vton_url="",
            )
        )
        assert cap_cloud["activeTier"] == "TIER2_CLOUD_HD_IMAGE"
        assert "fashn_vton" in cap_cloud["activeProviders"]

        # Tier 3 Realtime Video WebRTC (Decart / Remote Stream) — explicit `auto` opt-in
        cap_rt = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="auto",
                decart_api_key="decart-live-key",
            )
        )
        assert cap_rt["activeTier"] == "TIER3_REALTIME_VIDEO_WEBRTC"
        assert cap_rt["realtimeVideoAvailable"] is True

        # Unconfigured when all keys blank & ZeroGPU disabled
        cap_unconf = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_allow_zerogpu_fallback=False,
                fal_key="",
                fashn_api_key="",
                decart_api_key="",
                remote_stream_vton_url="",
            )
        )
        assert cap_unconf["activeTier"] == "UNCONFIGURED"
        assert cap_unconf["activeProviders"] == []

    async def test_fastapi_endpoints_enforce_all_shields_and_capabilities(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="auto",
            tryon_allow_zerogpu_fallback=True,
            hf_vton_enabled=True,
            fal_key="",
            fashn_api_key="",
            decart_api_key="",
            remote_stream_vton_url="",
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_tmp_dir=str(tmp_path / "tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota
        app.state.provider = StubSuccessVtonProvider()
        app.state.worker_consumer = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=app.state.provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers={"x-internal-secret": settings.internal_service_secret},
        ) as client:
            # 1) GET /v1/tryon/capabilities
            cap_resp = await client.get("/v1/tryon/capabilities")
            assert cap_resp.status_code == 200
            cap_body = cap_resp.json()
            assert cap_body["activeTier"] == "TIER1_ZEROGPU_FREE"
            assert cap_body["requiresPrivacyConsent"] is True
            assert cap_body["maxStreamSeconds"] == 40
            assert cap_body["retentionSeconds"] == 900
            assert len(cap_body["securityShieldsActive"]) == 5
            assert "OFFLINE_LOCAL_3D" not in cap_resp.text

            # 2) Shield 4: POST /v1/tryon/synthesize with privacyConsent=false -> 400 PRIVACY_CONSENT_REQUIRED
            valid_png_b64 = "data:image/png;base64," + base64.b64encode(
                make_image_bytes(width=768, height=1024, fmt="PNG")
            ).decode("ascii")
            no_consent = await client.post(
                "/v1/tryon/synthesize",
                json={
                    "personImageDataUrl": valid_png_b64,
                    "privacyConsent": False,
                    "garments": [{"productId": "p1", "slot": "upper"}],
                },
            )
            assert no_consent.status_code == 400
            assert no_consent.json()["error"]["code"] == "PRIVACY_CONSENT_REQUIRED"

            # 3) Shield 3: POST /v1/tryon/upload with spoofed .txt renamed to .jpg -> 400 INVALID_IMAGE_MAGIC_BYTES
            spoofed_resp = await client.post(
                "/v1/tryon/upload",
                files={"file": ("portrait.jpg", b"not-a-real-jpeg-plaintext", "image/jpeg")},
                data={"privacyConsent": "true"},
            )
            assert spoofed_resp.status_code == 400
            assert spoofed_resp.json()["error"]["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 4) Shield 2: POST /v1/tryon/synthesize with SSRF garmentImageUrl -> 400 SSRF_URL_BLOCKED
            ssrf_resp = await client.post(
                "/v1/tryon/synthesize",
                json={
                    "personImageDataUrl": valid_png_b64,
                    "privacyConsent": True,
                    "garments": [
                        {
                            "productId": "p1",
                            "slot": "upper",
                            "garmentImageUrl": "http://169.254.169.254/latest/meta-data",
                        }
                    ],
                },
            )
            assert ssrf_resp.status_code == 400
            assert ssrf_resp.json()["error"]["code"] == "SSRF_URL_BLOCKED"

            # 5) Shield 4: Owner check on GET /v1/tryon/jobs/{job_id}
            now = utcnow()
            async with isolated_db.session() as db_sess:
                db_sess.add(
                    TempUserImage(
                        id="img-owner-check",
                        user_id=None,
                        guest_session_id="guest-owner-a",
                        ip_address="127.0.0.1",
                        source="STATIC_UPLOAD",
                        minio_object_key="uploads/owner-a.webp",
                        sha256_hash="a" * 64,
                        pose_score=1.0,
                        privacy_consent=True,
                        expires_at=now + timedelta(minutes=15),
                    )
                )
                await db_sess.flush()
                db_sess.add(
                    TryOnSession(
                        id="job-owner-a",
                        user_id=None,
                        guest_session_id="guest-owner-a",
                        temp_image_id="img-owner-check",
                        mode="SINGLE",
                        status="QUEUED",
                        total_steps=1,
                        expires_at=now + timedelta(minutes=15),
                    )
                )
                await db_sess.commit()

            forbidden = await client.get(
                "/v1/tryon/jobs/job-owner-a",
                headers={"x-guest-session-id": "guest-attacker-b"},
            )
            assert forbidden.status_code == 403
            assert forbidden.json()["error"]["code"] == "FORBIDDEN"

            allowed = await client.get(
                "/v1/tryon/jobs/job-owner-a",
                headers={"x-guest-session-id": "guest-owner-a"},
            )
            assert allowed.status_code == 200
            assert allowed.json()["jobId"] == "job-owner-a"

    async def test_aio_pika_worker_stop_awaits_channel_and_connection_cleanly(
        self,
        memory_cache_quota: Any,
    ) -> None:
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:5672",
            provider=StubSuccessVtonProvider(),
            cache_quota=memory_cache_quota,
        )
        fake_queue = MagicMock()
        fake_queue.cancel = AsyncMock()
        fake_channel = MagicMock(is_closed=False)
        fake_channel.close = AsyncMock()
        fake_conn = MagicMock(is_closed=False)
        fake_conn.close = AsyncMock()

        worker._main_queue = fake_queue
        worker._consumer_tag = "ctag-1"
        worker._channel = fake_channel
        worker._connection = fake_conn
        worker._rabbitmq_connected = True

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", RuntimeWarning)
            await worker.stop()

        fake_queue.cancel.assert_awaited_once_with("ctag-1")
        fake_channel.close.assert_awaited_once()
        fake_conn.close.assert_awaited_once()
        unawaited = [w for w in caught if "was never awaited" in str(w.message)]
        assert unawaited == []

    def test_lightweight_environment_has_gradio_client_and_zero_torch(self) -> None:
        import gradio_client

        assert gradio_client is not None
        assert importlib.util.find_spec("torch") is None
        assert importlib.util.find_spec("torchvision") is None


# =============================================================================
# Self-Hosted Mode Isolation, Local Worker Shield 1+3 & Quota Rollback (ZERO Fake Overlay!)
# =============================================================================


class TestSelfHostedVtonIsolationAndLocalWorker:
    def test_capabilities_in_self_hosted_mode_advertises_zero_third_party_providers(self) -> None:
        self_hosted_settings = Settings(
            _env_file=None,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            tryon_live_video_provider="disabled",
            local_vton_endpoint="http://127.0.0.1:4019",
            hf_vton_enabled=True,
            fal_key="should-be-ignored-in-self-hosted",
            fashn_api_key="should-be-ignored-in-self-hosted",
            decart_api_key="should-be-ignored-when-live-disabled",
            remote_stream_vton_url="",
        )
        # 1) When local :4019 GPU worker is ONLINE with weightsReady=True and live video disabled -> zero 3rd-party
        cap_self = build_tryon_capabilities(
            self_hosted_settings,
            worker_health={
                "online": True,
                "weightsReady": True,
                "loraLoaded": False,
                "vramFreeMb": 3821,
                "gpuName": "NVIDIA GeForce RTX 3050 Ti Laptop GPU",
            },
        )
        assert cap_self["activeTier"] == "TIER2_CLOUD_HD_IMAGE"
        assert cap_self["engineStrategy"] == "self_hosted"
        assert cap_self["selfHostedOnly"] is True
        assert cap_self["hdImageVtonAvailable"] is True
        assert cap_self["localWorkerOnline"] is True
        assert cap_self["weightsReady"] is True
        assert cap_self["vramFreeMb"] == 3821
        assert cap_self["liveVideoProvider"] == "none"
        assert cap_self["liveVideoModel"] == "lucy-vton-latest"
        assert cap_self["liveVideoFreeSetupUrl"] == "https://platform.decart.ai"
        assert cap_self["streamVtonAvailable"] is False
        assert cap_self["streamMaxSeconds"] == 40
        assert cap_self["realtimeVideoAvailable"] is False
        assert cap_self["activeProviders"] == ["SELF_HOSTED_CATVTON_LOCAL"]
        for third_party in ("hf_zerogpu", "fashn_vton", "fal_catvton", "decart_realtime", "decart_lucy"):
            assert third_party not in cap_self["activeProviders"]
        assert cap_self["requiresPrivacyConsent"] is True
        assert cap_self["securityShieldsActive"] == list(ACTIVE_SECURITY_SHIELDS)

        # 1b) When DECART_API_KEY is configured with TRYON_LIVE_VIDEO_PROVIDER=auto in self_hosted mode:
        #     strict 0đ self_hosted isolation NEVER silently enables cloud Decart Lucy!
        self_hosted_with_decart_auto = Settings(
            _env_file=None,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            tryon_live_video_provider="auto",
            local_vton_endpoint="http://127.0.0.1:4019",
            hf_vton_enabled=True,
            fal_key="must-stay-blocked",
            fashn_api_key="must-stay-blocked",
            decart_api_key="decart-stale-env-key",
            remote_stream_vton_url="",
        )
        cap_auto_isolated = build_tryon_capabilities(
            self_hosted_with_decart_auto,
            worker_health={"online": True, "weightsReady": True, "vramFreeMb": 3821},
        )
        assert cap_auto_isolated["liveVideoProvider"] == "none"
        assert cap_auto_isolated["streamVtonAvailable"] is False
        assert cap_auto_isolated["realtimeVideoAvailable"] is False
        assert cap_auto_isolated["activeProviders"] == ["SELF_HOSTED_CATVTON_LOCAL"]
        for blocked_cloud in ("hf_zerogpu", "fashn_vton", "fal_catvton", "decart_lucy"):
            assert blocked_cloud not in cap_auto_isolated["activeProviders"]

        # Explicit TRYON_LIVE_VIDEO_PROVIDER=decart_lucy opt-in still enables Decart Lucy while keeping HD image VTON isolated
        self_hosted_explicit_decart = Settings(
            _env_file=None,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            tryon_live_video_provider="decart_lucy",
            local_vton_endpoint="http://127.0.0.1:4019",
            hf_vton_enabled=True,
            fal_key="must-stay-blocked",
            fashn_api_key="must-stay-blocked",
            decart_api_key="decart-opt-in-live-key",
            remote_stream_vton_url="",
        )
        cap_live = build_tryon_capabilities(
            self_hosted_explicit_decart,
            worker_health={"online": True, "weightsReady": True, "vramFreeMb": 3821},
        )
        assert cap_live["liveVideoProvider"] == "decart_lucy"
        assert cap_live["streamVtonAvailable"] is True
        assert cap_live["realtimeVideoAvailable"] is True
        assert cap_live["hdImageVtonAvailable"] is True
        assert "SELF_HOSTED_CATVTON_LOCAL" in cap_live["activeProviders"]
        assert "decart_lucy" in cap_live["activeProviders"]
        for blocked_img in ("hf_zerogpu", "fashn_vton", "fal_catvton"):
            assert blocked_img not in cap_live["activeProviders"]

        # 2) Stage 1 P0-1 / RC-4: When :4019 is OFFLINE, NEVER report fake green hdImageVtonAvailable=True!
        cap_offline = build_tryon_capabilities(
            self_hosted_settings,
            worker_health={"online": False, "weightsReady": False},
        )
        assert cap_offline["activeTier"] == "UNCONFIGURED"
        assert cap_offline["hdImageVtonAvailable"] is False
        assert cap_offline["localWorkerOnline"] is False
        assert cap_offline["activeProviders"] == []

        # 3) Unconfigured if self_hosted has no LOCAL_VTON_ENDPOINT
        cap_no_local = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="self_hosted",
                tryon_allow_zerogpu_fallback=False,
                local_vton_endpoint="",
                fal_key="ignored",
                fashn_api_key="ignored",
                decart_api_key="",
            )
        )
        assert cap_no_local["activeTier"] == "UNCONFIGURED"
        assert cap_no_local["hdImageVtonAvailable"] is False
        assert cap_no_local["liveVideoProvider"] == "none"
        assert cap_no_local["activeProviders"] == []

    async def test_local_gpu_provider_calls_worker_endpoint_with_secret_and_shield3_sanitization(
        self,
    ) -> None:
        assert LocalOrRemoteGpuProvider is LocalGpuVtonProvider
        person_b = make_synthetic_portrait_bytes()
        garment_b = make_synthetic_garment_rgba_bytes()
        jpeg_with_exif = _make_jpeg_with_fake_exif(width=768, height=1024)

        provider = LocalOrRemoteGpuProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
        assert provider.resolved_synthesize_url == "http://127.0.0.1:4019/worker/synthesize-hd"

        req = TryOnGenerationRequest(
            person_bytes=person_b,
            garment_bytes=garment_b,
            cloth_type="upper",
            garment_name="Áo Sơ Mi Lụa",
        )

        # 1) Valid worker image response -> verifies URL, X-TryOn-Worker-Secret, strips EXIF via Shield 3!
        mock_client = AsyncMock()
        ok_resp = MagicMock(
            status_code=200,
            headers={
                "content-type": "image/jpeg",
                "x-tryon-engine": "SELF_HOSTED_CATVTON_LOCAL",
            },
            content=jpeg_with_exif,
        )
        mock_client.post = AsyncMock(return_value=ok_resp)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            res = await provider.synthesize(req)

        called_url = mock_client.post.call_args.args[0]
        called_headers = mock_client.post.call_args.kwargs["headers"]
        assert called_url == "http://127.0.0.1:4019/worker/synthesize-hd"
        assert called_headers[WORKER_SECRET_HEADER] == "tryvibe-local-vton-secret-dev"
        assert res.provider_used == "SELF_HOSTED_CATVTON_LOCAL"
        assert res.result_bytes[:4] == b"RIFF" and res.result_bytes[8:12] == b"WEBP"
        assert b"TryVibe Secret Camera Make" not in res.result_bytes
        with Image.open(io.BytesIO(res.result_bytes)) as sanitized:
            assert sanitized.format == "WEBP"
            assert sanitized.size == (768, 1024)
            assert len(sanitized.getexif()) == 0

        # 2) Spoofed non-image bytes from worker -> blocked by Shield 3 MagicBytesAndPillowSanitizer!
        spoof_resp = MagicMock(
            status_code=200,
            headers={"content-type": "image/webp"},
            content=b"spoofed-text-not-webp-payload-1234567890" * 4,
        )
        mock_client.post = AsyncMock(return_value=spoof_resp)
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            with pytest.raises(InvalidImageMagicBytesError) as magic_err:
                await provider.synthesize(req)
        assert magic_err.value.code == "INVALID_IMAGE_MAGIC_BYTES"

        # 3) Worker HTTP 503 LOCAL_VTON_WEIGHTS_NOT_INSTALLED -> clean honest domain error (NO fake overlay!)
        weights_resp = MagicMock(
            status_code=503,
            headers={"content-type": "application/json"},
            text='{"code":"LOCAL_VTON_WEIGHTS_NOT_INSTALLED"}',
        )
        weights_resp.json.return_value = {
            "ok": False,
            "code": "LOCAL_VTON_WEIGHTS_NOT_INSTALLED",
            "missingArtifacts": ["sd15-inpainting", "catvton-attn"],
        }
        mock_client.post = AsyncMock(return_value=weights_resp)
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            with pytest.raises(LocalVtonWorkerOfflineError) as offline_err:
                await provider.synthesize(req)
        assert offline_err.value.code == "LOCAL_VTON_WEIGHTS_NOT_INSTALLED"
        assert offline_err.value.retryable is True

    async def test_self_hosted_strategy_blocks_all_third_party_and_forbids_fake_overlay_fallback(
        self,
    ) -> None:
        person_b = make_synthetic_portrait_bytes()
        garment_b = make_synthetic_garment_rgba_bytes()
        req = TryOnGenerationRequest(person_bytes=person_b, garment_bytes=garment_b)

        # Factory with TRYON_ENGINE_STRATEGY=self_hosted strips all 3rd-party providers
        factory_router = get_vton_provider(
            "auto",
            engine_strategy="self_hosted",
            allow_zerogpu_fallback=False,
            local_vton_endpoint="http://127.0.0.1:4019",
            local_vton_worker_secret="secret-dev",
            fal_key="fal-should-not-wire",
            fashn_api_key="fashn-should-not-wire",
            hf_vton_enabled=True,
        )
        assert isinstance(factory_router, CompositeVtonRouter)
        assert factory_router.engine_strategy == "self_hosted"
        assert factory_router.fal_provider is None
        assert factory_router.fashn_provider is None
        assert factory_router.hf_provider is None
        assert factory_router.allow_photometric_fallback is False
        assert factory_router.local_gpu_provider is not None

        # Even if 3rd-party providers were explicitly attached, self_hosted router NEVER calls them
        # and NEVER falls back to photometric_inpaint_provider when local GPU is offline!
        offline_local = StubSuccessVtonProvider(
            error=LocalVtonWorkerOfflineError(
                "Connection refused to 127.0.0.1:4019",
                code="LOCAL_VTON_WORKER_OFFLINE",
            )
        )
        offline_local.endpoint_url = "http://127.0.0.1:4019"  # type: ignore[attr-defined]

        spy_fal = StubSuccessVtonProvider()
        spy_fal.fal_key = "k-fal"  # type: ignore[attr-defined]
        spy_fashn = StubSuccessVtonProvider()
        spy_fashn.api_key = "k-fashn"  # type: ignore[attr-defined]
        spy_hf = StubSuccessVtonProvider()
        spy_hf.enabled = True  # type: ignore[attr-defined]
        spy_hf.spaces = ("zhengchong/CatVTON",)  # type: ignore[attr-defined]

        spy_tier4 = StubSuccessVtonProvider()
        spy_tier4.validate_pose = AsyncMock(return_value=(None, None))  # type: ignore[attr-defined]

        router = CompositeVtonRouter(
            fal_provider=spy_fal,  # type: ignore[arg-type]
            fashn_provider=spy_fashn,  # type: ignore[arg-type]
            local_gpu_provider=offline_local,  # type: ignore[arg-type]
            hf_provider=spy_hf,  # type: ignore[arg-type]
            photometric_provider=spy_tier4,  # type: ignore[arg-type]
            engine_strategy="self_hosted",
            allow_zerogpu_fallback=False,
        )

        with pytest.raises(LocalVtonWorkerOfflineError) as exc_info:
            await router.synthesize(req)
        assert exc_info.value.code == "LOCAL_VTON_WORKER_OFFLINE"
        assert len(offline_local.calls) == 1
        assert len(spy_fal.calls) == 0
        assert len(spy_fashn.calls) == 0
        assert len(spy_hf.calls) == 0
        assert len(spy_tier4.calls) == 0  # ZERO fake 2D/3D overlay fallback!

        # cloud_only mode with all cloud providers failing raises VTON_UPSTREAM_TEMPORARILY_BUSY (no fake overlay!)
        failing_cloud = StubSuccessVtonProvider(error=RuntimeError("upstream 503"))
        failing_cloud.fal_key = "k-fal"  # type: ignore[attr-defined]
        cloud_router = CompositeVtonRouter(
            fal_provider=failing_cloud,  # type: ignore[arg-type]
            photometric_provider=spy_tier4,  # type: ignore[arg-type]
            engine_strategy="cloud_only",
            allow_zerogpu_fallback=False,
        )
        with pytest.raises(VtonUpstreamBusyError) as cloud_err:
            await cloud_router.synthesize(req)
        assert cloud_err.value.code == "VTON_UPSTREAM_TEMPORARILY_BUSY"
        assert len(spy_tier4.calls) == 0

    async def test_worker_rolls_back_quota_cleanly_when_local_gpu_offline(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
    ) -> None:
        user_id = "user-selfhosted-rollback"
        client_ip = "203.0.113.55"
        session_id = "sess-selfhosted-offline"
        temp_img_id = "img-selfhosted-offline"
        object_key = f"uploads/{temp_img_id}.png"
        fake_minio.seed_object(object_key, make_synthetic_portrait_bytes(), content_type="image/png")

        now = utcnow()
        async with isolated_db.session() as db_sess:
            db_sess.add(
                TempUserImage(
                    id=temp_img_id,
                    user_id=user_id,
                    guest_session_id=None,
                    ip_address=client_ip,
                    source="STATIC_UPLOAD",
                    minio_object_key=object_key,
                    sha256_hash="f" * 64,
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
                    guest_session_id=None,
                    temp_image_id=temp_img_id,
                    mode="SINGLE",
                    upper_product_id="prod-silk-01",
                    status="QUEUED",
                    total_steps=1,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.flush()
            db_sess.add(
                TryOnJob(
                    id="job-selfhosted-offline-1",
                    session_id=session_id,
                    step_order=1,
                    product_id="prod-silk-01",
                    garment_category="UPPER",
                    cache_hash="f" * 64,
                    status="QUEUED",
                )
            )
            await db_sess.commit()

        before = await memory_cache_quota.get_dual_quota(
            user_id=user_id, ip_address=client_ip, loyalty_tier="BRONZE"
        )
        await memory_cache_quota.deduct_dual_quota(
            user_id=user_id, ip_address=client_ip, loyalty_tier="BRONZE"
        )

        offline_provider = StubSuccessVtonProvider(
            error=LocalVtonWorkerOfflineError(
                "Local GPU worker offline",
                code="LOCAL_VTON_WORKER_OFFLINE",
            )
        )
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:5672",
            provider=offline_provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]

        garment_data_uri = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")
        task = TryOnQueuedTask(
            session_id=session_id,
            temp_image_id=temp_img_id,
            object_key=object_key,
            cache_hash="f" * 64,
            mode="SINGLE",
            upper_product_id="prod-silk-01",
            upper_variant_id="var-ivory",
            lower_product_id=None,
            lower_variant_id=None,
            one_piece_product_id=None,
            one_piece_variant_id=None,
            user_id=user_id,
            guest_session_id=None,
            ip_address=client_ip,
            loyalty_tier="BRONZE",
            correlation_id="corr-selfhosted-offline",
            is_stage2=True,
            cache_key="tryon:v2:" + "e" * 64,
            person_frame_sha256="f" * 64,
            lighting_preset="atelier",
            garments=(
                {
                    "slot": "upper",
                    "productId": "prod-silk-01",
                    "variantId": "var-ivory",
                    "garmentImageUrl": garment_data_uri,
                },
            ),
        )

        await worker.execute_session(task)

        async with isolated_db.session() as db_sess:
            sess_row = await db_sess.get(TryOnSession, session_id)
            assert sess_row is not None
            assert sess_row.status == "FAILED"
            assert sess_row.error_code == "LOCAL_VTON_WORKER_OFFLINE"

        after = await memory_cache_quota.get_dual_quota(
            user_id=user_id, ip_address=client_ip, loyalty_tier="BRONZE"
        )
        assert after.used_today == 0
        assert after.remaining_quota == before.remaining_quota


# =============================================================================
# P0–P2 Security Hardening Regression Suite (IDOR, Cross-Bucket, LFI/SSRF, Auth,
# Tunnel Allowlist, Streaming Cap, DB Session Cleanup, Prod Fail-Closed, Zero-Torch)
# =============================================================================


class TestP0ToP2SecurityHardeningRegressions:
    async def _make_hardened_app(
        self,
        *,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
        internal_secret: str = "verified-internal-secret-2026",
        remote_stream_url: str = "",
    ) -> Any:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="auto",
            tryon_allow_zerogpu_fallback=True,
            internal_service_secret=internal_secret,
            remote_stream_vton_url=remote_stream_url,
            remote_stream_vton_secret="stream-worker-secret-test",
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_tmp_dir=str(tmp_path / "tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota
        app.state.provider = StubSuccessVtonProvider()
        app.state.worker_consumer = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=app.state.provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        app.state.worker_consumer.enqueue = AsyncMock()  # type: ignore[method-assign]
        return app

    async def test_p0_bookmark_idor_returns_403_and_result_image_is_owner_only(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = await self._make_hardened_app(
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            tmp_path=tmp_path,
        )
        now = utcnow()
        fake_minio.seed_object("uploads/victim-bm.webp", make_image_bytes(fmt="WEBP"))
        fake_minio.seed_object("results/sess-victim-bm.webp", make_image_bytes(fmt="WEBP"))

        async with isolated_db.session() as db_sess:
            db_sess.add(
                TempUserImage(
                    id="img-victim-bm",
                    user_id="user-victim",
                    guest_session_id=None,
                    ip_address="127.0.0.1",
                    source="STATIC_UPLOAD",
                    minio_object_key="uploads/victim-bm.webp",
                    sha256_hash="a" * 64,
                    pose_score=1.0,
                    privacy_consent=True,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.flush()
            db_sess.add(
                TryOnSession(
                    id="sess-victim-bm",
                    user_id="user-victim",
                    guest_session_id=None,
                    temp_image_id="img-victim-bm",
                    mode="SINGLE",
                    status="COMPLETED",
                    total_steps=1,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.flush()
            db_sess.add(
                TryOnResult(
                    id="res-victim-bm",
                    session_id="sess-victim-bm",
                    result_object_key="results/sess-victim-bm.webp",
                    is_purged=False,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers={"x-internal-secret": app.state.settings.internal_service_secret},
        ) as client:
            # Attacker user -> 403 FORBIDDEN (no result link leaked)
            r_other_user = await client.post(
                "/v1/tryon/bookmarks",
                headers={"x-user-id": "user-attacker"},
                json={"sessionId": "sess-victim-bm", "label": "Stolen Look"},
            )
            assert r_other_user.status_code == 403
            assert r_other_user.json()["error"]["code"] == "FORBIDDEN"
            assert "resultUrl" not in r_other_user.text

            # Attacker guest -> 403 FORBIDDEN
            r_guest = await client.post(
                "/v1/tryon/bookmarks",
                headers={"x-guest-session-id": "guest-attacker"},
                json={"sessionId": "sess-victim-bm"},
            )
            assert r_guest.status_code == 403

            # Legitimate owner -> 201 Created
            r_owner = await client.post(
                "/v1/tryon/bookmarks",
                headers={"x-user-id": "user-victim"},
                json={"sessionId": "sess-victim-bm", "label": "My Look"},
            )
            assert r_owner.status_code == 201
            result_url = r_owner.json()["data"]["resultUrl"]
            assert result_url == "/bff/v1/tryon/jobs/sess-victim-bm/image"

            # That route serves the picture to its owner only
            image_path = result_url.removeprefix("/bff")
            r_image = await client.get(image_path, headers={"x-user-id": "user-victim"})
            assert r_image.status_code == 200
            assert r_image.content == await fake_minio.get_object_bytes(key="results/sess-victim-bm.webp")
            assert r_image.headers["cache-control"] == "private, no-store"
            for stranger in ({"x-user-id": "user-attacker"}, {"x-guest-session-id": "guest-attacker"}, {}):
                assert (await client.get(image_path, headers=stranger)).status_code == 403
            assert (await client.get("/v1/tryon/jobs/unknown/image")).status_code == 404
            await fake_minio.delete_object(key="results/sess-victim-bm.webp")
            r_purged = await client.get(image_path, headers={"x-user-id": "user-victim"})
            assert r_purged.status_code == 404

    async def test_p0_sessions_temp_image_idor_403_and_server_derived_owner_cache_key(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = await self._make_hardened_app(
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            tmp_path=tmp_path,
        )
        now = utcnow()
        victim_portrait = make_image_bytes(width=768, height=1024, color=(200, 180, 170), fmt="PNG")
        attacker_portrait = make_image_bytes(width=768, height=1024, color=(150, 160, 190), fmt="PNG")
        victim_sha = hashlib.sha256(victim_portrait).hexdigest()

        fake_minio.seed_object("uploads/temp-victim.png", victim_portrait, content_type="image/png")
        fake_minio.seed_object("uploads/temp-attacker.png", attacker_portrait, content_type="image/png")
        fake_minio.seed_object("uploads/temp-attacker-samebytes.png", victim_portrait, content_type="image/png")
        fake_minio.seed_object("results/victim-cached.webp", make_image_bytes(fmt="WEBP"))

        async with isolated_db.session() as db_sess:
            db_sess.add_all(
                [
                    TempUserImage(
                        id="temp-victim",
                        user_id="user-victim",
                        guest_session_id=None,
                        ip_address="127.0.0.1",
                        source="STATIC_UPLOAD",
                        minio_object_key="uploads/temp-victim.png",
                        sha256_hash=victim_sha,
                        pose_score=1.0,
                        privacy_consent=True,
                        expires_at=now + timedelta(minutes=15),
                    ),
                    TempUserImage(
                        id="temp-attacker",
                        user_id="user-attacker",
                        guest_session_id=None,
                        ip_address="127.0.0.1",
                        source="STATIC_UPLOAD",
                        minio_object_key="uploads/temp-attacker.png",
                        sha256_hash=hashlib.sha256(attacker_portrait).hexdigest(),
                        pose_score=1.0,
                        privacy_consent=True,
                        expires_at=now + timedelta(minutes=15),
                    ),
                    TempUserImage(
                        id="temp-attacker-samebytes",
                        user_id="user-attacker",
                        guest_session_id=None,
                        ip_address="127.0.0.1",
                        source="STATIC_UPLOAD",
                        minio_object_key="uploads/temp-attacker-samebytes.png",
                        sha256_hash=victim_sha,
                        pose_score=1.0,
                        privacy_consent=True,
                        expires_at=now + timedelta(minutes=15),
                    ),
                ]
            )
            await db_sess.commit()

        # Seed victim's owner-scoped Redis cache entry (plus legacy unscoped entry to ensure it is NOT hit)
        from app.cache_quota.quota import compute_session_cache_hash

        victim_scoped_hash = compute_session_cache_hash(
            sha256_hash=victim_sha,
            mode="SINGLE",
            upper_product_id="prod-silk-1",
            owner_key="user:user-victim",
        )
        legacy_unscoped_hash = compute_session_cache_hash(
            sha256_hash=victim_sha,
            mode="SINGLE",
            upper_product_id="prod-silk-1",
        )
        for h in (victim_scoped_hash, legacy_unscoped_hash):
            await memory_cache_quota.set_cached(
                h,
                {
                    "resultObjectKey": "results/victim-cached.webp",
                    "sessionId": "victim-cached-sess",
                    "providerUsed": "SELF_HOSTED_CATVTON_LOCAL",
                },
                ttl_seconds=900,
            )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers={"x-internal-secret": app.state.settings.internal_service_secret},
        ) as client:
            # 1) TempUserImage IDOR: user-attacker tries to use temp-victim -> 403 FORBIDDEN
            r_idor = await client.post(
                "/v1/tryon/sessions",
                headers={"x-user-id": "user-attacker"},
                json={
                    "tempImageId": "temp-victim",
                    "objectKey": "uploads/temp-victim.png",
                    "sha256Hash": victim_sha,
                    "mode": "SINGLE",
                    "upperProductId": "prod-silk-1",
                    "privacyConsent": True,
                },
            )
            assert r_idor.status_code == 403
            assert r_idor.json()["error"]["code"] == "FORBIDDEN"

            # 2) Spoofed client sha256Hash on own temp image MUST NOT hit victim's cache!
            r_spoof_hash = await client.post(
                "/v1/tryon/sessions",
                headers={"x-user-id": "user-attacker"},
                json={
                    "tempImageId": "temp-attacker",
                    "objectKey": "uploads/temp-attacker.png",
                    "sha256Hash": victim_sha,  # spoofed victim hash
                    "mode": "SINGLE",
                    "upperProductId": "prod-silk-1",
                    "privacyConsent": True,
                },
            )
            assert r_spoof_hash.status_code == 202
            assert r_spoof_hash.json()["data"]["cacheHit"] is False
            assert "victim-cached.webp" not in r_spoof_hash.text

            # 3) Even with identical bytes, different owner_key MUST NOT hit victim's cached result!
            r_same_bytes_other_owner = await client.post(
                "/v1/tryon/sessions",
                headers={"x-user-id": "user-attacker"},
                json={
                    "tempImageId": "temp-attacker-samebytes",
                    "objectKey": "uploads/temp-attacker-samebytes.png",
                    "sha256Hash": victim_sha,
                    "mode": "SINGLE",
                    "upperProductId": "prod-silk-1",
                    "privacyConsent": True,
                },
            )
            assert r_same_bytes_other_owner.status_code == 202
            assert r_same_bytes_other_owner.json()["data"]["cacheHit"] is False

            # 4) Victim owner gets fast 200 CACHE_HIT using server-derived sha256 + owner_key!
            r_victim_hit = await client.post(
                "/v1/tryon/sessions",
                headers={"x-user-id": "user-victim"},
                json={
                    "tempImageId": "temp-victim",
                    "objectKey": "uploads/temp-victim.png",
                    "sha256Hash": "0" * 64,  # wrong client hash ignored; server computes real sha256!
                    "mode": "SINGLE",
                    "upperProductId": "prod-silk-1",
                    "privacyConsent": True,
                },
            )
            assert r_victim_hit.status_code == 200
            assert r_victim_hit.json()["data"]["cacheHit"] is True
            hit = r_victim_hit.json()["data"]
            assert hit["resultUrl"] == f"/bff/v1/tryon/jobs/{hit['sessionId']}/image"

    async def test_p0_foreign_person_object_key_and_private_minio_garment_blocked_403(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = await self._make_hardened_app(
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            tmp_path=tmp_path,
        )
        now = utcnow()
        portrait_bytes = make_image_bytes(width=768, height=1024, fmt="PNG")
        valid_png_b64 = "data:image/png;base64," + base64.b64encode(portrait_bytes).decode("ascii")

        fake_minio.seed_object("uploads/victim-key.png", portrait_bytes, content_type="image/png")
        fake_minio.seed_object("uploads/orphan-secret.png", portrait_bytes, content_type="image/png")
        fake_minio.seed_object(
            "garments/shirt.png",
            make_synthetic_garment_rgba_bytes(),
            bucket="atelier-garments",
            content_type="image/png",
        )

        async with isolated_db.session() as db_sess:
            db_sess.add(
                TempUserImage(
                    id="img-victim-key",
                    user_id="user-victim",
                    guest_session_id=None,
                    ip_address="127.0.0.1",
                    source="STATIC_UPLOAD",
                    minio_object_key="uploads/victim-key.png",
                    sha256_hash=hashlib.sha256(portrait_bytes).hexdigest(),
                    pose_score=1.0,
                    privacy_consent=True,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers={"x-internal-secret": app.state.settings.internal_service_secret},
        ) as client:
            # 1) Foreign DB-owned personObjectKey on /synthesize and /jobs -> 403 FORBIDDEN
            for endpoint in ("/v1/tryon/synthesize", "/v1/tryon/jobs"):
                r_foreign = await client.post(
                    endpoint,
                    headers={"x-user-id": "user-attacker"},
                    json={
                        "personObjectKey": "uploads/victim-key.png",
                        "privacyConsent": True,
                        "garments": [{"productId": "p1", "slot": "upper"}],
                    },
                )
                assert r_foreign.status_code == 403
                assert r_foreign.json()["error"]["code"] == "FORBIDDEN"

            # 2) Arbitrary unowned personObjectKey -> 403 FORBIDDEN (and object NOT deleted)
            r_unowned = await client.post(
                "/v1/tryon/synthesize",
                headers={"x-user-id": "user-attacker"},
                json={
                    "personObjectKey": "uploads/orphan-secret.png",
                    "privacyConsent": True,
                    "garments": [{"productId": "p1", "slot": "upper"}],
                },
            )
            assert r_unowned.status_code == 403
            assert await fake_minio.head_object(key="uploads/orphan-secret.png") is True

            # 3) Legitimate owner using own personObjectKey -> 202 Accepted
            r_owned = await client.post(
                "/v1/tryon/synthesize",
                headers={"x-user-id": "user-victim"},
                json={
                    "personObjectKey": "uploads/victim-key.png",
                    "privacyConsent": True,
                    "garments": [
                        {
                            "productId": "p1",
                            "slot": "upper",
                            "garmentImageUrl": "minio://atelier-garments/garments/shirt.png",
                        }
                    ],
                },
            )
            assert r_owned.status_code == 202

            # 4) Cross-bucket minio://atelier-private-tryon garment URI -> 403 FORBIDDEN_MINIO_BUCKET
            for bad_garment_uri in (
                "minio://atelier-private-tryon/uploads/victim-key.png",
                "minio://other-unknown-bucket/secret.png",
                "http://127.0.0.1:9000/atelier-private-tryon/uploads/victim-key.png",
            ):
                r_priv_bucket = await client.post(
                    "/v1/tryon/synthesize",
                    headers={"x-user-id": "user-attacker"},
                    json={
                        "personImageDataUrl": valid_png_b64,
                        "privacyConsent": True,
                        "garments": [
                            {
                                "productId": "p1",
                                "slot": "upper",
                                "garmentImageUrl": bad_garment_uri,
                            }
                        ],
                    },
                )
                assert r_priv_bucket.status_code == 403
                assert r_priv_bucket.json()["error"]["code"] == "FORBIDDEN_MINIO_BUCKET"

    async def test_p1_lookbook_provider_and_consumer_block_lfi_ssrf_and_private_minio(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        secret_file = tmp_path / "host_secret.txt"
        secret_file.write_bytes(b"SECRET_ENV_KEY=super-secret-value-1234567890" * 10)
        garment_png = make_synthetic_garment_rgba_bytes()
        fake_minio.seed_object("public/look.png", garment_png, bucket="atelier-public")
        fake_minio.seed_object("uploads/private-portrait.png", garment_png, bucket="atelier-private-tryon")

        studio = LookbookStudioService(
            minio=fake_minio,  # type: ignore[arg-type]
            provider=StubSuccessVtonProvider(),
        )

        # LookbookStudio blocks arbitrary local filesystem paths (LFI), SSRF, traversal, and private MinIO
        for lfi_or_ssrf in (
            str(secret_file),
            "../../../.env",
            "/etc/passwd",
            "/images/../../.env",
            "/api/v1/internal/secrets",
            "http://169.254.169.254/latest/meta-data",
            "http://127.0.0.1:4000/health",
            "file:///etc/passwd",
        ):
            with pytest.raises(SsrfUrlBlockedError):
                await studio._fetch_bytes_from_source(lfi_or_ssrf)

        for priv_uri in (
            "minio://atelier-private-tryon/uploads/private-portrait.png",
            "minio://disallowed-bucket/item.png",
            "http://127.0.0.1:9000/atelier-private-tryon/uploads/private-portrait.png",
        ):
            with pytest.raises(ForbiddenMinioBucketError) as err:
                await studio._fetch_bytes_from_source(priv_uri)
            assert err.value.status_code == 403

        # Public MinIO bucket succeeds cleanly
        assert await studio._fetch_bytes_from_source("minio://atelier-public/public/look.png") == garment_png

        # photometric_inpaint_provider.resolve_bytes_or_url blocks arbitrary LFI, SSRF, and private MinIO
        for bad_src in (
            str(secret_file),
            "../../../.env",
            "/images/../../.env",
            "/api/v1/admin",
            "http://169.254.169.254/latest/meta-data",
        ):
            with pytest.raises(SsrfUrlBlockedError):
                await resolve_bytes_or_url(None, bad_src)

        with pytest.raises(ForbiddenMinioBucketError) as prov_priv:
            await resolve_bytes_or_url(None, "minio://atelier-private-tryon/uploads/private-portrait.png")
        assert prov_priv.value.status_code == 403

        # consumer._fetch_url_or_minio_bytes restricts relative paths strictly to /images/, /media/, /tryon-samples/
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=StubSuccessVtonProvider(),
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        for bad_rel in (
            "/api/v1/orders",
            "/bff/v1/admin/users",
            "/images/../../.env",
            "/images/%2e%2e/secret.png",
            "/images\\..\\secret.png",
            "//evil.example.com/garment.png",
            "/etc/passwd",
        ):
            with pytest.raises(SsrfUrlBlockedError):
                await worker._fetch_url_or_minio_bytes(bad_rel)

        with pytest.raises(ForbiddenMinioBucketError):
            await worker._fetch_url_or_minio_bytes(
                "http://127.0.0.1:9000/atelier-private-tryon/uploads/private-portrait.png"
            )

    async def test_p1_privileged_caller_requires_internal_secret_and_hotswap_enforces_owner(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        internal_secret = "verified-internal-secret-2026"
        app = await self._make_hardened_app(
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            tmp_path=tmp_path,
            internal_secret=internal_secret,
            remote_stream_url="http://127.0.0.1:4029",
        )
        now = utcnow()
        async with isolated_db.session() as db_sess:
            db_sess.add(
                TempUserImage(
                    id="img-priv-test",
                    user_id="user-owner-1",
                    guest_session_id=None,
                    ip_address="127.0.0.1",
                    source="STATIC_UPLOAD",
                    minio_object_key="uploads/priv-test.webp",
                    sha256_hash="c" * 64,
                    pose_score=1.0,
                    privacy_consent=True,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.flush()
            db_sess.add(
                TryOnSession(
                    id="job-priv-test",
                    user_id="user-owner-1",
                    guest_session_id=None,
                    temp_image_id="img-priv-test",
                    mode="SINGLE",
                    status="QUEUED",
                    total_steps=1,
                    expires_at=now + timedelta(minutes=15),
                )
            )
            await db_sess.commit()

        # Attach stub remote video worker client for hot-swap success path
        stub_remote = MagicMock()
        stub_remote.forward_stream_offer = AsyncMock(
            return_value=SimpleNamespace(
                session_id="live-stream-owner-a",
                sdp="v=0\r\n",
                sdp_type="answer",
                ice_servers=[],
                stream_max_seconds=40,
                expires_at=(now + timedelta(seconds=40)).isoformat(),
                engine="stream_vton_trt",
                target_fps=20,
                resolution=720,
                hot_swap_count=0,
            )
        )
        stub_remote.forward_hot_swap = AsyncMock(
            return_value=SimpleNamespace(
                to_dict=lambda: {"ok": True, "sessionId": "live-stream-owner-a", "hotSwapCount": 1}
            )
        )
        app.state.remote_video_worker_client = stub_remote

        garment_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Spoofed x-actor-roles: SUPER_ADMIN WITHOUT X-Internal-Service-Secret -> 403!
            r_spoof_role = await client.get(
                "/v1/tryon/jobs/job-priv-test",
                headers={"x-actor-roles": "SUPER_ADMIN", "x-user-id": "user-attacker"},
            )
            assert r_spoof_role.status_code == 403

            # 2) Wrong X-Internal-Service-Secret + SUPER_ADMIN -> 403!
            r_wrong_sec = await client.get(
                "/v1/tryon/jobs/job-priv-test",
                headers={
                    "X-Internal-Service-Secret": "wrong-secret",
                    "x-actor-roles": "SUPER_ADMIN",
                },
            )
            assert r_wrong_sec.status_code == 403

            # 3) Valid X-Internal-Service-Secret + non-admin CUSTOMER role -> 403!
            r_customer_role = await client.get(
                "/v1/tryon/jobs/job-priv-test",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-actor-roles": "CUSTOMER",
                    "x-user-id": "user-attacker",
                },
            )
            assert r_customer_role.status_code == 403

            # 4) Valid X-Internal-Service-Secret + SUPER_ADMIN -> 200 OK (and exposes verifiable owner metadata!)
            r_verified_admin = await client.get(
                "/v1/tryon/jobs/job-priv-test",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-actor-roles": "SUPER_ADMIN",
                    "x-user-id": "admin-1",
                },
            )
            assert r_verified_admin.status_code == 200
            job_body = r_verified_admin.json()
            assert job_body["jobId"] == "job-priv-test"
            assert job_body["userId"] == "user-owner-1"
            assert job_body["guestSessionId"] is None
            assert job_body["data"]["userId"] == "user-owner-1"
            assert job_body["data"]["guestSessionId"] is None

            # 4b) GET /v1/tryon/sessions/{session_id} exposes userId & guestSessionId for BFF fail-closed checks
            r_sess_owner = await client.get(
                "/v1/tryon/sessions/job-priv-test",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-user-id": "user-owner-1",
                },
            )
            assert r_sess_owner.status_code == 200
            sess_data = r_sess_owner.json()["data"]
            assert sess_data["sessionId"] == "job-priv-test"
            assert sess_data["userId"] == "user-owner-1"
            assert sess_data["guestSessionId"] is None

            # 4c) GET /v1/tryon/jobs/{job_id} live_state-only fallback (sess_row is None) exposes & enforces owner metadata
            await memory_cache_quota.set_job_state(
                "live-only-guest-job",
                {
                    "jobId": "live-only-guest-job",
                    "sessionId": "live-only-guest-job",
                    "userId": None,
                    "guestSessionId": "guest-live-42",
                    "status": "PROCESSING",
                    "progressPct": 45,
                },
                ttl_seconds=300,
            )
            r_live_forbidden = await client.get(
                "/v1/tryon/jobs/live-only-guest-job",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-guest-session-id": "guest-attacker-99",
                },
            )
            assert r_live_forbidden.status_code == 403
            r_live_ok = await client.get(
                "/v1/tryon/jobs/live-only-guest-job",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-guest-session-id": "guest-live-42",
                },
            )
            assert r_live_ok.status_code == 200
            live_body = r_live_ok.json()
            assert live_body["userId"] is None
            assert live_body["guestSessionId"] == "guest-live-42"
            assert live_body["data"]["guestSessionId"] == "guest-live-42"

            # 5) Hot-swap on unknown/unowned stream session -> fail-closed 403 FORBIDDEN
            r_hs_unknown = await client.post(
                "/v1/tryon/stream/unknown-stream-999/hot-swap",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-user-id": "user-attacker",
                },
                json={"privacyConsent": True, "garmentImageB64": garment_b64},
            )
            assert r_hs_unknown.status_code == 403

            # 6) Hot-swap on another user's persisted TryOnSession -> 403 FORBIDDEN
            r_hs_db_idor = await client.post(
                "/v1/tryon/stream/job-priv-test/hot-swap",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-user-id": "user-attacker",
                },
                json={"privacyConsent": True, "garmentImageB64": garment_b64},
            )
            assert r_hs_db_idor.status_code == 403

            # 7) Owner establishes WebRTC stream offer -> attacker hot-swap gets 403, owner gets 200
            r_offer = await client.post(
                "/v1/tryon/stream/offer",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-user-id": "user-owner-a",
                },
                json={
                    "sessionId": "live-stream-owner-a",
                    "sdp": "v=0\r\n",
                    "privacyConsent": True,
                },
            )
            assert r_offer.status_code == 200

            r_hs_other = await client.post(
                "/v1/tryon/stream/live-stream-owner-a/hot-swap",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-user-id": "user-attacker-b",
                },
                json={"privacyConsent": True, "garmentImageB64": garment_b64},
            )
            assert r_hs_other.status_code == 403

            r_hs_owner = await client.post(
                "/v1/tryon/stream/live-stream-owner-a/hot-swap",
                headers={
                    "X-Internal-Service-Secret": internal_secret,
                    "x-user-id": "user-owner-a",
                },
                json={"privacyConsent": True, "garmentImageB64": garment_b64},
            )
            assert r_hs_owner.status_code == 200
            assert r_hs_owner.json()["ok"] is True

    async def test_p2_tunnel_allowlist_streaming_cap_db_aexit_prod_config_and_zero_torch(
        self,
    ) -> None:
        # 1) Runtime tunnel allowlist matches BFF rules
        assert _validate_runtime_tunnel_url("https://atelier-gpu.trycloudflare.com/") == "https://atelier-gpu.trycloudflare.com"
        assert _validate_runtime_tunnel_url("https://tryvibe-vton.modal.run") == "https://tryvibe-vton.modal.run"
        assert _validate_runtime_tunnel_url("https://abc-123.ngrok-free.app") == "https://abc-123.ngrok-free.app"
        assert _validate_runtime_tunnel_url("https://abc-123.ngrok.app") == "https://abc-123.ngrok.app"
        assert _validate_runtime_tunnel_url("http://127.0.0.1:4029", app_env="development") == "http://127.0.0.1:4029"
        assert _validate_runtime_tunnel_url("http://localhost:4029", app_env="development") == "http://localhost:4029"

        from app.api.tryon_v1 import TryOnApiError

        for bad_tunnel in (
            "https://evil-domain.example.com",
            "https://93.184.216.34",
            "https://atelier-gpu.trycloudflare.com:8443",
            "https://atelier-gpu.trycloudflare.com/subpath",
            "https://trycloudflare.com",
            "http://169.254.169.254/latest/meta-data",
            "http://127.0.0.1:5432",
        ):
            with pytest.raises(TryOnApiError) as t_err:
                _validate_runtime_tunnel_url(bad_tunnel, app_env="development")
            assert t_err.value.status_code == 400
            assert t_err.value.code == "SSRF_BLOCKED_TUNNEL_HOST"

        # Loopback HTTP blocked in production
        with pytest.raises(TryOnApiError) as prod_t_err:
            _validate_runtime_tunnel_url("http://127.0.0.1:4029", app_env="production")
        assert prod_t_err.value.status_code == 400

        # 2) OutboundUrlAndSsrfGuard.safe_fetch_bytes enforces incremental streaming max_bytes
        chunks_sent = 0

        class _OversizedAsyncStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                nonlocal chunks_sent
                for _ in range(100):
                    chunks_sent += 1
                    yield b"A" * 4096

        def _stream_handler(_req: httpx.Request) -> httpx.Response:
            # No Content-Length header — forces chunk-by-chunk enforcement!
            return httpx.Response(200, stream=_OversizedAsyncStream())

        public_resolver = MagicMock(return_value=[(2, 1, 6, "", ("93.184.216.34", 443))])
        async with httpx.AsyncClient(transport=httpx.MockTransport(_stream_handler)) as mock_http:
            with patch(
                "app.security.vton_security_shield.socket.getaddrinfo",
                side_effect=public_resolver,
            ):
                with pytest.raises(InvalidImageMagicBytesError):
                    await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                        "https://cdn.example.com/huge.png",
                        max_bytes=10_000,
                        client=mock_http,
                    )
        # Aborted immediately upon crossing 10KB instead of draining all 100 chunks (400KB)!
        assert chunks_sent <= 4

        # 3) _ThreadedAsyncSession.__aexit__ closes session even when rollback raises
        fake_sync_session = MagicMock()
        fake_sync_session.rollback.side_effect = RuntimeError("rollback boom")
        threaded = _ThreadedAsyncSession(lambda: fake_sync_session)  # type: ignore[arg-type]
        threaded._sync_session = fake_sync_session
        with pytest.raises(RuntimeError, match="rollback boom"):
            await threaded.__aexit__(ValueError, ValueError("tx err"), None)
        fake_sync_session.close.assert_called_once()
        assert threaded._sync_session is None

        # 4) Settings fail-closed in production when dev default secrets remain (incl. V-24)
        prod_base_kwargs = dict(
            _env_file=None,
            app_env="production",
            internal_service_secret="strong-prod-internal-secret-999",
            local_vton_worker_secret="strong-prod-local-worker-secret-999",
            tryon_temp_encryption_key="strong-prod-temp-encryption-key-999",
            tryon_database_url="postgresql://svc_tryon:ProdTryOnPass_987654!@10.0.0.10:5432/tryon_db",
            minio_secret_key="ProdMinioSecret_987654!",
            rabbitmq_url="amqp://atelier_mq:ProdMqPass_987654!@10.0.0.11:5672",
            redis_url="redis://:ProdRedisPass_987654!@10.0.0.12:6379",
        )
        with pytest.raises(ValueError, match="INTERNAL_SERVICE_SECRET"):
            Settings(_env_file=None, app_env="production")

        with pytest.raises(ValueError, match="LOCAL_VTON_WORKER_SECRET"):
            Settings(
                _env_file=None,
                app_env="production",
                internal_service_secret="strong-prod-internal-secret-999",
            )

        with pytest.raises(ValueError, match="TRYON_TEMP_ENCRYPTION_KEY"):
            Settings(
                _env_file=None,
                app_env="production",
                internal_service_secret="strong-prod-internal-secret-999",
                local_vton_worker_secret="strong-prod-local-worker-secret-999",
            )

        with pytest.raises(ValueError, match="TRYON_DATABASE_URL"):
            Settings(**{**prod_base_kwargs, "tryon_database_url": "postgresql://svc_tryon:Atelier_TryOn2026!@127.0.0.1:5432/tryon_db"})
        with pytest.raises(ValueError, match="MINIO_SECRET_KEY"):
            Settings(**{**prod_base_kwargs, "minio_secret_key": "Atelier_Minio2026!"})
        with pytest.raises(ValueError, match="RABBITMQ_URL"):
            Settings(**{**prod_base_kwargs, "rabbitmq_url": "amqp://atelier_mq:Atelier_Mq2026!@127.0.0.1:5672"})
        with pytest.raises(ValueError, match="REDIS_URL"):
            Settings(**{**prod_base_kwargs, "redis_url": "redis://:Atelier_Redis2026!@127.0.0.1:6379"})

        ok_prod = Settings(**prod_base_kwargs)
        assert ok_prod.app_env == "production"

        # 5) V-20: safe_fetch_bytes pins validated IP in URL + sets Host header & TLS sni_hostname
        captured_requests: list[httpx.Request] = []

        def _pin_handler(req: httpx.Request) -> httpx.Response:
            captured_requests.append(req)
            return httpx.Response(200, content=b"OK-PINNED")

        async with httpx.AsyncClient(transport=httpx.MockTransport(_pin_handler)) as pin_http:
            data = await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                "https://cdn.atelier.example.com/garments/shirt.webp",
                allow_configured_minio=False,
                client=pin_http,
                resolver=MagicMock(return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            )
        assert data == b"OK-PINNED"
        assert len(captured_requests) == 1
        assert captured_requests[0].url.host == "93.184.216.34"
        assert captured_requests[0].headers.get("host") == "cdn.atelier.example.com"
        assert captured_requests[0].extensions.get("sni_hostname") == "cdn.atelier.example.com"
        assert isinstance(captured_requests[0].extensions.get("sni_hostname"), str)

        # Same-site public tunnel `/storage/...` URL shortcuts directly to MinIO without external HTTPS hairpin
        fake_minio = MagicMock()
        fake_minio.endpoint_url = "http://127.0.0.1:9000"
        fake_minio.get_object_bytes = AsyncMock(return_value=b"MINIO-DIRECT-BYTES")
        tunnel_bytes = await OutboundUrlAndSsrfGuard.resolve_public_or_garment_asset_bytes(
            "https://tryvibe.ap.vn/storage/atelier-public/seed/shirt.webp",
            minio=fake_minio,
            allowed_minio_buckets=("atelier-public", "atelier-garments"),
            private_bucket="atelier-private-tryon",
            storefront_url="https://tryvibe.ap.vn",
            allow_local_minio_fallback=False,
        )
        assert tunnel_bytes == b"MINIO-DIRECT-BYTES"
        fake_minio.get_object_bytes.assert_awaited_once_with(
            bucket="atelier-public",
            key="seed/shirt.webp",
        )
        with pytest.raises(ForbiddenMinioBucketError):
            await OutboundUrlAndSsrfGuard.resolve_public_or_garment_asset_bytes(
                "https://www.tryvibe.ap.vn/storage/atelier-private-tryon/uploads/secret.webp",
                minio=fake_minio,
                allowed_minio_buckets=("atelier-public", "atelier-garments"),
                private_bucket="atelier-private-tryon",
                storefront_url="https://tryvibe.ap.vn",
                allow_local_minio_fallback=False,
            )

        # 6) V-21 & R2-L07c: Heavy (2) and CPU Vision (4) semaphores reject overflow with 429 RATE_LIMITED
        from types import SimpleNamespace
        from app.api.tryon_v1 import (
            TryOnApiError,
            _acquire_cpu_vision_slot,
            _acquire_heavy_endpoint_slot,
            assert_privileged_tryon_admin_route,
        )

        fake_req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
        lim_settings = Settings(_env_file=None, tryon_heavy_endpoint_max_concurrency=1)
        held = await _acquire_heavy_endpoint_slot(fake_req, lim_settings, "animate-still")
        try:
            with pytest.raises(TryOnApiError) as sem_exc:
                await _acquire_heavy_endpoint_slot(fake_req, lim_settings, "animate-still")
            assert sem_exc.value.status_code == 429
            assert sem_exc.value.code == "RATE_LIMITED"
        finally:
            held.release()

        cpu_slots = [
            await _acquire_cpu_vision_slot(fake_req, lim_settings, "garment/scan")
            for _ in range(4)
        ]
        try:
            with pytest.raises(TryOnApiError) as cpu_sem_exc:
                await _acquire_cpu_vision_slot(fake_req, lim_settings, "garment/scan")
            assert cpu_sem_exc.value.status_code == 429
            assert cpu_sem_exc.value.code == "RATE_LIMITED"
        finally:
            for slot in cpu_slots:
                slot.release()

        # 6b) R2-L05a & R2-L06d: Production app hides /docs, /redoc, /openapi.json and blocks non-admin on privileged routes
        from app.main import create_app

        prod_app = create_app(settings=ok_prod)
        assert prod_app.docs_url is None
        assert prod_app.redoc_url is None
        assert prod_app.openapi_url is None

        unpriv_req = SimpleNamespace(
            headers={
                "x-internal-secret": ok_prod.internal_service_secret,
                "x-user-id": "cust-01",
                "x-actor-roles": "CUSTOMER",
            },
            app=SimpleNamespace(state=SimpleNamespace(settings=ok_prod)),
        )
        with pytest.raises(TryOnApiError) as unpriv_exc:
            assert_privileged_tryon_admin_route(unpriv_req, ok_prod)
        assert unpriv_exc.value.status_code == 403

        # 7) Zero-Torch invariant across 100% of services/ai-tryon/app/**
        app_root = Path(__file__).resolve().parents[1] / "app"
        torch_imports: list[str] = []
        for py_file in sorted(app_root.rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name == "torch" or alias.name.startswith("torch."):
                            torch_imports.append(str(py_file.relative_to(app_root)))
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    if mod == "torch" or mod.startswith("torch."):
                        torch_imports.append(str(py_file.relative_to(app_root)))
        assert torch_imports == []


