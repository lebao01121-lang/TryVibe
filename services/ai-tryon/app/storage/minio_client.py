from __future__ import annotations

import asyncio
import hashlib
import logging
import os
from datetime import datetime
from typing import Any

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

logger = logging.getLogger("atelier.ai_tryon.storage")

ENCRYPTED_MAGIC = b"TVE1"
NONCE_BYTES = 12


def result_image_url(session_id: str) -> str:
    """Gateway route that checks the owner, then decrypts: a storage link would only return ciphertext."""
    return f"/bff/v1/tryon/jobs/{session_id}/image"


class MinioStorageClient:
    """Async wrapper over boto3 S3v4 path-style client compatible with MinIO & local harness."""

    def __init__(
        self,
        *,
        endpoint_url: str,
        access_key: str,
        secret_key: str,
        encryption_secret: str,
        region: str = "us-east-1",
        private_bucket: str = "atelier-private-tryon",
        documents_bucket: str = "atelier-documents",
        garments_bucket: str = "atelier-garments",
        public_bucket: str = "atelier-public",
        is_production: bool = False,
    ) -> None:
        self.endpoint_url = endpoint_url.rstrip("/")
        self.access_key = access_key
        self.secret_key = secret_key
        self.region = region
        self.private_bucket = private_bucket
        self.documents_bucket = documents_bucket
        self.garments_bucket = garments_bucket
        self.public_bucket = public_bucket
        self.is_production = is_production
        self._cipher = AESGCM(hashlib.sha256(encryption_secret.encode("utf-8")).digest())
        self._buckets_verified = False
        self._client: Any = boto3.client(
            "s3",
            endpoint_url=self.endpoint_url,
            aws_access_key_id=self.access_key,
            aws_secret_access_key=self.secret_key,
            region_name=self.region,
            config=BotoConfig(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                connect_timeout=3,
                read_timeout=10,
                retries={"max_attempts": 1},
            ),
        )

    def _enforce_private_bucket_policy_sync(self) -> bool:
        """Explicitly remove any public bucket policy on private try-on bucket so unsigned GET returns 403."""
        try:
            self._client.delete_bucket_policy(Bucket=self.private_bucket)
            logger.info(
                "Cleared bucket policy on %s to enforce locked-private 403 policy.",
                self.private_bucket,
            )
            return True
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            status_code = int(
                exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            )
            if status_code == 404 or code in ("NoSuchBucketPolicy", "404", "NotFound"):
                return True
            logger.warning(
                "Could not delete bucket policy on %s (%s / HTTP %d)",
                self.private_bucket,
                code,
                status_code,
            )
            return False
        except Exception as exc:
            logger.warning(
                "Private bucket policy check skipped for %s (%s)",
                self.private_bucket,
                exc.__class__.__name__,
            )
            return False

    async def enforce_private_bucket_policy(self) -> bool:
        return await asyncio.to_thread(self._enforce_private_bucket_policy_sync)

    def _ensure_buckets_sync(self) -> bool:
        if self._buckets_verified:
            return True
        try:
            for bucket in (
                self.private_bucket,
                self.documents_bucket,
                self.garments_bucket,
                self.public_bucket,
            ):
                try:
                    self._client.head_bucket(Bucket=bucket)
                except ClientError as exc:
                    code = str(exc.response.get("Error", {}).get("Code", ""))
                    status_code = int(
                        exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
                    )
                    if status_code == 404 or code in ("404", "NoSuchBucket", "NotFound"):
                        try:
                            self._client.create_bucket(Bucket=bucket)
                        except ClientError:
                            pass
                    else:
                        raise
            # Enforce locked-private policy on atelier-private-tryon (direct unsigned GET -> 403)
            self._enforce_private_bucket_policy_sync()
            self._buckets_verified = True
            return True
        except Exception as exc:
            logger.warning("MinIO bucket check skipped (%s)", exc.__class__.__name__)
            return False

    async def ensure_buckets(self) -> bool:
        return await asyncio.to_thread(self._ensure_buckets_sync)

    def _is_encrypted_bucket(self, bucket: str) -> bool:
        return bucket in (self.private_bucket, self.documents_bucket)

    def _seal(self, bucket: str, key: str, data: bytes) -> bytes:
        """AES-256-GCM: magic + nonce + ciphertext, tied to the object's own location."""
        if not self._is_encrypted_bucket(bucket):
            return data
        nonce = os.urandom(NONCE_BYTES)
        return ENCRYPTED_MAGIC + nonce + self._cipher.encrypt(nonce, data, f"{bucket}/{key}".encode("utf-8"))

    def _open(self, bucket: str, key: str, data: bytes) -> bytes | None:
        if not data.startswith(ENCRYPTED_MAGIC):
            if self.is_production and self._is_encrypted_bucket(bucket):
                logger.error(
                    "Rejected unencrypted object %s/%s in production (missing TVE1 header).",
                    bucket,
                    key,
                )
                return None
            return data
        body = data[len(ENCRYPTED_MAGIC):]
        try:
            return self._cipher.decrypt(
                body[:NONCE_BYTES], body[NONCE_BYTES:], f"{bucket}/{key}".encode("utf-8")
            )
        except (InvalidTag, ValueError):
            logger.error("Cannot decrypt %s/%s: wrong key or altered object.", bucket, key)
            return None

    def _head_object_sync(self, bucket: str, key: str) -> bool:
        try:
            self._client.head_object(Bucket=bucket, Key=key)
            return True
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            status_code = int(
                exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            )
            if status_code == 404 or code in ("404", "NoSuchKey", "NotFound", "NoSuchBucket"):
                return False
            raise

    async def head_object(self, *, key: str, bucket: str | None = None) -> bool:
        return await asyncio.to_thread(
            self._head_object_sync,
            bucket or self.private_bucket,
            key,
        )

    def _get_object_bytes_sync(self, bucket: str, key: str) -> bytes | None:
        try:
            resp = self._client.get_object(Bucket=bucket, Key=key)
            body = resp.get("Body")
            if body is None:
                return None
            return self._open(bucket, key, bytes(body.read()))
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            status_code = int(
                exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            )
            if status_code == 404 or code in ("404", "NoSuchKey", "NotFound"):
                return None
            raise

    async def get_object_bytes(self, *, key: str, bucket: str | None = None) -> bytes | None:
        return await asyncio.to_thread(
            self._get_object_bytes_sync,
            bucket or self.private_bucket,
            key,
        )

    def _put_object_bytes_sync(
        self,
        bucket: str,
        key: str,
        data: bytes,
        content_type: str,
    ) -> None:
        data = self._seal(bucket, key, data)
        try:
            self._client.put_object(
                Bucket=bucket,
                Key=key,
                Body=data,
                ContentType=content_type,
            )
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            if code in ("NoSuchBucket", "404", "NotFound"):
                self._client.create_bucket(Bucket=bucket)
                self._client.put_object(
                    Bucket=bucket,
                    Key=key,
                    Body=data,
                    ContentType=content_type,
                )
            else:
                raise

    async def put_object_bytes(
        self,
        *,
        key: str,
        data: bytes,
        content_type: str = "image/webp",
        bucket: str | None = None,
    ) -> None:
        await asyncio.to_thread(
            self._put_object_bytes_sync,
            bucket or self.private_bucket,
            key,
            data,
            content_type,
        )

    def _delete_object_sync(self, bucket: str, key: str) -> bool:
        try:
            self._client.delete_object(Bucket=bucket, Key=key)
            return True
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            status_code = int(
                exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            )
            if status_code == 404 or code in ("404", "NoSuchKey", "NotFound", "NoSuchBucket"):
                return True
            logger.warning(
                "MinIO delete_object failed for %s/%s (%s / HTTP %d)",
                bucket,
                key,
                code,
                status_code,
            )
            return False
        except Exception as exc:
            logger.warning(
                "MinIO delete_object failed for %s/%s (%s)",
                bucket,
                key,
                exc.__class__.__name__,
            )
            return False

    async def delete_object(self, *, key: str, bucket: str | None = None) -> bool:
        return await asyncio.to_thread(
            self._delete_object_sync,
            bucket or self.private_bucket,
            key,
        )

    def _list_objects_sync(
        self,
        bucket: str,
        prefix: str = "",
    ) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        paginator = self._client.get_paginator("list_objects_v2")
        kwargs: dict[str, Any] = {"Bucket": bucket}
        if prefix:
            kwargs["Prefix"] = prefix
        for page in paginator.paginate(**kwargs):
            for obj in page.get("Contents", []):
                last_mod = obj.get("LastModified")
                results.append(
                    {
                        "key": str(obj.get("Key", "")),
                        "size": int(obj.get("Size", 0)),
                        "last_modified": last_mod if isinstance(last_mod, datetime) else None,
                    }
                )
        return results

    async def list_objects(
        self,
        *,
        bucket: str | None = None,
        prefix: str = "",
    ) -> list[dict[str, Any]]:
        return await asyncio.to_thread(
            self._list_objects_sync,
            bucket or self.private_bucket,
            prefix,
        )
