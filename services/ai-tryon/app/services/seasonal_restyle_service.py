from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import logging
import re
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlparse

import cv2
import httpx
import numpy as np
from fastapi import Request
from PIL import Image

from app.api.schemas_tryon import SeasonRestyleSelectionBody
from app.cache_quota.quota import TryOnCacheQuota
from app.config import REPO_ROOT, Settings
from app.security.vton_security_shield import (
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
    SsrfUrlBlockedError,
    _normalize_origin,
)
from app.storage.minio_client import MinioStorageClient

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
logger = logging.getLogger("atelier.ai_tryon.seasonal_restyle")


def _active_resolve_seasons_lookbook_dir() -> Path:
    tv1 = sys.modules.get("app.api.tryon_v1")
    fn = getattr(tv1, "_resolve_seasons_lookbook_dir", None) if tv1 is not None else None
    return fn() if callable(fn) else _resolve_seasons_lookbook_dir()


def _active_resolve_lookbook_asset_path(lookbook_dir: Path, raw_asset_url: str) -> Path | None:
    tv1 = sys.modules.get("app.api.tryon_v1")
    fn = getattr(tv1, "_resolve_lookbook_asset_path", None) if tv1 is not None else None
    return fn(lookbook_dir, raw_asset_url) if callable(fn) else _resolve_lookbook_asset_path(lookbook_dir, raw_asset_url)


_SAFE_SEASON_SLUG_RE = re.compile(r"^[a-z0-9-]+$")
_SHA256_HEX_RE = re.compile(r"^[a-f0-9]{64}$")
_SEASON_LOOKBOOK_W = 960
_SEASON_LOOKBOOK_H = 1200
_SEASON_CATALOG_CACHE_TTL_SECONDS = 60
_SEASON_RESTYLE_CACHE_TTL_SECONDS = 604_800  # 7 days (matches BFF)
_SEASON_RESTYLE_DEGRADED_TTL_SECONDS = 300

_DEFAULT_OPTICAL_PROFILES: dict[str, dict[str, Any]] = {
    "silk": {"sheen": "silk", "specularIntensity": 0.45, "shadowDepth": 0.34},
    "linen": {"sheen": "linen", "specularIntensity": 0.16, "shadowDepth": 0.28},
    "tweed": {"sheen": "tweed", "specularIntensity": 0.18, "shadowDepth": 0.38},
    "leather": {"sheen": "leather", "specularIntensity": 0.50, "shadowDepth": 0.35},
}

_SLOT_DEFAULT_SHEEN: dict[str, str] = {
    "TOP": "silk",
    "BOTTOM": "silk",
    "ONE_PIECE": "silk",
    "OUTERWEAR": "tweed",
    "ACCESSORY": "leather",
}

# Built-in canonical 6 TryVibe seasons fallback metadata (matches catalog-seed.ts & lookbook_studio.py)
_CANONICAL_6_SEASONS: dict[str, dict[str, Any]] = {
    "xuan-tam-xuan": {
        "seasonSlug": "xuan-tam-xuan",
        "title": "Gu Đơn Giản — Essential Men",
        "months": "T1–T2",
        "seasonTag": "SPRING",
        "paletteHex": "#EFE6D5",
        "backdropHex": "#F7F1E5",
        "accentHex": "#111111",
        "defaultSheen": "cotton",
        "fallbackLocalAssets": (
            "/studio-looks/preset-dao-pho-weekend.webp",
            "/studio-looks/preset-cong-so-ceo.webp",
        ),
    },
    "ha-pho-co": {
        "seasonSlug": "ha-pho-co",
        "title": "Hạ Linen & Coolmax Nam",
        "months": "T3–T4",
        "seasonTag": "SUMMER",
        "paletteHex": "#DFD2BE",
        "backdropHex": "#F4EDE1",
        "accentHex": "#111111",
        "defaultSheen": "linen",
        "fallbackLocalAssets": (
            "/studio-looks/preset-the-thao-active.webp",
            "/studio-looks/model-male-base.webp",
        ),
    },
    "resort-ban-mai": {
        "seasonSlug": "resort-ban-mai",
        "title": "The Weekend — Dạo Phố & Du Lịch",
        "months": "T5–T6",
        "seasonTag": "RESORT",
        "paletteHex": "#E6D6BC",
        "backdropHex": "#F8F3E8",
        "accentHex": "#111111",
        "defaultSheen": "linen",
        "fallbackLocalAssets": (
            "/studio-looks/preset-du-lich-outdoor.webp",
            "/studio-looks/model-male-base.webp",
        ),
    },
    "thu-hoang-hon": {
        "seasonSlug": "thu-hoang-hon",
        "title": "The CEO — Công Sở Lịch Lãm",
        "months": "T7–T8",
        "seasonTag": "AUTUMN",
        "paletteHex": "#B69B74",
        "backdropHex": "#EFE6D7",
        "accentHex": "#111111",
        "defaultSheen": "cotton",
        "fallbackLocalAssets": (
            "/studio-looks/preset-cong-so-ceo.webp",
            "/studio-looks/preset-dao-pho-weekend.webp",
        ),
    },
    "dong-cashmere": {
        "seasonSlug": "dong-cashmere",
        "title": "Gu Công Nghệ — Urban Techwear",
        "months": "T9–T10",
        "seasonTag": "WINTER",
        "paletteHex": "#4A382E",
        "backdropHex": "#2C211B",
        "accentHex": "#EE4D2D",
        "defaultSheen": "tweed",
        "fallbackLocalAssets": (
            "/studio-looks/preset-du-lich-outdoor.webp",
            "/studio-looks/preset-the-thao-active.webp",
        ),
    },
    "atelier-di-san": {
        "seasonSlug": "atelier-di-san",
        "title": "Seventy Seven — Tailored Men",
        "months": "T11–T12",
        "seasonTag": "HERITAGE",
        "paletteHex": "#5E1924",
        "backdropHex": "#241716",
        "accentHex": "#EE4D2D",
        "defaultSheen": "tweed",
        "fallbackLocalAssets": (
            "/studio-looks/preset-cong-so-ceo.webp",
            "/studio-looks/preset-dao-pho-weekend.webp",
        ),
    },
}

_SEASON_MANIFEST_CACHE: dict[str, Any] = {
    "path": None,
    "mtime": -1.0,
    "by_slug": {},
}


def _resolve_seasons_lookbook_dir() -> Path:
    return REPO_ROOT / "apps" / "storefront" / "public" / "seasons-lookbook"


