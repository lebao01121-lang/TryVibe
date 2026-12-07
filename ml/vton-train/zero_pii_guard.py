#!/usr/bin/env python3
"""
TryVibe Fashion Atelier — Automated Zero-PII Gate for VTON Training & Evaluation.

CRITICAL INVARIANT:
  Customer try-on uploads (`atelier-private-tryon`, `temp_user_images`, private buckets,
  or any user PII metadata) MUST NEVER enter any dataset, training manifest, checkpoint,
  or evaluation run.

Allowed data sources ONLY:
  - Public TryVibe catalog/lookbook assets:
      * `atelier-public` (including `.local-minio/atelier-public/seed`)
      * `atelier-garments` (including `.local-minio/atelier-garments/seed`)
      * `apps/storefront/public/images/seasons-vitrine`
      * `apps/storefront/public/images/tryon-models`
      * `infra/seeds/assets` / `infra/seeds/real-assets-cache`
  - Curated Zero-PII drop-in pairs:
      * `.project-data/vton-train/custom-pairs`
  - Public academic fashion benchmarks:
      * `VITON-HD`
      * `DressCode`
  - Synthetic dry-run test fixtures inside `.project-data/vton-train/`

Exit codes (when invoked as CLI):
  - 0: Zero-PII Gate PASSED
  - 2: Zero-PII Violation DETECTED (aborts pipeline immediately)
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_VTON_TRAIN_ROOT = REPO_ROOT / ".project-data" / "vton-train"

# Forbidden bucket names, folder fragments, and private try-on storage markers
FORBIDDEN_BUCKET_AND_PATH_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("forbidden_bucket_private_tryon", re.compile(r"atelier[-_]?private[-_]?tryon", re.IGNORECASE)),
    ("forbidden_dir_temp_user_images", re.compile(r"temp[-_]?user[-_]?images", re.IGNORECASE)),
    ("forbidden_customer_tryon_upload", re.compile(r"(customer|user)[-_]?(tryon|selfie|body)[-_]?uploads?", re.IGNORECASE)),
    ("forbidden_private_tryon_path", re.compile(r"(?:^|[\\/])private[-_]?tryon(?:[\\/]|$)", re.IGNORECASE)),
    ("forbidden_pii_export_dir", re.compile(r"(?:^|[\\/])(pii[-_]?raw|customer[-_]?photos|user[-_]?selfies)(?:[\\/]|$)", re.IGNORECASE)),
]

# Forbidden metadata keys that indicate customer identity / PII leakage
FORBIDDEN_METADATA_KEYS: frozenset[str] = frozenset(
    {
        "customer_id",
        "customerid",
        "user_id",
        "userid",
        "email",
        "user_email",
        "customer_email",
        "phone",
        "phone_number",
        "mobile",
        "full_name",
        "customer_name",
        "shipping_address",
        "home_address",
        "ip_address",
        "national_id",
        "cccd",
        "cmnd",
        "passport",
        "auth_token",
        "access_token",
        "refresh_token",
        "password",
        "cookie",
        "session_id",
    }
)

# Forbidden textual PII / secret token patterns in manifests, filenames, or JSONL records
FORBIDDEN_CONTENT_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("email_address", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("vn_phone_number", re.compile(r"(?<![A-Za-z0-9])(?:\+84|84|0)(?:3|5|7|8|9)\d{8}(?![A-Za-z0-9])")),
    ("bearer_or_jwt_token", re.compile(r"\b(?:Bearer\s+[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b")),
    ("api_secret_token", re.compile(r"\b(?:hf_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,})\b")),
]

# Allowed public source tags (documented allowlist)
ALLOWED_PUBLIC_SOURCES: tuple[str, ...] = (
    "atelier-public",
    "atelier-garments",
    "minio-catalog",
    "custom-curated",
    "seasons-vitrine",
    "tryon-models",
    "seeds-catalog",
    "viton-hd",
    "dresscode",
    "synthetic-dry-run",
)

SHANNON_ENTROPY_THRESHOLD = 4.6
TOKEN_CANDIDATE_RE = re.compile(r"[A-Za-z0-9+/=_-]{36,}")
HEX_SHA256_RE = re.compile(r"^[0-9a-fA-F]{32,64}$")


class ZeroPIIViolationError(RuntimeError):
    """Raised immediately whenever any forbidden bucket, path, or PII pattern is detected."""


def shannon_entropy(text: str) -> float:
    """Compute Shannon entropy in bits per character."""
    if not text:
        return 0.0
    counts = Counter(text)
    length = len(text)
    return -sum((c / length) * math.log2(c / length) for c in counts.values())


def _check_string_for_violations(
    value: str,
    context: str,
    check_entropy: bool = False,
    is_hash_field: bool = False,
) -> list[str]:
    violations: list[str] = []
    for label, pattern in FORBIDDEN_BUCKET_AND_PATH_PATTERNS:
        if pattern.search(value):
            violations.append(f"[{label}] forbidden source/path pattern matched in {context}: {value!r}")

    if not (is_hash_field and HEX_SHA256_RE.match(value)):
        for label, pattern in FORBIDDEN_CONTENT_PATTERNS:
            if pattern.search(value):
                violations.append(f"[{label}] potential PII/secret matched in {context}")

    if check_entropy:
        for candidate in TOKEN_CANDIDATE_RE.findall(value):
            # Ignore legitimate SHA-256 / MD5 hex hashes and file paths
            if HEX_SHA256_RE.match(candidate):
                continue
            if "/" in candidate or "\\" in candidate or candidate.endswith((".webp", ".png", ".jpg", ".jpeg", ".safetensors", ".onnx")):
                continue
            if shannon_entropy(candidate) >= SHANNON_ENTROPY_THRESHOLD:
                violations.append(f"[high_entropy_secret] suspicious secret-like token in {context}")
                break

    return violations


def assert_path_zero_pii(path: Path | str, context: str = "input_path") -> None:
    """Abort with ZeroPIIViolationError if a path references any forbidden private bucket or PII directory."""
    raw = str(path)
    resolved_str = str(Path(raw).resolve()) if raw else ""
    violations = _check_string_for_violations(raw, context=context, check_entropy=False)
    if resolved_str and resolved_str != raw:
        violations.extend(_check_string_for_violations(resolved_str, context=f"{context}(resolved)", check_entropy=False))
    if violations:
        raise ZeroPIIViolationError(
            "ZERO-PII GATE BLOCKED PIPELINE:\n  - " + "\n  - ".join(violations)
        )


def assert_record_zero_pii(record: Any, context: str = "record") -> None:
    """Recursively validate a JSON/dict metadata record against forbidden buckets, keys, and PII."""
    violations: list[str] = []

    def _walk(obj: Any, trail: str) -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                key_str = str(k)
                if key_str.lower() in FORBIDDEN_METADATA_KEYS:
                    violations.append(f"[forbidden_key] PII key {key_str!r} found at {trail}")
                violations.extend(_check_string_for_violations(key_str, context=f"{trail}.<key>", check_entropy=False))
                _walk(v, f"{trail}.{key_str}")
        elif isinstance(obj, (list, tuple)):
            for idx, item in enumerate(obj):
                _walk(item, f"{trail}[{idx}]")
        elif isinstance(obj, str):
            # Skip entropy/phone false-positives on dedicated hex hash fields
            is_hash_field = any(h in trail.lower() for h in ("sha256", "hash", "digest", "checksum"))
            violations.extend(
                _check_string_for_violations(
                    obj,
                    context=trail,
                    check_entropy=not is_hash_field,
                    is_hash_field=is_hash_field,
                )
            )

    _walk(record, context)
    if violations:
        raise ZeroPIIViolationError(
            "ZERO-PII GATE BLOCKED METADATA RECORD:\n  - " + "\n  - ".join(violations[:10])
        )


def scan_jsonl_zero_pii(jsonl_path: Path) -> dict[str, Any]:
    """Scan every line of a metadata.jsonl file and raise ZeroPIIViolationError on any violation."""
    assert_path_zero_pii(jsonl_path, context="jsonl_path")
    if not jsonl_path.exists():
        raise FileNotFoundError(f"JSONL file not found: {jsonl_path}")

    scanned_records = 0
    with jsonl_path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                record = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ZeroPIIViolationError(f"Malformed JSON in {jsonl_path}:{line_no}: {exc}") from exc
            assert_record_zero_pii(record, context=f"{jsonl_path.name}:L{line_no}")
            scanned_records += 1

    return {"file": str(jsonl_path), "scanned_records": scanned_records, "status": "PASS"}


def scan_directory_zero_pii(root: Path, max_files: int = 50000) -> dict[str, Any]:
    """Scan a dataset directory (paths, filenames, JSON/JSONL manifests) for Zero-PII compliance."""
    assert_path_zero_pii(root, context="directory_root")
    if not root.exists():
        return {"root": str(root), "scanned_files": 0, "scanned_manifests": 0, "status": "PASS_NONEXISTENT"}

    scanned_files = 0
    scanned_manifests = 0
    for dirpath, dirnames, filenames in os.walk(root):
        assert_path_zero_pii(dirpath, context="walk_dir")
        for dname in dirnames:
            assert_path_zero_pii(Path(dirpath) / dname, context="walk_subdir")
        for fname in filenames:
            fpath = Path(dirpath) / fname
            assert_path_zero_pii(fpath, context="walk_file")
            scanned_files += 1
            if fname.lower().endswith(".jsonl"):
                scan_jsonl_zero_pii(fpath)
                scanned_manifests += 1
            elif fname.lower().endswith(".json") and fpath.stat().st_size <= 5 * 1024 * 1024:
                try:
                    data = json.loads(fpath.read_text(encoding="utf-8"))
                except Exception:
                    data = None
                if data is not None:
                    assert_record_zero_pii(data, context=fpath.name)
                    scanned_manifests += 1
            if scanned_files >= max_files:
                break
        if scanned_files >= max_files:
            break

    return {
        "root": str(root),
        "scanned_files": scanned_files,
        "scanned_manifests": scanned_manifests,
        "status": "PASS",
    }


def ensure_d_drive_safe_output(path: Path, allow_non_windows: bool = True) -> Path:
    """
    Guard against accidentally writing heavy training data/checkpoints/temp to C: on the TryVibe laptop.
    On Windows when the repo lives on D:, refuses outputs targeting C:\\ unless explicitly overridden.
    """
    resolved = path.resolve()
    if os.name == "nt":
        repo_drive = REPO_ROOT.drive.upper()
        target_drive = resolved.drive.upper()
        if repo_drive and repo_drive != "C:" and target_drive == "C:":
            raise ValueError(
                f"DISK HYGIENE GUARD: Refusing to write training artifacts to C: drive ({resolved}). "
                f"Place outputs under {DEFAULT_VTON_TRAIN_ROOT} (on {repo_drive})."
            )
    elif not allow_non_windows:
        raise ValueError(f"Unsupported non-Windows output path check: {resolved}")
    return resolved


def run_self_test() -> dict[str, Any]:
    """Verify the Zero-PII Gate actively blocks forbidden buckets/paths while allowing public sources."""
    blocked_samples = [
        "s3://atelier-private-tryon/user_123/selfie.webp",
        "D:/github/TryVibe/.local-minio/atelier-private-tryon/job_01/raw.webp",
        "D:/github/TryVibe/temp_user_images/upload_01.jpg",
        "/mnt/data/atelier-private-tryon/raw.png",
        "customer_tryon_uploads/photo.webp",
    ]
    blocked_count = 0
    for sample in blocked_samples:
        try:
            assert_path_zero_pii(sample, context="self_test")
        except ZeroPIIViolationError:
            blocked_count += 1
        else:
            raise AssertionError(f"Zero-PII Gate FAILED to block forbidden sample: {sample}")

    # Verify forbidden metadata keys/content are blocked
    bad_records = [
        {"source": "atelier-private-tryon", "image": "a.webp"},
        {"customer_id": "cust_999", "image": "a.webp"},
        {"note": "contact user@gmail.com for refund"},
        {"note": "phone 0912345678"},
    ]
    for rec in bad_records:
        try:
            assert_record_zero_pii(rec, context="self_test_record")
        except ZeroPIIViolationError:
            blocked_count += 1
        else:
            raise AssertionError(f"Zero-PII Gate FAILED to block forbidden record: {rec}")

    # Verify allowed public MinIO catalog & curated drop-in paths pass cleanly
    allowed_samples = [
        "D:/github/TryVibe/.local-minio/atelier-public/seed/ao-dai-cach-tan-gam-lua-lookbook.webp",
        "D:/github/TryVibe/.local-minio/atelier-garments/seed/ao-dai-cach-tan-gam-lua-flat-3x4.webp",
        "D:/github/TryVibe/.project-data/vton-train/custom-pairs/AO_DAI/sample_person.jpg",
    ]
    for allowed in allowed_samples:
        assert_path_zero_pii(allowed, context="self_test_allowed")

    return {
        "self_test": "PASS",
        "blocked_forbidden_cases": blocked_count,
        "total_forbidden_cases": len(blocked_samples) + len(bad_records),
        "allowed_verified_cases": len(allowed_samples),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="TryVibe VTON Zero-PII Security Gate")
    parser.add_argument("--check-path", type=str, default=None, help="Path or URI string to verify against Zero-PII rules")
    parser.add_argument("--scan-dir", type=Path, default=None, help="Directory to recursively scan for Zero-PII compliance")
    parser.add_argument("--self-test", action="store_true", help="Run built-in negative tests proving forbidden paths are blocked")
    args = parser.parse_args(argv)

    try:
        report: dict[str, Any] = {"gate": "zero_pii_guard", "status": "PASS"}
        if args.self_test:
            report["self_test"] = run_self_test()
        if args.check_path:
            assert_path_zero_pii(args.check_path, context="cli_check_path")
            report["check_path"] = {"path": args.check_path, "status": "PASS"}
        if args.scan_dir:
            report["scan_dir"] = scan_directory_zero_pii(args.scan_dir)
        if not (args.self_test or args.check_path or args.scan_dir):
            report["self_test"] = run_self_test()
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0
    except ZeroPIIViolationError as exc:
        print(f"[ZERO-PII GATE BLOCKED] {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
