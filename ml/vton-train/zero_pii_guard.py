#!/usr/bin/env python3
"""
TryVibe Fashion Store — Automated Zero-PII Gate for VTON Training & Evaluation.

CRITICAL INVARIANT:
  Customer try-on uploads (`atelier-private-tryon`, `temp_user_images`, `/tryon/private/`,
  or any customer PII metadata such as `ip_address`, `customer_phone`, `cccd`) MUST NEVER
  enter any dataset, training manifest, checkpoint, or evaluation run.

Allowed data sources ONLY:
  - Approved studio/garment MinIO & seed buckets:
      * `atelier-garments`
      * `atelier-assets`
      * `atelier-public`
  - Curated Zero-PII drop-in pairs & public academic benchmarks (`VITON-HD`, `DressCode`)

Exit codes (when invoked as CLI):
  - 0: Zero-PII Gate PASSED
  - 2: Zero-PII Violation DETECTED (`ZERO_PII_VIOLATION_EXIT_CODE = 2`)
"""

from __future__ import annotations

import argparse
import csv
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

ZERO_PII_VIOLATION_EXIT_CODE: int = 2

FORBIDDEN_PII_BUCKETS: frozenset[str] = frozenset(
    {
        "atelier-private-tryon",
        "temp_user_images",
        "private-tryon",
    }
)

APPROVED_STUDIO_BUCKETS: frozenset[str] = frozenset(
    {
        "atelier-garments",
        "atelier-assets",
        "atelier-public",
    }
)

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_VTON_TRAIN_ROOT = REPO_ROOT / ".project-data" / "vton-train"

# Forbidden bucket names, folder fragments, and private try-on storage markers
FORBIDDEN_BUCKET_AND_PATH_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "forbidden_bucket_private_tryon",
        re.compile(r"atelier[-_]?private[-_]?tryon", re.IGNORECASE),
    ),
    (
        "forbidden_dir_temp_user_images",
        re.compile(r"temp[-_]?user[-_]?images", re.IGNORECASE),
    ),
    (
        "forbidden_tryon_private_uri",
        re.compile(r"(?:^|[\\/])tryon[\\/]private(?:[\\/]|$)", re.IGNORECASE),
    ),
    (
        "forbidden_customer_tryon_upload",
        re.compile(
            r"(customer|user)[-_]?(tryon|selfie|body)[-_]?uploads?",
            re.IGNORECASE,
        ),
    ),
    (
        "forbidden_private_tryon_path",
        re.compile(r"(?:^|[\\/])private[-_]?tryon(?:[\\/]|$)", re.IGNORECASE),
    ),
    (
        "forbidden_pii_export_dir",
        re.compile(
            r"(?:^|[\\/])(pii[-_]?raw|customer[-_]?photos|user[-_]?selfies)(?:[\\/]|$)",
            re.IGNORECASE,
        ),
    ),
]

# Forbidden metadata keys that indicate customer identity / PII leakage
FORBIDDEN_METADATA_KEYS: frozenset[str] = frozenset(
    {
        "customer_id",
        "customerid",
        "user_id",
        "userid",
        "guest_session_id",
        "email",
        "user_email",
        "customer_email",
        "phone",
        "phone_number",
        "customer_phone",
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

# Forbidden textual PII / secret token patterns in manifests, filenames, or JSONL/CSV records
FORBIDDEN_CONTENT_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "email_address",
        re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
    ),
    (
        "vn_phone_number",
        re.compile(r"(?<![A-Za-z0-9])(?:\+84|84|0)(?:3|5|7|8|9)\d{8}(?![A-Za-z0-9])"),
    ),
    (
        "bearer_or_jwt_token",
        re.compile(
            r"\b(?:Bearer\s+[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b"
        ),
    ),
    (
        "api_secret_token",
        re.compile(
            r"\b(?:hf_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,})\b"
        ),
    ),
]