def _resolve_lookbook_asset_path(lookbook_dir: Path, raw_asset_url: str) -> Path | None:
    """Safely resolve a relative seasonal lookbook asset URL inside storefront public or lookbook_dir."""
    cleaned = raw_asset_url.strip().split("?", 1)[0].lstrip("/")
    if not cleaned:
        return None

    public_dir = (REPO_ROOT / "apps" / "storefront" / "public").resolve()
    resolved_lookbook_dir = lookbook_dir.resolve()

    # 1. Try direct resolution relative to apps/storefront/public (e.g. /studio-looks/..., /images/...)
    try:
        public_candidate = (public_dir / cleaned).resolve()
        public_candidate.relative_to(public_dir)
        if public_candidate.is_file():
            return public_candidate
    except ValueError:
        pass

    # 2. Strip known URL prefixes and resolve inside lookbook_dir
    rel = cleaned
    for prefix in ("seasons-lookbook/",):
        if rel.startswith(prefix):
            rel = rel[len(prefix) :]
            break
    try:
        local_candidate = (resolved_lookbook_dir / rel).resolve()
        local_candidate.relative_to(resolved_lookbook_dir)
        if local_candidate.is_file():
            return local_candidate
    except ValueError:
        pass

    return None


def _load_seasons_manifest_map() -> dict[str, dict[str, Any]]:
    base_dir = _active_resolve_seasons_lookbook_dir()
    manifest_path = base_dir / "manifest.json"
    if not manifest_path.is_file():
        _SEASON_MANIFEST_CACHE["path"] = None
        _SEASON_MANIFEST_CACHE["mtime"] = -1.0
        _SEASON_MANIFEST_CACHE["by_slug"] = {}
        return {}
    try:
        mtime = manifest_path.stat().st_mtime
    except OSError:
        return {}

    if (
        _SEASON_MANIFEST_CACHE["path"] == str(manifest_path)
        and _SEASON_MANIFEST_CACHE["mtime"] == mtime
    ):
        return _SEASON_MANIFEST_CACHE["by_slug"]

    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        entries: list[dict[str, Any]] = []
        if isinstance(raw, list):
            entries = [e for e in raw if isinstance(e, dict)]
        elif isinstance(raw, dict):
            if isinstance(raw.get("seasons"), list):
                entries = [e for e in raw["seasons"] if isinstance(e, dict)]
            elif isinstance(raw.get("items"), list):
                entries = [e for e in raw["items"] if isinstance(e, dict)]
            else:
                for k, v in raw.items():
                    if isinstance(v, dict):
                        entries.append({"seasonSlug": v.get("seasonSlug") or v.get("slug") or k, **v})
        by_slug: dict[str, dict[str, Any]] = {}
        for item in entries:
            slug = str(item.get("seasonSlug") or item.get("slug") or "").strip().lower()
            if slug:
                by_slug[slug] = item
        _SEASON_MANIFEST_CACHE["path"] = str(manifest_path)
        _SEASON_MANIFEST_CACHE["mtime"] = mtime
        _SEASON_MANIFEST_CACHE["by_slug"] = by_slug
        return by_slug
    except Exception:
        return {}


def _extract_product_image_urls(product: dict[str, Any], preferred_variant_ids: set[str] | None = None) -> list[str]:
    """Extract ordered lookbook/garment image URLs from a catalog ProductSpuDto dict."""
    urls: list[str] = []
    seen: set[str] = set()

    def _add(val: Any) -> None:
        if isinstance(val, str):
            trimmed = val.strip()
            if trimmed and trimmed not in seen:
                seen.add(trimmed)
                urls.append(trimmed)

    variants = product.get("variants") if isinstance(product.get("variants"), list) else []
    if preferred_variant_ids:
        for var in variants:
            if not isinstance(var, dict):
                continue
            if str(var.get("id") or var.get("variantId") or "").strip() in preferred_variant_ids:
                _add(var.get("lookbookMainUrl"))
                _add(var.get("rackFrontUrl"))
                _add(var.get("tryonFlatPreviewUrl"))

    for var in variants:
        if not isinstance(var, dict):
            continue
        _add(var.get("lookbookMainUrl"))
        _add(var.get("rackFrontUrl"))
        _add(var.get("tryonFlatPreviewUrl"))

    for key in (
        "lookbookMainUrl",
        "primaryImageUrl",
        "frontWebpUrl",
        "imageUrl",
        "tryonFlatAssetUrl",
    ):
        _add(product.get(key))

    return urls


def _normalize_catalog_season_entry(raw: dict[str, Any]) -> dict[str, Any] | None:
    """Normalize a HydratedSeasonCollectionDto payload from catalog-lookbook into restyle metadata."""
    slug = str(raw.get("slug") or raw.get("seasonSlug") or raw.get("code") or "").strip().lower()
    if not slug:
        return None

    lookbook = raw.get("interactiveLookbook") if isinstance(raw.get("interactiveLookbook"), dict) else {}
    lookbook_meta = raw.get("lookbookMeta") if isinstance(raw.get("lookbookMeta"), dict) else {}

    wearable_slots: list[dict[str, Any]] = []
    for candidate_slots in (
        lookbook.get("wearableSlots"),
        raw.get("wearableSlots"),
        lookbook_meta.get("wearableSlots"),
    ):
        if isinstance(candidate_slots, list) and candidate_slots:
            wearable_slots = [s for s in candidate_slots if isinstance(s, dict)]
            break

    editorial_urls: list[str] = []
    candidate_urls: list[str] = []
    seen_urls: set[str] = set()

    def _add_url(val: Any, *, editorial: bool = False) -> None:
        if isinstance(val, str):
            trimmed = val.strip()
            if trimmed and trimmed not in seen_urls:
                seen_urls.add(trimmed)
                candidate_urls.append(trimmed)
                if editorial:
                    editorial_urls.append(trimmed)

    _add_url(lookbook.get("baseEditorialImageUrl"), editorial=True)
    _add_url(raw.get("baseEditorialImageUrl"), editorial=True)
    _add_url(raw.get("coverAssetUrl"), editorial=True)
    _add_url(raw.get("heroImageUrl"), editorial=True)
    _add_url(raw.get("ogImageUrl"), editorial=True)

    hero_products = [p for p in (raw.get("heroProducts") or []) if isinstance(p, dict)]
    for prod in hero_products:
        for img_url in _extract_product_image_urls(prod):
            _add_url(img_url)

    canonical_defaults = _CANONICAL_6_SEASONS.get(slug, {})
    return {
        "seasonSlug": slug,
        "title": str(raw.get("name") or raw.get("title") or canonical_defaults.get("title") or slug),
        "paletteHex": str(raw.get("paletteHex") or canonical_defaults.get("paletteHex") or "#EFE6D5"),
        "backdropHex": str(canonical_defaults.get("backdropHex") or "#F7F1E5"),
        "accentHex": str(canonical_defaults.get("accentHex") or "#B08A4A"),
        "defaultSheen": str(canonical_defaults.get("defaultSheen") or "silk"),
        "baseEditorialImageUrl": candidate_urls[0] if candidate_urls else None,
        "editorialImageUrls": editorial_urls,
        "candidateImageUrls": candidate_urls,
        "heroProducts": hero_products,
        "wearableSlots": wearable_slots,
        "source": "catalog-lookbook",
    }


