from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

VTON_TRAIN_DIR = Path(__file__).resolve().parents[1]
GUARD_SCRIPT = VTON_TRAIN_DIR / "zero_pii_guard.py"

if str(VTON_TRAIN_DIR) not in sys.path:
    sys.path.insert(0, str(VTON_TRAIN_DIR))

import zero_pii_guard as zpg  # noqa: E402


def _run_guard_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(GUARD_SCRIPT), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def test_constants_and_programmatic_violation_exit_code() -> None:
    assert zpg.ZERO_PII_VIOLATION_EXIT_CODE == 2
    assert zpg.FORBIDDEN_PII_BUCKETS == frozenset(
        {"atelier-private-tryon", "temp_user_images", "private-tryon"}
    )

    with pytest.raises(zpg.ZeroPiiGuardViolation) as exc_info:
        zpg.assert_bucket_zero_pii("atelier-private-tryon")
    assert exc_info.value.exit_code == 2

    with pytest.raises(zpg.ZeroPiiGuardViolation) as rec_exc:
        zpg.assert_record_zero_pii(
            {
                "garment_url": "s3://atelier-garments/top.webp",
                "ip_address": "10.0.0.12",
                "customer_phone": "0912345678",
                "cccd": "001099012345",
            }
        )
    assert rec_exc.value.exit_code == 2


def test_cli_blocks_forbidden_private_bucket_with_exit_code_2() -> None:
    for forbidden_bucket in ("atelier-private-tryon", "temp_user_images", "private-tryon"):
        proc = _run_guard_cli("--bucket", forbidden_bucket)
        assert proc.returncode == 2
        assert "[ZERO_PII_GUARD_BLOCKED]" in proc.stderr


def test_cli_blocks_jsonl_and_csv_manifests_with_private_tryon_or_pii_keys(
    tmp_path: Path,
) -> None:
    bad_jsonl = tmp_path / "contaminated_manifest.jsonl"
    bad_jsonl.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "pair_id": "studio-001",
                        "garment_image": "s3://atelier-garments/flat-lay/silk-top.webp",
                        "model_image": "s3://atelier-public/models/model-01.webp",
                    }
                ),
                json.dumps(
                    {
                        "pair_id": "leak-002",
                        "garment_image": "s3://atelier-garments/flat-lay/silk-top.webp",
                        "person_image": "http://127.0.0.1:9000/atelier-private-tryon/uploads/customer-1.png",
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    proc_jsonl = _run_guard_cli("--manifest", str(bad_jsonl))
    assert proc_jsonl.returncode == 2
    assert "[ZERO_PII_GUARD_BLOCKED]" in proc_jsonl.stderr
    assert "atelier-private-tryon" in proc_jsonl.stderr

    bad_private_uri_jsonl = tmp_path / "private_route_manifest.jsonl"
    bad_private_uri_jsonl.write_text(
        json.dumps(
            {
                "pair_id": "leak-003",
                "person_url": "https://tryvibe.local/tryon/private/sess-99/raw.webp",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    proc_route = _run_guard_cli("--manifest", str(bad_private_uri_jsonl))
    assert proc_route.returncode == 2
    assert "[ZERO_PII_GUARD_BLOCKED]" in proc_route.stderr

    bad_csv = tmp_path / "pii_columns.csv"
    bad_csv.write_text(
        "sku_code,garment_url,customer_phone,cccd\n"
        "TV-SILK-S,s3://atelier-garments/silk.webp,0912345678,001099112233\n",
        encoding="utf-8",
    )
    proc_csv = _run_guard_cli("--manifest", str(bad_csv))
    assert proc_csv.returncode == 2
    assert "[ZERO_PII_GUARD_BLOCKED]" in proc_csv.stderr

    proc_pos = _run_guard_cli("D:/datasets/temp_user_images/batch_01")
    assert proc_pos.returncode == 2
    assert "[ZERO_PII_GUARD_BLOCKED]" in proc_pos.stderr


def test_cli_allows_approved_studio_buckets_and_clean_manifests_exit_0(
    tmp_path: Path,
) -> None:
    for approved_bucket in ("atelier-garments", "atelier-assets", "atelier-public"):
        proc = _run_guard_cli("--bucket", approved_bucket)
        assert proc.returncode == 0, f"Unexpected non-zero stderr: {proc.stderr}"
        payload = json.loads(proc.stdout)
        assert payload["status"] == "PASS"
        assert approved_bucket in payload["buckets"]

    dataset_dir = tmp_path / "clean_studio_dataset"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    clean_jsonl = dataset_dir / "studio_pairs.jsonl"
    clean_jsonl.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "pair_id": "tv-pair-01",
                        "source_bucket": "atelier-garments",
                        "garment_url": "s3://atelier-garments/flat-lay/ao-lua-bao-loc.webp",
                        "studio_model_url": "s3://atelier-public/tryon-models/studio-model-01.webp",
                        "garment_sha256": "a" * 64,
                    }
                ),
                json.dumps(
                    {
                        "pair_id": "tv-pair-02",
                        "source_bucket": "atelier-assets",
                        "garment_url": "s3://atelier-assets/lookbook/linen-trousers.webp",
                        "studio_model_url": "s3://atelier-public/tryon-models/studio-model-02.webp",
                        "garment_sha256": "b" * 64,
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    clean_csv = dataset_dir / "studio_catalog.csv"
    clean_csv.write_text(
        "pair_id,garment_url,category\n"
        "tv-pair-01,s3://atelier-garments/flat-lay/ao-lua-bao-loc.webp,UPPER\n",
        encoding="utf-8",
    )

    proc_clean = _run_guard_cli(
        "--bucket",
        "atelier-garments",
        "--manifest",
        str(clean_jsonl),
        "--manifest",
        str(clean_csv),
        "--dataset-dir",
        str(dataset_dir),
    )
    assert proc_clean.returncode == 0, f"Unexpected stderr: {proc_clean.stderr}"
    assert proc_clean.stderr == ""
    out = json.loads(proc_clean.stdout)
    assert out["status"] == "PASS"
    assert out["manifests"][0]["scanned_records"] == 2