# Allowed public source tags (documented allowlist)
ALLOWED_PUBLIC_SOURCES: tuple[str, ...] = (
    "atelier-garments",
    "atelier-assets",
    "atelier-public",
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


class ZeroPiiGuardViolation(RuntimeError):
    """Raised immediately whenever any forbidden bucket, path, manifest, or PII key is detected."""

    exit_code: int = ZERO_PII_VIOLATION_EXIT_CODE

    def __init__(self, message: str, *, exit_code: int = ZERO_PII_VIOLATION_EXIT_CODE) -> None:
        super().__init__(message)
        self.exit_code = exit_code


# Backwards-compatible alias
ZeroPIIViolationError = ZeroPiiGuardViolation


def shannon_entropy(text: str) -> float:
    """Compute Shannon entropy in bits per character (100% CPU, 0 MB VRAM)."""
    if not text:
        return 0.0
    counts = Counter(text)
    length = len(text)
    return -sum((c / length) * math.log2(c / length) for c in counts.values())


def _normalize_bucket_name(raw_bucket: str) -> str:
    cleaned = raw_bucket.strip()
    for prefix in ("s3://", "minio://", "http://", "https://"):
        if cleaned.lower().startswith(prefix):
            cleaned = cleaned[len(prefix) :]
    cleaned = cleaned.strip("/\\")
    if "/" in cleaned:
        cleaned = cleaned.split("/", 1)[0]
    if "\\" in cleaned:
        cleaned = cleaned.split("\\", 1)[0]
    return cleaned.strip().lower()


def _check_string_for_violations(
    value: str,
    context: str,
    check_entropy: bool = False,
    is_hash_field: bool = False,
) -> list[str]:
    violations: list[str] = []
    lowered = value.strip().lower()
    if lowered in FORBIDDEN_PII_BUCKETS:
        violations.append(
            f"[forbidden_pii_bucket] forbidden bucket {value!r} referenced in {context}"
        )

    for label, pattern in FORBIDDEN_BUCKET_AND_PATH_PATTERNS:
        if pattern.search(value):
            violations.append(
                f"[{label}] forbidden source/path pattern matched in {context}: {value!r}"
            )

    if not (is_hash_field and HEX_SHA256_RE.match(value)):
        for label, pattern in FORBIDDEN_CONTENT_PATTERNS:
            if pattern.search(value):
                violations.append(f"[{label}] potential PII/secret matched in {context}")

    if check_entropy:
        for candidate in TOKEN_CANDIDATE_RE.findall(value):
            if HEX_SHA256_RE.match(candidate):
                continue
            if (
                "/" in candidate
                or "\\" in candidate
                or candidate.endswith(
                    (".webp", ".png", ".jpg", ".jpeg", ".safetensors", ".onnx")
                )
            ):
                continue
            if shannon_entropy(candidate) >= SHANNON_ENTROPY_THRESHOLD:
                violations.append(
                    f"[high_entropy_secret] suspicious secret-like token in {context}"
                )
                break

    return violations


def assert_bucket_zero_pii(bucket: str, context: str = "bucket") -> str:
    """Validate a bucket identifier against FORBIDDEN_PII_BUCKETS and private try-on patterns."""
    raw = str(bucket).strip()
    if not raw:
        raise ZeroPiiGuardViolation(f"[ZERO_PII_GUARD_BLOCKED] Empty bucket name in {context}.")

    normalized = _normalize_bucket_name(raw)
    violations: list[str] = []
    if normalized in FORBIDDEN_PII_BUCKETS or raw.lower() in FORBIDDEN_PII_BUCKETS:
        violations.append(
            f"[forbidden_pii_bucket] bucket {raw!r} is in FORBIDDEN_PII_BUCKETS"
        )
    violations.extend(_check_string_for_violations(raw, context=context, check_entropy=False))
    if violations:
        raise ZeroPiiGuardViolation(
            "[ZERO_PII_GUARD_BLOCKED] Forbidden PII bucket rejected:\n  - "
            + "\n  - ".join(dict.fromkeys(violations))
        )
    return normalized


def assert_path_zero_pii(path: Path | str, context: str = "input_path") -> None:
    """Abort with ZeroPiiGuardViolation if a path/URI references any forbidden private bucket or PII dir."""
    raw = str(path)
    violations = _check_string_for_violations(raw, context=context, check_entropy=False)
    is_uri = "://" in raw
    if raw and not is_uri:
        try:
            resolved_str = str(Path(raw).resolve())
        except OSError:
            resolved_str = ""
        if resolved_str and resolved_str != raw:
            violations.extend(
                _check_string_for_violations(
                    resolved_str,
                    context=f"{context}(resolved)",
                    check_entropy=False,
                )
            )
    if violations:
        raise ZeroPiiGuardViolation(
            "[ZERO_PII_GUARD_BLOCKED] Forbidden path or URI detected:\n  - "
            + "\n  - ".join(dict.fromkeys(violations))
        )


def assert_record_zero_pii(record: Any, context: str = "record") -> None:
    """Recursively validate a JSON/dict/CSV metadata record against forbidden buckets, keys, and PII."""
    violations: list[str] = []

    def _walk(obj: Any, trail: str) -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                key_str = str(k)
                normalized_key = key_str.strip().lower()
                if normalized_key in FORBIDDEN_METADATA_KEYS:
                    violations.append(
                        f"[forbidden_key] PII key {key_str!r} found at {trail}"
                    )
                violations.extend(
                    _check_string_for_violations(
                        key_str, context=f"{trail}.<key>", check_entropy=False
                    )
                )
                _walk(v, f"{trail}.{key_str}")
        elif isinstance(obj, (list, tuple)):
            for idx, item in enumerate(obj):
                _walk(item, f"{trail}[{idx}]")
        elif isinstance(obj, str):
            is_hash_field = any(
                h in trail.lower() for h in ("sha256", "hash", "digest", "checksum")
            )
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
        raise ZeroPiiGuardViolation(
            "[ZERO_PII_GUARD_BLOCKED] Forbidden PII metadata record detected:\n  - "
            + "\n  - ".join(list(dict.fromkeys(violations))[:10])
        )


def scan_jsonl_zero_pii(jsonl_path: Path) -> dict[str, Any]:
    """Scan every line of a JSONL manifest file and raise ZeroPiiGuardViolation on any violation."""
    assert_path_zero_pii(jsonl_path, context="jsonl_path")
    if not jsonl_path.exists():
        raise FileNotFoundError(f"JSONL file not found: {jsonl_path}")

    scanned_records = 0
    with jsonl_path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            raw_violations = _check_string_for_violations(
                stripped, context=f"{jsonl_path.name}:L{line_no}", check_entropy=False
            )
            if raw_violations:
                raise ZeroPiiGuardViolation(
                    "[ZERO_PII_GUARD_BLOCKED] Forbidden reference in JSONL manifest:\n  - "
                    + "\n  - ".join(dict.fromkeys(raw_violations))
                )
            try:
                record = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ZeroPiiGuardViolation(
                    f"[ZERO_PII_GUARD_BLOCKED] Malformed JSON in {jsonl_path}:{line_no}: {exc}"
                ) from exc
            assert_record_zero_pii(record, context=f"{jsonl_path.name}:L{line_no}")
            scanned_records += 1

    return {"file": str(jsonl_path), "scanned_records": scanned_records, "status": "PASS"}


def scan_csv_zero_pii(csv_path: Path) -> dict[str, Any]:
    """Scan headers and rows of a CSV manifest file for forbidden PII keys, buckets, and URLs."""
    assert_path_zero_pii(csv_path, context="csv_path")
    if not csv_path.exists():
        raise FileNotFoundError(f"CSV file not found: {csv_path}")

    scanned_rows = 0
    with csv_path.open("r", encoding="utf-8", newline="") as fh:
        reader = csv.reader(fh)
        headers: list[str] | None = None
        for row_idx, row in enumerate(reader, start=1):
            if not row or all(not cell.strip() for cell in row):
                continue
            if headers is None:
                headers = [cell.strip() for cell in row]
                for col in headers:
                    if col.lower() in FORBIDDEN_METADATA_KEYS:
                        raise ZeroPiiGuardViolation(
                            f"[ZERO_PII_GUARD_BLOCKED] Forbidden PII column {col!r} in {csv_path.name}:L{row_idx}"
                        )
                    col_violations = _check_string_for_violations(
                        col, context=f"{csv_path.name}:header", check_entropy=False
                    )
                    if col_violations:
                        raise ZeroPiiGuardViolation(
                            "[ZERO_PII_GUARD_BLOCKED] Forbidden CSV header:\n  - "
                            + "\n  - ".join(col_violations)
                        )
                continue

            row_dict: dict[str, Any] = {}
            for idx, cell in enumerate(row):
                col_name = headers[idx] if idx < len(headers) and headers[idx] else f"col_{idx}"
                row_dict[col_name] = cell
            assert_record_zero_pii(row_dict, context=f"{csv_path.name}:L{row_idx}")
            scanned_rows += 1

    return {"file": str(csv_path), "scanned_records": scanned_rows, "status": "PASS"}


def scan_manifest_zero_pii(manifest_path: Path | str) -> dict[str, Any]:
    """Inspect a JSON, JSONL, or CSV manifest file for any Zero-PII violations."""
    path = Path(manifest_path)
    assert_path_zero_pii(path, context="manifest_path")
    if not path.exists():
        raise FileNotFoundError(f"Manifest file not found: {path}")

    suffix = path.suffix.lower()
    if suffix == ".jsonl":
        return scan_jsonl_zero_pii(path)
    if suffix == ".csv":
        return scan_csv_zero_pii(path)
    if suffix == ".json":
        raw_text = path.read_text(encoding="utf-8")
        raw_violations = _check_string_for_violations(
            raw_text, context=path.name, check_entropy=False
        )
        if raw_violations:
            raise ZeroPiiGuardViolation(
                "[ZERO_PII_GUARD_BLOCKED] Forbidden reference in JSON manifest:\n  - "
                + "\n  - ".join(dict.fromkeys(raw_violations))
            )
        try:
            payload = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise ZeroPiiGuardViolation(
                f"[ZERO_PII_GUARD_BLOCKED] Malformed JSON in {path}: {exc}"
            ) from exc
        assert_record_zero_pii(payload, context=path.name)
        count = len(payload) if isinstance(payload, list) else 1
        return {"file": str(path), "scanned_records": count, "status": "PASS"}

    # Generic line-by-line text/manifest fallback (handles extensionless JSONL/CSV/text manifests)
    scanned_lines = 0
    with path.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            line_violations = _check_string_for_violations(
                stripped, context=f"{path.name}:L{line_no}", check_entropy=False
            )
            if line_violations:
                raise ZeroPiiGuardViolation(
                    "[ZERO_PII_GUARD_BLOCKED] Forbidden reference in manifest:\n  - "
                    + "\n  - ".join(dict.fromkeys(line_violations))
                )
            if stripped.startswith("{") or stripped.startswith("["):
                try:
                    parsed = json.loads(stripped)
                except json.JSONDecodeError:
                    parsed = None
                if parsed is not None:
                    assert_record_zero_pii(parsed, context=f"{path.name}:L{line_no}")
            scanned_lines += 1

    return {"file": str(path), "scanned_records": scanned_lines, "status": "PASS"}


def scan_directory_zero_pii(root: Path | str, max_files: int = 50000) -> dict[str, Any]:
    """Scan a dataset directory (paths, filenames, JSON/JSONL/CSV manifests) for Zero-PII compliance."""
    root_path = Path(root)
    assert_path_zero_pii(root_path, context="dataset_dir")
    if not root_path.exists():
        return {
            "root": str(root_path),
            "scanned_files": 0,
            "scanned_manifests": 0,
            "status": "PASS_NONEXISTENT",
        }

    scanned_files = 0
    scanned_manifests = 0
    for dirpath, dirnames, filenames in os.walk(root_path):
        assert_path_zero_pii(dirpath, context="walk_dir")
        for dname in dirnames:
            assert_path_zero_pii(Path(dirpath) / dname, context="walk_subdir")
        for fname in filenames:
            fpath = Path(dirpath) / fname
            assert_path_zero_pii(fpath, context="walk_file")
            scanned_files += 1
            lower_name = fname.lower()
            if lower_name.endswith((".jsonl", ".csv")):
                scan_manifest_zero_pii(fpath)
                scanned_manifests += 1
            elif lower_name.endswith(".json") and fpath.stat().st_size <= 5 * 1024 * 1024:
                scan_manifest_zero_pii(fpath)
                scanned_manifests += 1
            if scanned_files >= max_files:
                break
        if scanned_files >= max_files:
            break

    return {
        "root": str(root_path),
        "scanned_files": scanned_files,
        "scanned_manifests": scanned_manifests,
        "status": "PASS",
    }


def ensure_d_drive_safe_output(path: Path, allow_non_windows: bool = True) -> Path:
    """Guard against writing heavy training artifacts or temp data to C: when repo lives on D:."""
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
    """Verify the Zero-PII Gate actively blocks forbidden buckets/paths while allowing studio sources."""
    blocked_samples = [
        "atelier-private-tryon",
        "temp_user_images",
        "s3://atelier-private-tryon/user_123/selfie.webp",
        "D:/github/TryVibe/.local-minio/atelier-private-tryon/job_01/raw.webp",
        "D:/github/TryVibe/temp_user_images/upload_01.jpg",
        "https://cdn.tryvibe.local/tryon/private/uploads/u1.png",
        "customer_tryon_uploads/photo.webp",
    ]
    blocked_count = 0
    for sample in blocked_samples:
        try:
            assert_path_zero_pii(sample, context="self_test")
        except ZeroPiiGuardViolation:
            blocked_count += 1
        else:
            raise AssertionError(f"Zero-PII Gate FAILED to block forbidden sample: {sample}")

    bad_records = [
        {"source": "atelier-private-tryon", "image": "a.webp"},
        {"ip_address": "203.0.113.10", "image": "a.webp"},
        {"customer_phone": "0912345678", "image": "a.webp"},
        {"cccd": "001099001234", "image": "a.webp"},
    ]
    for rec in bad_records:
        try:
            assert_record_zero_pii(rec, context="self_test_record")
        except ZeroPiiGuardViolation:
            blocked_count += 1
        else:
            raise AssertionError(f"Zero-PII Gate FAILED to block forbidden record: {rec}")

    for approved_bucket in APPROVED_STUDIO_BUCKETS:
        assert_bucket_zero_pii(approved_bucket, context="self_test_bucket")

    allowed_samples = [
        "s3://atelier-garments/flat-lay/silk-ao-dai.webp",
        "s3://atelier-assets/lookbook/autumn-editorial.webp",
        "s3://atelier-public/seed/ao-dai-cach-tan-gam-lua-lookbook.webp",
    ]
    for allowed in allowed_samples:
        assert_path_zero_pii(allowed, context="self_test_allowed")

    return {
        "self_test": "PASS",
        "blocked_forbidden_cases": blocked_count,
        "total_forbidden_cases": len(blocked_samples) + len(bad_records),
        "allowed_verified_cases": len(allowed_samples) + len(APPROVED_STUDIO_BUCKETS),
    }


def inspect_cli_inputs(
    *,
    buckets: list[str] | None = None,
    dataset_dirs: list[Path | str] | None = None,
    manifests: list[Path | str] | None = None,
    check_paths: list[str] | None = None,
    positional_paths: list[str] | None = None,
    self_test: bool = False,
) -> dict[str, Any]:
    """Programmatic entry point validating all buckets, directories, manifests, and paths."""
    report: dict[str, Any] = {"gate": "zero_pii_guard", "status": "PASS"}
    checked_any = False

    if self_test:
        report["self_test"] = run_self_test()
        checked_any = True

    if buckets:
        verified_buckets: list[str] = []
        for b in buckets:
            verified_buckets.append(assert_bucket_zero_pii(b, context="--bucket"))
        report["buckets"] = verified_buckets
        checked_any = True

    if check_paths:
        for cp in check_paths:
            assert_path_zero_pii(cp, context="--check-path")
        report["checked_paths"] = list(check_paths)
        checked_any = True

    if manifests:
        manifest_reports: list[dict[str, Any]] = []
        for mf in manifests:
            manifest_reports.append(scan_manifest_zero_pii(mf))
        report["manifests"] = manifest_reports
        checked_any = True

    if dataset_dirs:
        dir_reports: list[dict[str, Any]] = []
        for dd in dataset_dirs:
            dir_reports.append(scan_directory_zero_pii(dd))
        report["dataset_dirs"] = dir_reports
        checked_any = True

    if positional_paths:
        pos_reports: list[dict[str, Any]] = []
        for raw_pos in positional_paths:
            assert_path_zero_pii(raw_pos, context="positional_path")
            if "://" not in raw_pos:
                candidate = Path(raw_pos)
                if candidate.exists():
                    if candidate.is_dir():
                        pos_reports.append(scan_directory_zero_pii(candidate))
                        continue
                    if candidate.is_file() and candidate.suffix.lower() in (
                        ".json",
                        ".jsonl",
                        ".csv",
                    ):
                        pos_reports.append(scan_manifest_zero_pii(candidate))
                        continue
            pos_reports.append({"target": raw_pos, "status": "PASS"})
        report["positional"] = pos_reports
        checked_any = True

    if not checked_any:
        report["self_test"] = run_self_test()

    return report


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="TryVibe VTON Zero-PII Security Gate (Exit Code 2 on PII violation)"
    )
    parser.add_argument(
        "--bucket",
        dest="buckets",
        action="append",
        default=[],
        help="MinIO/S3 bucket name to validate (e.g. atelier-garments, atelier-assets, atelier-public)",
    )
    parser.add_argument(
        "--dataset-dir",
        "--scan-dir",
        dest="dataset_dirs",
        action="append",
        default=[],
        help="Dataset directory to recursively scan for Zero-PII compliance",
    )
    parser.add_argument(
        "--manifest",
        dest="manifests",
        action="append",
        default=[],
        help="JSON, JSONL, or CSV manifest file to scan for Zero-PII compliance",
    )
    parser.add_argument(
        "--check-path",
        dest="check_paths",
        action="append",
        default=[],
        help="Path or URI string to verify against Zero-PII rules",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run built-in negative & positive Zero-PII verification checks",
    )
    parser.add_argument(
        "paths",
        nargs="*",
        help="Positional paths, URIs, buckets, directories, or manifest files to inspect",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    try:
        report = inspect_cli_inputs(
            buckets=args.buckets,
            dataset_dirs=args.dataset_dirs,
            manifests=args.manifests,
            check_paths=args.check_paths,
            positional_paths=args.paths,
            self_test=args.self_test,
        )
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0
    except ZeroPiiGuardViolation as exc:
        msg = str(exc)
        prefix = "" if msg.startswith("[ZERO_PII_GUARD_BLOCKED]") else "[ZERO_PII_GUARD_BLOCKED] "
        print(f"{prefix}{msg}", file=sys.stderr)
        sys.exit(exc.exit_code)
    except FileNotFoundError as exc:
        print(f"[ZERO_PII_GUARD_BLOCKED] {exc}", file=sys.stderr)
        sys.exit(ZERO_PII_VIOLATION_EXIT_CODE)


if __name__ == "__main__":
    sys.exit(main())