def _extract_catalog_seasons_map(payload: Any) -> dict[str, dict[str, Any]]:
    """Parse catalog-lookbook seasons list response (ApiResponse envelope or raw list/dict)."""
    target = payload
    if isinstance(target, dict) and "data" in target and target["data"] is not None:
        target = target["data"]
    raw_items: list[dict[str, Any]] = []
    if isinstance(target, list):
        raw_items = [e for e in target if isinstance(e, dict)]
    elif isinstance(target, dict):
        if isinstance(target.get("items"), list):
            raw_items = [e for e in target["items"] if isinstance(e, dict)]
        elif isinstance(target.get("seasons"), list):
            raw_items = [e for e in target["seasons"] if isinstance(e, dict)]
        elif target.get("slug") or target.get("seasonSlug"):
            raw_items = [target]

    by_slug: dict[str, dict[str, Any]] = {}
    for item in raw_items:
        normalized = _normalize_catalog_season_entry(item)
        if normalized is not None:
            by_slug[normalized["seasonSlug"]] = normalized
    return by_slug


def _get_app_season_catalog_mem_cache(request: Request, catalog_url: str) -> dict[str, Any]:
    cache = getattr(request.app.state, "_season_catalog_mem_cache", None)
    if not isinstance(cache, dict) or cache.get("catalog_url") != catalog_url:
        cache = {
            "catalog_url": catalog_url,
            "expires_at": 0.0,
            "list_loaded": False,
            "by_slug": {},
            "missing_slugs": {},
        }
        request.app.state._season_catalog_mem_cache = cache
    return cache


async def _fetch_catalog_season_metadata(
    *,
    request: Request,
    settings: Settings,
    cache_quota: TryOnCacheQuota,
    season_slug: str,
) -> dict[str, Any] | None:
    """
    Fetch dynamic seasonal lookbook metadata from live `catalog-lookbook:4002` API
    (`/v1/catalog/seasons`, `/v1/catalog/seasons/:slug`, fallback `/v1/seasons` + matching products),
    cached in per-app memory + Redis with short TTL (60s) so repeated switches are instant.
    """
    catalog_url = (settings.catalog_service_url or "").strip().rstrip("/")
    if not catalog_url:
        return None

    now = time.monotonic()
    mem_cache = _get_app_season_catalog_mem_cache(request, catalog_url)
    if now < float(mem_cache.get("expires_at", 0.0)):
        if season_slug in mem_cache["by_slug"]:
            return mem_cache["by_slug"][season_slug]
        missing_exp = mem_cache["missing_slugs"].get(season_slug, 0.0)
        if now < float(missing_exp):
            return None

    catalog_hash = hashlib.sha256(catalog_url.encode("utf-8")).hexdigest()[:16]
    redis_list_key = f"season:catalog:list:{catalog_hash}"
    redis_slug_key = f"season:catalog:slug:{catalog_hash}:{season_slug}"

    # 1. Try Redis / cache_quota short-TTL cache before hitting network
    cached_list = await cache_quota.get_cached(redis_list_key)
    if isinstance(cached_list, dict) and isinstance(cached_list.get("bySlug"), dict):
        by_slug = {
            str(k).strip().lower(): v
            for k, v in cached_list["bySlug"].items()
            if isinstance(v, dict)
        }
        mem_cache["by_slug"] = by_slug
        mem_cache["list_loaded"] = True
        mem_cache["expires_at"] = now + _SEASON_CATALOG_CACHE_TTL_SECONDS
        if season_slug in by_slug:
            return by_slug[season_slug]

    cached_single = await cache_quota.get_cached(redis_slug_key)
    if isinstance(cached_single, dict) and cached_single.get("seasonSlug") == season_slug:
        mem_cache["by_slug"][season_slug] = cached_single
        mem_cache["expires_at"] = max(
            float(mem_cache.get("expires_at", 0.0)),
            now + _SEASON_CATALOG_CACHE_TTL_SECONDS,
        )
        return cached_single

    # 2. Fetch live from catalog-lookbook:4002
    injected_client: httpx.AsyncClient | None = getattr(
        request.app.state,
        "season_catalog_http_client",
        None,
    )

    async def _enrich_with_season_products(
        client: httpx.AsyncClient,
        entry: dict[str, Any],
    ) -> dict[str, Any]:
        if entry.get("candidateImageUrls"):
            return entry
        try:
            prod_resp = await client.get(
                f"{catalog_url}/v1/catalog/products",
                params={"season": season_slug, "pageSize": 6},
            )
            if prod_resp.status_code == 200:
                prod_payload = prod_resp.json()
                prod_data = prod_payload.get("data") if isinstance(prod_payload, dict) else prod_payload
                raw_prods = (
                    prod_data.get("items", [])
                    if isinstance(prod_data, dict)
                    else (prod_data if isinstance(prod_data, list) else [])
                )
                extra_urls: list[str] = []
                hero_prods: list[dict[str, Any]] = list(entry.get("heroProducts") or [])
                for prod in raw_prods:
                    if not isinstance(prod, dict):
                        continue
                    hero_prods.append(prod)
                    for u in _extract_product_image_urls(prod):
                        if u not in extra_urls:
                            extra_urls.append(u)
                if extra_urls:
                    entry = dict(entry)
                    entry["heroProducts"] = hero_prods
                    entry["candidateImageUrls"] = extra_urls
                    entry["baseEditorialImageUrl"] = extra_urls[0]
        except Exception:
            pass
        return entry

    async def _run_queries(client: httpx.AsyncClient) -> dict[str, Any] | None:
        list_returned_404 = False
        list_found_map: dict[str, dict[str, Any]] = {}

        # Step A: List all active seasons (caches all 6 seasons in 1 call)
        try:
            list_resp = await client.get(
                f"{catalog_url}/v1/catalog/seasons",
                params={"activeOnly": "true"},
            )
            if list_resp.status_code == 404:
                list_returned_404 = True
                list_resp = await client.get(
                    f"{catalog_url}/v1/seasons",
                    params={"activeOnly": "true"},
                )
            if list_resp.status_code == 200:
                list_found_map = _extract_catalog_seasons_map(list_resp.json())
                if list_found_map:
                    mem_cache["by_slug"] = dict(list_found_map)
                    mem_cache["list_loaded"] = True
                    mem_cache["expires_at"] = time.monotonic() + _SEASON_CATALOG_CACHE_TTL_SECONDS
                    await cache_quota.set_cached(
                        redis_list_key,
                        {"bySlug": list_found_map},
                        ttl_seconds=_SEASON_CATALOG_CACHE_TTL_SECONDS,
                    )
                    if season_slug in list_found_map:
                        enriched = await _enrich_with_season_products(
                            client, list_found_map[season_slug]
                        )
                        mem_cache["by_slug"][season_slug] = enriched
                        return enriched
        except httpx.HTTPError as exc:
            logger.warning(
                "Catalog seasons list lookup failed (%s): %s",
                catalog_url,
                exc.__class__.__name__,
            )
            return None
        except Exception as exc:
            logger.warning("Catalog seasons list parse failed: %s", exc)

        # Step B: Direct lookup by slug (supports newly added / inactive seasons or /v1/seasons/:slug mocks)
        slug_paths = (
            (f"{catalog_url}/v1/seasons/{quote(season_slug, safe='')}",)
            if list_returned_404
            else (
                f"{catalog_url}/v1/catalog/seasons/{quote(season_slug, safe='')}",
                f"{catalog_url}/v1/seasons/{quote(season_slug, safe='')}",
            )
        )
        for slug_url in slug_paths:
            try:
                resp = await client.get(slug_url)
                if resp.status_code == 200:
                    parsed_map = _extract_catalog_seasons_map(resp.json())
                    entry = parsed_map.get(season_slug) or next(iter(parsed_map.values()), None)
                    if entry is not None:
                        entry = await _enrich_with_season_products(client, entry)
                        mem_cache["by_slug"][season_slug] = entry
                        mem_cache["expires_at"] = max(
                            float(mem_cache.get("expires_at", 0.0)),
                            time.monotonic() + _SEASON_CATALOG_CACHE_TTL_SECONDS,
                        )
                        await cache_quota.set_cached(
                            redis_slug_key,
                            entry,
                            ttl_seconds=_SEASON_CATALOG_CACHE_TTL_SECONDS,
                        )
                        return entry
                elif resp.status_code == 404:
                    continue
                else:
                    break
            except httpx.HTTPError as exc:
                logger.warning(
                    "Catalog season slug lookup failed for '%s': %s",
                    season_slug,
                    exc.__class__.__name__,
                )
                return None
            except Exception:
                break

        mem_cache["missing_slugs"][season_slug] = time.monotonic() + 15.0
        return None

    if injected_client is not None:
        return await _run_queries(injected_client)
    async with httpx.AsyncClient(timeout=httpx.Timeout(2.5, connect=1.0)) as client:
        return await _run_queries(client)


