"""Customer photos are encrypted at rest: the stored object alone cannot be opened."""

from __future__ import annotations

import io

import pytest
from PIL import Image, UnidentifiedImageError

from app.storage.minio_client import MinioStorageClient
from tests.conftest import make_image_bytes

PHOTO = make_image_bytes(width=48, height=64)


class _FakeS3:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}

    def put_object(self, *, Bucket: str, Key: str, Body: bytes, ContentType: str) -> None:
        self.objects[(Bucket, Key)] = Body

    def get_object(self, *, Bucket: str, Key: str) -> dict[str, io.BytesIO]:
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)])}


def _storage(
    s3: _FakeS3,
    secret: str = "first-secret",
    *,
    is_production: bool = False,
) -> MinioStorageClient:
    client = MinioStorageClient(
        endpoint_url="http://127.0.0.1:9000",
        access_key="a",
        secret_key="b",
        encryption_secret=secret,
        is_production=is_production,
    )
    client._client = s3
    return client


async def test_stored_photo_is_unreadable_until_the_service_opens_it() -> None:
    s3 = _FakeS3()
    storage = _storage(s3)
    await storage.put_object_bytes(key="uploads/p.png", data=PHOTO)
    await storage.put_object_bytes(key="uploads/same.png", data=PHOTO)

    raw = s3.objects[("atelier-private-tryon", "uploads/p.png")]
    with pytest.raises(UnidentifiedImageError):
        Image.open(io.BytesIO(raw))
    assert PHOTO[8:40] not in raw
    assert raw != s3.objects[("atelier-private-tryon", "uploads/same.png")]
    assert await storage.get_object_bytes(key="uploads/p.png") == PHOTO


async def test_wrong_key_moved_or_altered_photo_is_refused() -> None:
    s3 = _FakeS3()
    storage = _storage(s3)
    await storage.put_object_bytes(key="results/a.webp", data=PHOTO)
    sealed = s3.objects[("atelier-private-tryon", "results/a.webp")]

    assert await _storage(s3, "other-secret").get_object_bytes(key="results/a.webp") is None
    s3.objects[("atelier-private-tryon", "results/b.webp")] = sealed
    assert await storage.get_object_bytes(key="results/b.webp") is None
    for broken in (sealed[:-1] + bytes([sealed[-1] ^ 1]), sealed[:9]):
        s3.objects[("atelier-private-tryon", "results/a.webp")] = broken
        assert await storage.get_object_bytes(key="results/a.webp") is None


async def test_older_plain_photos_open_in_dev_but_fail_closed_in_production_and_chat_proofs_sealed() -> None:
    s3 = _FakeS3()
    dev_storage = _storage(s3, is_production=False)
    prod_storage = _storage(s3, is_production=True)

    # Non-prod retains dev compatibility for legacy unencrypted object; production fails closed (V-23)
    s3.objects[("atelier-private-tryon", "uploads/old.png")] = PHOTO
    assert await dev_storage.get_object_bytes(key="uploads/old.png") == PHOTO
    assert await prod_storage.get_object_bytes(key="uploads/old.png") is None

    # CSKH chat proofs in private buckets are sealed with TVE1 AES-256-GCM; public bucket stays plain
    for bucket, key in (
        ("atelier-private-tryon", "chat-proofs/redacted/x.png"),
        ("atelier-documents", "chat-proofs/original/x.png"),
    ):
        await prod_storage.put_object_bytes(key=key, data=PHOTO, bucket=bucket)
        assert s3.objects[(bucket, key)].startswith(b"TVE1")
        assert s3.objects[(bucket, key)] != PHOTO
        assert await prod_storage.get_object_bytes(key=key, bucket=bucket) == PHOTO

    await prod_storage.put_object_bytes(key="a.webp", data=PHOTO, bucket="atelier-public")
    assert s3.objects[("atelier-public", "a.webp")] == PHOTO