def _extract_minio_bucket_and_key(
    raw_url: str,
    *,
    settings: Settings,
    minio: MinioStorageClient,
) -> tuple[str, str] | None:
    """
    If `raw_url` points to a configured MinIO public/garments bucket (`minio://` or HTTP origin),
    return `(bucket, object_key)`; otherwise return `None`. Blocks private buckets strictly.
    """
    cleaned = (raw_url or "").strip()
    if not cleaned:
        return None

    allowed_buckets = {
        minio.public_bucket.lower(),
        minio.garments_bucket.lower(),
    }
    lower = cleaned.lower()

    if lower.startswith("minio://"):
        OutboundUrlAndSsrfGuard.validate_minio_garment_uri(
            cleaned,
            allowed_buckets=allowed_buckets,
            private_bucket=minio.private_bucket,
        )
        without_scheme = cleaned[len("minio://") :]
        parts = without_scheme.split("/", 1)
        if len(parts) == 2 and parts[0] and parts[1]:
            return parts[0], parts[1].lstrip("/")
        return None

    if not lower.startswith(("http://", "https://")):
        return None

    try:
        _, scheme, host, port = _normalize_origin(cleaned)
    except ValueError:
        return None

    minio_origins: set[tuple[str, str, int]] = set()
    for endpoint_candidate in (
        minio.endpoint_url,
        settings.minio_endpoint_url,
        settings.minio_public_url or "",
    ):
        if not endpoint_candidate or not endpoint_candidate.strip():
            continue
        try:
            _, m_scheme, m_host, m_port = _normalize_origin(endpoint_candidate)
            minio_origins.add((m_scheme, m_host, m_port))
            if m_host in ("127.0.0.1", "localhost"):
                minio_origins.add((m_scheme, "127.0.0.1", m_port))
                minio_origins.add((m_scheme, "localhost", m_port))
        except ValueError:
            continue

    if (scheme, host, port) not in minio_origins:
        return None

    parsed = urlparse(cleaned)
    path_parts = [p for p in unquote(parsed.path or "").lstrip("/").split("/") if p]
    if len(path_parts) < 2:
        return None
    bucket = path_parts[0]
    if bucket.lower() not in allowed_buckets or bucket.lower() == minio.private_bucket.lower():
        raise SsrfUrlBlockedError(
            f"Blocked disallowed MinIO bucket '{bucket}' in seasonal lookbook asset URL.",
            details={"url": cleaned, "bucket": bucket},
        )
    key = "/".join(path_parts[1:])
    return bucket, key


async def _load_season_asset_bytes(
    raw_url: str,
    *,
    lookbook_dir: Path,
    settings: Settings,
    minio: MinioStorageClient,
    http_client: httpx.AsyncClient | None = None,
) -> bytes | None:
    """
    Safely load seasonal lookbook image or mask bytes from:
      1. Relative storefront public / lookbook_dir asset path (path-traversal safe)
      2. Configured MinIO public/garments bucket (SDK first, then HTTP safe_fetch_bytes)
      3. Validated public HTTPS URL via OutboundUrlAndSsrfGuard.safe_fetch_bytes
    Never leaks private buckets or allows SSRF.
    """
    cleaned = (raw_url or "").strip()
    if not cleaned:
        return None

    # 1. Relative local asset inside apps/storefront/public or seasons-lookbook
    if not cleaned.lower().startswith(("http://", "https://", "minio://", "data:")):
        local_path = _active_resolve_lookbook_asset_path(lookbook_dir, cleaned)
        if local_path is not None and local_path.is_file():
            try:
                return await asyncio.to_thread(local_path.read_bytes)
            except OSError:
                return None
        return None

    # 2. Inline data:image/... base64 (sanitized)
    if cleaned.lower().startswith("data:image/"):
        try:
            _, b64_part = cleaned.split(",", 1)
            decoded = base64.b64decode(b64_part, validate=False)
            return decoded if 0 < len(decoded) <= MAX_UPLOAD_BYTES else None
        except Exception:
            return None

    # 3. Configured MinIO public/garments URL (SDK first, then safe HTTP fallback)
    try:
        minio_ref = _extract_minio_bucket_and_key(cleaned, settings=settings, minio=minio)
    except Exception:
        return None

    if minio_ref is not None:
        bucket, key = minio_ref
        try:
            sdk_bytes = await minio.get_object_bytes(bucket=bucket, key=key)
            if sdk_bytes:
                return sdk_bytes
        except Exception:
            pass
        if cleaned.lower().startswith("minio://"):
            return None

    # 4. Outbound HTTP(S) fetch strictly guarded by Anti-SSRF & public/garments bucket allowlist
    try:
        minio_origin_hint = settings.minio_endpoint_url or minio.endpoint_url
        OutboundUrlAndSsrfGuard.validate_garment_source_url(
            cleaned,
            minio_endpoint_url=minio_origin_hint,
            allowed_minio_buckets=(minio.public_bucket, minio.garments_bucket),
            private_bucket=minio.private_bucket,
        )
        return await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
            cleaned,
            allow_configured_minio=True,
            minio_endpoint_url=minio_origin_hint,
            allowed_minio_buckets=(minio.public_bucket, minio.garments_bucket),
            private_bucket=minio.private_bucket,
            max_bytes=MAX_UPLOAD_BYTES,
            timeout_seconds=4.0,
            client=http_client,
        )
    except Exception:
        return None


def _decode_bgr_bytes(raw_bytes: bytes | None) -> np.ndarray | None:
    if not raw_bytes:
        return None
    try:
        MagicBytesAndPillowSanitizer.check_header_dimensions(raw_bytes)
    except Exception:
        return None
    try:
        arr = np.frombuffer(raw_bytes, dtype=np.uint8)
        decoded = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if decoded is not None and decoded.size > 0:
            return decoded
    except Exception:
        pass
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            rgb = np.asarray(img.convert("RGB"), dtype=np.uint8)
            return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    except Exception:
        return None


def _decode_alpha_mask_bytes(raw_bytes: bytes | None) -> np.ndarray | None:
    if not raw_bytes:
        return None
    try:
        MagicBytesAndPillowSanitizer.check_header_dimensions(raw_bytes)
        arr = np.frombuffer(raw_bytes, dtype=np.uint8)
        mask_img = cv2.imdecode(arr, cv2.IMREAD_UNCHANGED)
        if mask_img is None or mask_img.size == 0:
            return None
        if mask_img.ndim == 3 and mask_img.shape[2] == 4:
            return mask_img[:, :, 3].astype(np.float32) / 255.0
        if mask_img.ndim == 3:
            return cv2.cvtColor(mask_img, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
        return mask_img.astype(np.float32) / 255.0
    except Exception:
        return None


def _synthesize_editorial_season_canvas_bgr(
    *,
    season_meta: dict[str, Any],
    selections: list[SeasonRestyleSelectionBody],
) -> np.ndarray:
    """
    Generate a deterministic 960x1200 Quiet Luxury editorial lookbook canvas (0₫, <25ms)
    with realistic vertical drape shading so photometric CIE-LAB slot recoloring works
    even when neither local disk assets nor live MinIO lookbooks are mounted yet.
    """
    h, w = _SEASON_LOOKBOOK_H, _SEASON_LOOKBOOK_W
    bg_r, bg_g, bg_b = _parse_hex_rgb(str(season_meta.get("backdropHex") or "#F7F1E5"))
    pal_r, pal_g, pal_b = _parse_hex_rgb(str(season_meta.get("paletteHex") or "#EFE6D5"))
    acc_r, acc_g, acc_b = _parse_hex_rgb(str(season_meta.get("accentHex") or "#B08A4A"))

    # Warm vertical editorial studio gradient + subtle radial spotlight vignette
    y_norm = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    x_norm = np.linspace(-1.0, 1.0, w, dtype=np.float32)[None, :]
    vignette = np.clip(1.0 - 0.16 * (x_norm**2 + (y_norm - 0.42) ** 2), 0.78, 1.04)

    bg_top = np.array([bg_b, bg_g, bg_r], dtype=np.float32)
    bg_bot = np.clip(bg_top * 0.88 + np.array([pal_b, pal_g, pal_r], dtype=np.float32) * 0.12, 0, 255)
    canvas = (bg_top[None, None, :] * (1.0 - y_norm[:, :, None]) + bg_bot[None, None, :] * y_norm[:, :, None]) * vignette[:, :, None]
    canvas_u8 = np.clip(canvas, 0, 255).astype(np.uint8)

    # Subtle golden editorial gallery border
    cv2.rectangle(canvas_u8, (36, 36), (w - 36, h - 36), (acc_b, acc_g, acc_r), 2)

    # Stylized draped garment silhouette in center with realistic fabric folds
    garment_color_hex = selections[0].color_hex if selections else str(season_meta.get("paletteHex") or "#EFE6D5")
    gr, gg, gb = _parse_hex_rgb(garment_color_hex)

    silhouette_mask = np.zeros((h, w), dtype=np.uint8)
    # Upper bodice / shoulders
    pts_upper = np.array(
        [
            [int(w * 0.34), int(h * 0.21)],
            [int(w * 0.66), int(h * 0.21)],
            [int(w * 0.74), int(h * 0.36)],
            [int(w * 0.64), int(h * 0.54)],
            [int(w * 0.36), int(h * 0.54)],
            [int(w * 0.26), int(h * 0.36)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(silhouette_mask, [pts_upper], 255)
    # Flowing lower drape / skirt / trousers
    pts_lower = np.array(
        [
            [int(w * 0.36), int(h * 0.52)],
            [int(w * 0.64), int(h * 0.52)],
            [int(w * 0.72), int(h * 0.89)],
            [int(w * 0.28), int(h * 0.89)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(silhouette_mask, [pts_lower], 255)
    silhouette_alpha = cv2.GaussianBlur(silhouette_mask, (15, 15), 0).astype(np.float32) / 255.0

    # Vertical fold modulation (gives real luminance span for CIE-LAB specular sheen)
    fold_wave = 0.88 + 0.14 * np.sin(x_norm * 13.5 + y_norm * 2.2) + 0.08 * np.cos(x_norm * 5.0)
    garment_layer = np.zeros((h, w, 3), dtype=np.float32)
    garment_layer[:, :, 0] = np.clip(gb * fold_wave, 6, 250)
    garment_layer[:, :, 1] = np.clip(gg * fold_wave, 6, 250)
    garment_layer[:, :, 2] = np.clip(gr * fold_wave, 6, 250)

    blended = (
        canvas_u8.astype(np.float32) * (1.0 - silhouette_alpha[:, :, None])
        + garment_layer * silhouette_alpha[:, :, None]
    )
    return np.clip(blended, 0, 255).astype(np.uint8)


def _build_fallback_slot_alpha_mask(slot_key: str) -> np.ndarray:
    """Create a feathered anatomical garment zone mask when explicit slot mask PNGs are absent."""
    h, w = _SEASON_LOOKBOOK_H, _SEASON_LOOKBOOK_W
    mask = np.zeros((h, w), dtype=np.uint8)
    if slot_key == "TOP":
        cv2.ellipse(mask, (w // 2, int(h * 0.38)), (int(w * 0.20), int(h * 0.16)), 0, 0, 360, 220, -1)
    elif slot_key == "BOTTOM":
        cv2.ellipse(mask, (w // 2, int(h * 0.70)), (int(w * 0.21), int(h * 0.20)), 0, 0, 360, 220, -1)
    elif slot_key == "ONE_PIECE":
        cv2.ellipse(mask, (w // 2, int(h * 0.55)), (int(w * 0.22), int(h * 0.33)), 0, 0, 360, 225, -1)
    elif slot_key == "OUTERWEAR":
        cv2.ellipse(mask, (w // 2, int(h * 0.48)), (int(w * 0.25), int(h * 0.26)), 0, 0, 360, 215, -1)
    else:  # ACCESSORY
        cv2.ellipse(mask, (int(w * 0.62), int(h * 0.58)), (int(w * 0.09), int(h * 0.08)), 0, 0, 360, 200, -1)
    feathered = cv2.GaussianBlur(mask, (45, 45), 0).astype(np.float32) / 255.0
    return np.clip(feathered, 0.0, 1.0)


def _parse_hex_rgb(hex_color: str) -> tuple[int, int, int]:
    cleaned = hex_color.strip().lstrip("#")
    if len(cleaned) == 3:
        cleaned = "".join(ch * 2 for ch in cleaned)
    if len(cleaned) != 6:
        return (23, 22, 21)
    try:
        return (
            int(cleaned[0:2], 16),
            int(cleaned[2:4], 16),
            int(cleaned[4:6], 16),
        )
    except ValueError:
        return (23, 22, 21)


def _resolve_slot_mask_and_profile(
    *,
    lookbook_dir: Path,
    season_slug: str,
    slot_key: str,
    explicit_sheen: str | None,
    manifest_season: dict[str, Any] | None,
) -> tuple[Path | None, dict[str, Any]]:
    slot_lower = slot_key.lower()
    default_sheen = explicit_sheen or _SLOT_DEFAULT_SHEEN.get(slot_key, "silk")
    profile = dict(_DEFAULT_OPTICAL_PROFILES.get(default_sheen, _DEFAULT_OPTICAL_PROFILES["silk"]))
    mask_path: Path | None = None

    if manifest_season and isinstance(manifest_season.get("wearableSlots"), list):
        for slot in manifest_season["wearableSlots"]:
            if not isinstance(slot, dict):
                continue
            if str(slot.get("slotKey") or "").upper() != slot_key:
                continue
            raw_profile = slot.get("materialOpticalProfile")
            if isinstance(raw_profile, dict):
                if not explicit_sheen and raw_profile.get("sheen") in _DEFAULT_OPTICAL_PROFILES:
                    profile["sheen"] = str(raw_profile["sheen"])
                if isinstance(raw_profile.get("specularIntensity"), (int, float)):
                    profile["specularIntensity"] = float(raw_profile["specularIntensity"])
                if isinstance(raw_profile.get("shadowDepth"), (int, float)):
                    profile["shadowDepth"] = float(raw_profile["shadowDepth"])
            raw_mask = str(slot.get("garmentRegionMask") or "").strip()
            if raw_mask:
                resolved_mask = _active_resolve_lookbook_asset_path(lookbook_dir, raw_mask)
                if resolved_mask is not None:
                    mask_path = resolved_mask
            break

    if mask_path is None:
        slot_dash = slot_lower.replace("_", "-")
        for candidate in (
            lookbook_dir / "masks" / f"{season_slug}-mask-{slot_lower}.png",
            lookbook_dir / "masks" / f"{season_slug}-mask-{slot_dash}.png",
            lookbook_dir / "masks" / f"{season_slug}-mask-{slot_lower}.webp",
            lookbook_dir / season_slug / f"mask-{slot_lower}.png",
            lookbook_dir / season_slug / f"mask-{slot_dash}.png",
            lookbook_dir / season_slug / f"mask-{slot_lower}.webp",
        ):
            if candidate.is_file():
                mask_path = candidate
                break

    return mask_path, profile


def _apply_photometric_slot_recolor(
    working_bgr: np.ndarray,
    orig_lab: np.ndarray,
    mask_alpha: np.ndarray,
    *,
    color_hex: str,
    profile: dict[str, Any],
) -> np.ndarray:
    """Photometric CIE-LAB luminance + specular sheen + ambient context relighting."""
    active = mask_alpha > 0.04
    if not np.any(active):
        return working_bgr

    core = mask_alpha > 0.5
    if int(np.count_nonzero(core)) < 32:
        core = active

    tr, tg, tb = _parse_hex_rgb(color_hex)
    target_lab = cv2.cvtColor(np.uint8([[[tb, tg, tr]]]), cv2.COLOR_BGR2LAB)[0, 0].astype(
        np.float32
    )
    t_l, t_a, t_b = float(target_lab[0]), float(target_lab[1]), float(target_lab[2])

    sheen = str(profile.get("sheen") or "silk")
    specular = float(np.clip(profile.get("specularIntensity", 0.4), 0.0, 1.0))
    shadow_depth = float(np.clip(profile.get("shadowDepth", 0.34), 0.0, 1.0))

    l_orig = orig_lab[:, :, 0]
    a_orig = orig_lab[:, :, 1]
    b_orig = orig_lab[:, :, 2]

    # 1. Intrinsic shading & fold map relative to fabric median luminance
    l_p10, l_med, l_p92 = np.percentile(l_orig[core], [10, 50, 92])
    l_span = max(18.0, float(l_p92 - l_p10))
    rel = np.clip((l_orig - float(l_med)) / l_span, -1.65, 1.65)

    # 2. Material optical luminance + specular sheen response
    if t_l < 95.0:
        dark_factor = max(0.0, (95.0 - t_l) / 95.0)
        fold_amp = 24.0 + 18.0 * (1.0 - dark_factor) + 12.0 * shadow_depth
        ridge = np.power(np.clip((rel - 0.14) / 0.86, 0.0, 1.0), 1.6)
        sheen_gain = 46.0 if sheen == "silk" else (54.0 if sheen == "leather" else 18.0)
        sheen_lift = ridge * specular * sheen_gain
        chroma_atten = 1.0 - 0.34 * ridge * specular
    else:
        fold_amp = 38.0 + 16.0 * shadow_depth
        ridge = np.power(np.clip((rel - 0.22) / 0.78, 0.0, 1.0), 1.75)
        sheen_gain = 24.0 if sheen == "silk" else (28.0 if sheen == "leather" else 10.0)
        sheen_lift = ridge * specular * sheen_gain
        chroma_atten = 1.0 - 0.18 * ridge * specular

    # Preserve weave micro-texture for tweed & linen
    micro_detail = np.zeros_like(l_orig)
    if sheen in ("tweed", "linen"):
        blurred_l = cv2.GaussianBlur(l_orig, (7, 7), 0)
        micro_weight = 0.52 if sheen == "tweed" else 0.32
        micro_detail = (l_orig - blurred_l) * micro_weight

    l_new = np.clip(t_l + rel * fold_amp + sheen_lift + micro_detail, 4.0, 252.0)

    # 3. Context ambient relighting (7% chromatic bleed from surrounding scene light)
    mask_u8 = (mask_alpha > 0.12).astype(np.uint8)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
    ring = (cv2.dilate(mask_u8, kernel, iterations=1) > 0) & (mask_u8 == 0)
    if int(np.count_nonzero(ring)) >= 32:
        amb_a = float(np.median(a_orig[ring]))
        amb_b = float(np.median(b_orig[ring]))
    else:
        amb_a = 128.0
        amb_b = 131.0

    ambient_weight = 0.07
    a_new = np.clip(
        128.0 + (t_a - 128.0) * chroma_atten * (1.0 - ambient_weight) + (amb_a - 128.0) * ambient_weight,
        1.0,
        254.0,
    )
    b_new = np.clip(
        128.0 + (t_b - 128.0) * chroma_atten * (1.0 - ambient_weight) + (amb_b - 128.0) * ambient_weight,
        1.0,
        254.0,
    )

    # 4. Soft contact edge ambient occlusion (subtle 3% shadow along feathered boundary)
    edge_band = np.clip(1.0 - np.abs(mask_alpha - 0.5) * 2.0, 0.0, 1.0)
    l_new = np.clip(l_new * (1.0 - 0.03 * edge_band), 4.0, 252.0)

    recolored_lab = np.stack([l_new, a_new, b_new], axis=-1).astype(np.uint8)
    recolored_bgr = cv2.cvtColor(recolored_lab, cv2.COLOR_LAB2BGR).astype(np.float32)

    alpha_3 = mask_alpha[:, :, None]
    return working_bgr * (1.0 - alpha_3) + recolored_bgr * alpha_3


def _render_season_restyle_sync(
    *,
    season_slug: str,
    selections: list[SeasonRestyleSelectionBody],
    base_bgr: np.ndarray | None = None,
    season_meta: dict[str, Any] | None = None,
    slot_mask_bytes: dict[str, bytes] | None = None,
) -> bytes:
    lookbook_dir = _active_resolve_seasons_lookbook_dir()
    manifest_season = season_meta
    if manifest_season is None:
        manifest_map = _load_seasons_manifest_map()
        manifest_season = manifest_map.get(season_slug)

    resolved_base_raw = base_bgr
    if resolved_base_raw is None:
        base_path: Path | None = None
        if manifest_season and isinstance(manifest_season.get("baseEditorialImageUrl"), str):
            base_path = _active_resolve_lookbook_asset_path(
                lookbook_dir,
                str(manifest_season["baseEditorialImageUrl"]),
            )

        if base_path is None:
            for candidate in (
                lookbook_dir / "lookbooks" / f"{season_slug}-base.webp",
                lookbook_dir / season_slug / "base.webp",
            ):
                if candidate.is_file():
                    base_path = candidate
                    break

        if base_path is not None and base_path.is_file():
            resolved_base_raw = cv2.imread(str(base_path), cv2.IMREAD_COLOR)
            if resolved_base_raw is None or resolved_base_raw.size == 0:
                raise ValueError(f"Failed to decode base editorial image '{base_path}'")
        elif manifest_season is not None:
            resolved_base_raw = _synthesize_editorial_season_canvas_bgr(
                season_meta=manifest_season,
                selections=selections,
            )
        else:
            raise FileNotFoundError(f"Base editorial image not found for season '{season_slug}'")

    if (
        resolved_base_raw.shape[1] != _SEASON_LOOKBOOK_W
        or resolved_base_raw.shape[0] != _SEASON_LOOKBOOK_H
    ):
        base_bgr_sized = cv2.resize(
            resolved_base_raw,
            (_SEASON_LOOKBOOK_W, _SEASON_LOOKBOOK_H),
            interpolation=cv2.INTER_LANCZOS4,
        )
    else:
        base_bgr_sized = resolved_base_raw

    orig_lab = cv2.cvtColor(base_bgr_sized, cv2.COLOR_BGR2LAB).astype(np.float32)
    working_bgr = base_bgr_sized.astype(np.float32)
    remote_masks = slot_mask_bytes or {}

    for sel in selections:
        mask_path, profile = _resolve_slot_mask_and_profile(
            lookbook_dir=lookbook_dir,
            season_slug=season_slug,
            slot_key=sel.slot_key,
            explicit_sheen=sel.sheen,
            manifest_season=manifest_season,
        )
        alpha: np.ndarray | None = None
        if sel.slot_key in remote_masks:
            alpha = _decode_alpha_mask_bytes(remote_masks[sel.slot_key])

        if alpha is None and mask_path is not None:
            mask_img = cv2.imread(str(mask_path), cv2.IMREAD_UNCHANGED)
            if mask_img is not None and mask_img.size > 0:
                if mask_img.ndim == 3 and mask_img.shape[2] == 4:
                    alpha = mask_img[:, :, 3].astype(np.float32) / 255.0
                elif mask_img.ndim == 3:
                    alpha = cv2.cvtColor(mask_img, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
                else:
                    alpha = mask_img.astype(np.float32) / 255.0

        if alpha is None:
            alpha = _build_fallback_slot_alpha_mask(sel.slot_key)

        if alpha.shape[1] != _SEASON_LOOKBOOK_W or alpha.shape[0] != _SEASON_LOOKBOOK_H:
            alpha = cv2.resize(
                alpha,
                (_SEASON_LOOKBOOK_W, _SEASON_LOOKBOOK_H),
                interpolation=cv2.INTER_LINEAR,
            )

        alpha = np.clip(alpha, 0.0, 1.0)
        working_bgr = _apply_photometric_slot_recolor(
            working_bgr,
            orig_lab,
            alpha,
            color_hex=sel.color_hex,
            profile=profile,
        )

    out_u8 = np.clip(working_bgr, 0, 255).astype(np.uint8)
    ok, encoded = cv2.imencode(
        ".webp",
        out_u8,
        [int(cv2.IMWRITE_WEBP_QUALITY), 88],
    )
    if not ok:
        raise RuntimeError("Failed to encode seasonal restyle WebP output")
    return encoded.tobytes()


async def _resolve_season_restyle_inputs(
    *,
    request: Request,
    settings: Settings,
    minio: MinioStorageClient,
    cache_quota: TryOnCacheQuota,
    season_slug: str,
    selections: list[SeasonRestyleSelectionBody],
) -> tuple[np.ndarray, dict[str, Any], dict[str, bytes], str]:
    """
    Resolve seasonal lookbook base image & metadata in deterministic 3-tier priority order:
      1. Local `apps/storefront/public/seasons-lookbook/manifest.json` (or local lookbook files) if present.
      2. Live `catalog-lookbook:4002` API (`/v1/catalog/seasons` / `:slug` + hero products & MinIO `atelier-public` URLs).
      3. Built-in canonical 6-season fallback metadata (local studio editorial assets -> deterministic canvas).
    Raises `FileNotFoundError` ONLY for truly unknown seasons not in manifest, catalog-lookbook, or canonical 6 seasons.
    """
    lookbook_dir = _active_resolve_seasons_lookbook_dir()
    injected_client: httpx.AsyncClient | None = getattr(
        request.app.state,
        "season_catalog_http_client",
        None,
    )

    # ------------------------------------------------------------------
    # Priority 1: Local manifest.json / seasons-lookbook override
    # ------------------------------------------------------------------
    manifest_map = _load_seasons_manifest_map()
    manifest_season = manifest_map.get(season_slug)
    local_base_candidates: list[Path] = []
    if manifest_season and isinstance(manifest_season.get("baseEditorialImageUrl"), str):
        resolved_manifest_base = _active_resolve_lookbook_asset_path(
            lookbook_dir,
            str(manifest_season["baseEditorialImageUrl"]),
        )
        if resolved_manifest_base is not None:
            local_base_candidates.append(resolved_manifest_base)
    local_base_candidates.extend(
        [
            lookbook_dir / "lookbooks" / f"{season_slug}-base.webp",
            lookbook_dir / season_slug / "base.webp",
        ]
    )
    for local_path in local_base_candidates:
        if local_path.is_file():
            raw_bytes = await asyncio.to_thread(local_path.read_bytes)
            decoded = _decode_bgr_bytes(raw_bytes)
            if decoded is not None:
                return decoded, (manifest_season or {"seasonSlug": season_slug}), {}, "local-manifest"

    # ------------------------------------------------------------------
    # Priority 2: Live catalog-lookbook:4002 API (cached in memory + Redis)
    # ------------------------------------------------------------------
    catalog_season = await _fetch_catalog_season_metadata(
        request=request,
        settings=settings,
        cache_quota=cache_quota,
        season_slug=season_slug,
    )
    if catalog_season is not None:
        preferred_product_ids = {sel.product_id.strip() for sel in selections if sel.product_id}
        preferred_variant_ids = {sel.variant_id.strip() for sel in selections if sel.variant_id}

        ordered_urls: list[str] = []
        seen_urls: set[str] = set()

        def _append_url(u: Any) -> None:
            if isinstance(u, str):
                trimmed = u.strip()
                if trimmed and trimmed not in seen_urls:
                    seen_urls.add(trimmed)
                    ordered_urls.append(trimmed)

        # 1. Explicit season editorial cover/lookbook URLs first
        for u in catalog_season.get("editorialImageUrls") or []:
            _append_url(u)

        # 2. Matching selected hero products/variants next (when season has no dedicated cover yet)
        for prod in catalog_season.get("heroProducts") or []:
            if not isinstance(prod, dict):
                continue
            pid = str(prod.get("id") or prod.get("slug") or "").strip()
            if pid in preferred_product_ids:
                for u in _extract_product_image_urls(prod, preferred_variant_ids):
                    _append_url(u)

        # 3. Remaining catalog candidate URLs
        _append_url(catalog_season.get("baseEditorialImageUrl"))
        for u in catalog_season.get("candidateImageUrls") or []:
            _append_url(u)

        # Fetch optional remote slot masks declared by catalog interactiveLookbook
        slot_masks: dict[str, bytes] = {}
        for slot in catalog_season.get("wearableSlots") or []:
            if not isinstance(slot, dict):
                continue
            slot_key = str(slot.get("slotKey") or "").strip().upper()
            raw_mask_url = str(slot.get("garmentRegionMask") or "").strip()
            if slot_key and raw_mask_url:
                mask_bytes = await _load_season_asset_bytes(
                    raw_mask_url,
                    lookbook_dir=lookbook_dir,
                    settings=settings,
                    minio=minio,
                    http_client=injected_client,
                )
                if mask_bytes:
                    slot_masks[slot_key] = mask_bytes

        for candidate_url in ordered_urls:
            img_bytes = await _load_season_asset_bytes(
                candidate_url,
                lookbook_dir=lookbook_dir,
                settings=settings,
                minio=minio,
                http_client=injected_client,
            )
            decoded = _decode_bgr_bytes(img_bytes)
            if decoded is not None:
                return decoded, catalog_season, slot_masks, "catalog-lookbook"

        # Catalog knows this season (including custom admin-created seasons) but has no fetchable image yet:
        # gracefully resolve local editorial studio asset or synthesize a deterministic editorial canvas.
        canonical_meta = _CANONICAL_6_SEASONS.get(season_slug)
        if canonical_meta is not None:
            for rel_asset in canonical_meta.get("fallbackLocalAssets") or ():
                local_asset = _active_resolve_lookbook_asset_path(lookbook_dir, str(rel_asset))
                if local_asset is not None and local_asset.is_file():
                    decoded = _decode_bgr_bytes(await asyncio.to_thread(local_asset.read_bytes))
                    if decoded is not None:
                        return decoded, catalog_season, slot_masks, "catalog-editorial-fallback"

        synth_bgr = await asyncio.to_thread(
            _synthesize_editorial_season_canvas_bgr,
            season_meta=catalog_season,
            selections=selections,
        )
        return synth_bgr, catalog_season, slot_masks, "catalog-editorial-fallback"

    # ------------------------------------------------------------------
    # Priority 3: Built-in canonical 6-season fallback metadata
    # ------------------------------------------------------------------
    canonical_meta = _CANONICAL_6_SEASONS.get(season_slug)
    if canonical_meta is None:
        raise FileNotFoundError(f"Season lookbook '{season_slug}' not found.")

    fallback_meta = dict(canonical_meta)
    fallback_meta["source"] = "canonical-fallback"

    for rel_asset in canonical_meta.get("fallbackLocalAssets") or ():
        local_asset = _active_resolve_lookbook_asset_path(lookbook_dir, str(rel_asset))
        if local_asset is not None and local_asset.is_file():
            decoded = _decode_bgr_bytes(await asyncio.to_thread(local_asset.read_bytes))
            if decoded is not None:
                return decoded, fallback_meta, {}, "canonical-fallback"

    synth_bgr = await asyncio.to_thread(
        _synthesize_editorial_season_canvas_bgr,
        season_meta=fallback_meta,
        selections=selections,
    )
    return synth_bgr, fallback_meta, {}, "canonical-fallback"


