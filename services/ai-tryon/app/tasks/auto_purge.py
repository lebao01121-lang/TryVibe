from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import or_, select

from app.cache_quota.quota import TryOnCacheQuota
from app.db.database import TryOnDatabase
from app.db.models import TempUserImage, TryOnJob, TryOnResult, TryOnSession, utcnow
from app.security.vton_security_shield import (
    DEFAULT_RETENTION_SECONDS,
    StrictAutoPurge15Min,
)
from app.storage.minio_client import MinioStorageClient

logger = logging.getLogger("atelier.ai_tryon.auto_purge")

PURGE_BATCH_SIZE = 500


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not raw.strip():
        return None
    cleaned = raw.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    parsed = datetime.fromisoformat(cleaned)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


@dataclass
class PurgeReport:
    cutoff_utc: datetime
    ttl_minutes: int
    bucket: str
    purged_images: int = 0
    hard_deleted_images: int = 0
    purged_results: int = 0
    purged_sessions: int = 0
    deleted_keys: list[str] = field(default_factory=list)
    deleted_cache_keys: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def purged_objects(self) -> int:
        return len(self.deleted_keys)

    @property
    def purged_db_rows(self) -> int:
        return self.purged_images + self.purged_results + self.purged_sessions

    def as_dict(self) -> dict[str, Any]:
        effective_sessions = max(
            self.purged_sessions,
            self.purged_results,
            self.purged_images,
        )
        return {
            "cutoffUtc": self.cutoff_utc.isoformat(),
            "ttlMinutes": self.ttl_minutes,
            "bucket": self.bucket,
            "purgedSessions": effective_sessions,
            "deletedObjects": self.purged_objects,
            "purgedImages": self.purged_images,
            "hardDeletedImages": self.hard_deleted_images,
            "purgedResults": self.purged_results,
            "purgedObjects": self.purged_objects,
            "purgedDbRows": self.purged_db_rows,
            "deletedKeys": self.deleted_keys,
            "deletedCacheKeys": self.deleted_cache_keys,
            "errors": self.errors,
        }


def _scrub_temp_user_image_pii(img: TempUserImage, purged_at: datetime) -> None:
    """Zero PII columns on an expired TempUserImage row prior to hard-DELETE or FK retention."""
    img.ip_address = "0.0.0.0"
    img.sha256_hash = "0" * 64
    img.minio_object_key = ""
    img.user_id = None
    img.guest_session_id = None
    img.is_purged = True
    if img.purged_at is None:
        img.purged_at = purged_at


class TryOnAutoPurgeTask:
    """15-minute privacy auto-purge targeting MinIO `atelier-private-tryon`, Redis cache & `tryon_db`."""

    def __init__(
        self,
        *,
        db: TryOnDatabase | None = None,
        minio: MinioStorageClient | None = None,
        cache_quota: TryOnCacheQuota | None = None,
        private_bucket: str = "atelier-private-tryon",
        ttl_minutes: int = 15,
        retention_seconds: int | None = None,
        interval_seconds: int = 60,
        gradio_temp_dir: str | Path | None = None,
    ) -> None:
        self.db = db
        self.minio = minio
        self.cache_quota = cache_quota
        self.private_bucket = private_bucket
        self.retention_seconds = (
            max(60, int(retention_seconds))
            if retention_seconds is not None
            else max(60, int(ttl_minutes) * 60)
        )
        self.ttl_minutes = max(1, self.retention_seconds // 60)
        self.interval_seconds = interval_seconds
        self.gradio_temp_dir = Path(gradio_temp_dir) if gradio_temp_dir else None

        self._stop_event = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self.last_report: PurgeReport | None = None

    async def run_once(
        self,
        *,
        force_before_iso: str | None = None,
        session_id: str | None = None,
    ) -> PurgeReport:
        actual_now = utcnow()
        effective_now = _parse_iso_utc(force_before_iso) or actual_now
        cutoff_utc = effective_now - timedelta(seconds=self.retention_seconds)
        report = PurgeReport(
            cutoff_utc=effective_now,
            ttl_minutes=self.ttl_minutes,
            bucket=self.private_bucket,
        )

        expired_session_ids: set[str] = set()
        cache_keys_to_clear: set[str] = set()
        minio_outcomes: dict[str, bool] = {}

        async def _confirm_minio_deleted(obj_key: str) -> bool:
            """Delete `obj_key` in MinIO (or confirm 404 absent) BEFORE scrubbing DB keys."""
            if not obj_key or self.minio is None:
                return True
            if obj_key in minio_outcomes:
                return minio_outcomes[obj_key]
            try:
                exists = await self.minio.head_object(key=obj_key)
            except Exception as exc:
                report.errors.append(f"minio_head:{obj_key}:{exc.__class__.__name__}")
                minio_outcomes[obj_key] = False
                return False
            if not exists:
                minio_outcomes[obj_key] = True
                return True
            try:
                deleted = await self.minio.delete_object(key=obj_key)
            except Exception as exc:
                report.errors.append(f"minio_delete:{obj_key}:{exc.__class__.__name__}")
                minio_outcomes[obj_key] = False
                return False
            if deleted:
                if obj_key not in report.deleted_keys:
                    report.deleted_keys.append(obj_key)
                minio_outcomes[obj_key] = True
                return True
            report.errors.append(f"minio_delete:{obj_key}:returned_false")
            minio_outcomes[obj_key] = False
            return False

        async def _delete_intermediate_steps(sid: str) -> None:
            if self.minio is None or not sid:
                return
            for ext in ("webp", "jpg", "png"):
                await _confirm_minio_deleted(f"intermediate/{sid}_step1.{ext}")

        async def _hard_delete_unreferenced_images(
            db_sess: Any,
            candidates: dict[str, TempUserImage],
        ) -> None:
            if not candidates:
                return
            await db_sess.flush()
            cand_ids = list(candidates.keys())
            blocking_fk_ids: set[str] = set()
            for idx in range(0, len(cand_ids), PURGE_BATCH_SIZE):
                chunk = cand_ids[idx : idx + PURGE_BATCH_SIZE]
                rows = (
                    await db_sess.execute(
                        select(TryOnSession.temp_image_id).where(
                            TryOnSession.temp_image_id.in_(chunk)
                        )
                    )
                ).scalars().all()
                blocking_fk_ids.update(rows)
            for cand_id, cand_img in candidates.items():
                if cand_id not in blocking_fk_ids:
                    await db_sess.delete(cand_img)
                    report.hard_deleted_images += 1

        async def _collect_job_cache_hashes(db_sess: Any, sids: list[str]) -> None:
            for idx in range(0, len(sids), PURGE_BATCH_SIZE):
                chunk = sids[idx : idx + PURGE_BATCH_SIZE]
                jobs_rows = (
                    await db_sess.execute(
                        select(TryOnJob.cache_hash).where(TryOnJob.session_id.in_(chunk))
                    )
                ).scalars().all()
                for ch in jobs_rows:
                    if ch:
                        ch_str = str(ch)
                        cache_keys_to_clear.add(ch_str)
                        if not ch_str.startswith("tryon:"):
                            cache_keys_to_clear.add(f"tryon:v2:{ch_str}")

        # 1. Query & purge expired temp_user_images, tryon_results, and tryon_sessions in bounded batches
        if self.db is not None and (
            self.db.session_factory is not None or self.db._sync_pg_session_factory is not None
        ):
            try:
                if session_id:
                    async with self.db.session() as db_sess:
                        candidate_delete_images: dict[str, TempUserImage] = {}
                        confirmed_result_keys: set[str] = set()
                        all_sess_minio_ok = True

                        target_sess = await db_sess.get(TryOnSession, session_id)
                        img: TempUserImage | None = None
                        if target_sess is not None and target_sess.temp_image_id:
                            img = await db_sess.get(TempUserImage, target_sess.temp_image_id)
                            if img is not None:
                                if await _confirm_minio_deleted(img.minio_object_key):
                                    if not img.is_purged:
                                        report.purged_images += 1
                                    _scrub_temp_user_image_pii(img, actual_now)
                                    candidate_delete_images[img.id] = img
                                else:
                                    all_sess_minio_ok = False

                        res_rows = (
                            await db_sess.execute(
                                select(TryOnResult).where(TryOnResult.session_id == session_id)
                            )
                        ).scalars().all()
                        for res in res_rows:
                            if await _confirm_minio_deleted(res.result_object_key):
                                if res.result_object_key:
                                    confirmed_result_keys.add(res.result_object_key)
                                if not res.is_purged:
                                    res.is_purged = True
                                    report.purged_results += 1
                            else:
                                all_sess_minio_ok = False

                        await _delete_intermediate_steps(session_id)

                        if target_sess is not None and all_sess_minio_ok:
                            expired_session_ids.add(target_sess.id)
                            if not target_sess.is_purged:
                                target_sess.is_purged = True
                                target_sess.purged_at = actual_now
                                report.purged_sessions += 1
                            if target_sess.cache_key:
                                cache_keys_to_clear.add(target_sess.cache_key)

                        await _hard_delete_unreferenced_images(db_sess, candidate_delete_images)

                        if confirmed_result_keys:
                            shared_rows = (
                                await db_sess.execute(
                                    select(TryOnResult).where(
                                        TryOnResult.is_purged.is_(False),
                                        TryOnResult.result_object_key.in_(list(confirmed_result_keys)),
                                    )
                                )
                            ).scalars().all()
                            for srow in shared_rows:
                                srow.is_purged = True
                                expired_session_ids.add(srow.session_id)
                                report.purged_results += 1

                        if expired_session_ids:
                            await _collect_job_cache_hashes(db_sess, list(expired_session_ids))
                        await db_sess.commit()
                else:
                    confirmed_temp_img_ids: list[str] = []
                    extra_session_ids: set[str] = set()

                    # Batch 1: Unpurged expired TempUserImage (uses partial index 0003 `WHERE is_purged = false`)
                    last_img_id = ""
                    while True:
                        async with self.db.session() as db_sess:
                            stmt = select(TempUserImage).where(
                                TempUserImage.is_purged.is_(False),
                                or_(
                                    TempUserImage.expires_at <= effective_now,
                                    TempUserImage.created_at <= cutoff_utc,
                                ),
                            )
                            if last_img_id:
                                stmt = stmt.where(TempUserImage.id > last_img_id)
                            img_rows = (
                                await db_sess.execute(
                                    stmt.order_by(TempUserImage.id).limit(PURGE_BATCH_SIZE)
                                )
                            ).scalars().all()
                            if not img_rows:
                                break
                            last_img_id = img_rows[-1].id

                            batch_candidates: dict[str, TempUserImage] = {}
                            for img in img_rows:
                                if await _confirm_minio_deleted(img.minio_object_key):
                                    confirmed_temp_img_ids.append(img.id)
                                    report.purged_images += 1
                                    _scrub_temp_user_image_pii(img, actual_now)
                                    batch_candidates[img.id] = img

                            await _hard_delete_unreferenced_images(db_sess, batch_candidates)
                            await db_sess.commit()
                            if len(img_rows) < PURGE_BATCH_SIZE:
                                break

                    # Batch 2: Unpurged expired TryOnResult
                    last_res_id = ""
                    while True:
                        async with self.db.session() as db_sess:
                            res_stmt = select(TryOnResult).where(
                                TryOnResult.is_purged.is_(False),
                                or_(
                                    TryOnResult.expires_at <= effective_now,
                                    TryOnResult.created_at <= cutoff_utc,
                                ),
                            )
                            if last_res_id:
                                res_stmt = res_stmt.where(TryOnResult.id > last_res_id)
                            res_rows = (
                                await db_sess.execute(
                                    res_stmt.order_by(TryOnResult.id).limit(PURGE_BATCH_SIZE)
                                )
                            ).scalars().all()
                            if not res_rows:
                                break
                            last_res_id = res_rows[-1].id

                            confirmed_keys: set[str] = set()
                            for res in res_rows:
                                if await _confirm_minio_deleted(res.result_object_key):
                                    if res.result_object_key:
                                        confirmed_keys.add(res.result_object_key)
                                    res.is_purged = True
                                    extra_session_ids.add(res.session_id)
                                    expired_session_ids.add(res.session_id)
                                    report.purged_results += 1

                            if confirmed_keys:
                                shared_rows = (
                                    await db_sess.execute(
                                        select(TryOnResult).where(
                                            TryOnResult.is_purged.is_(False),
                                            TryOnResult.result_object_key.in_(list(confirmed_keys)),
                                        )
                                    )
                                ).scalars().all()
                                for srow in shared_rows:
                                    srow.is_purged = True
                                    extra_session_ids.add(srow.session_id)
                                    expired_session_ids.add(srow.session_id)
                                    report.purged_results += 1

                            await db_sess.commit()
                            if len(res_rows) < PURGE_BATCH_SIZE:
                                break

                    async def _purge_session_batch(db_sess: Any, sess_rows: list[TryOnSession]) -> None:
                        batch_img_candidates: dict[str, TempUserImage] = {}
                        batch_sids: list[str] = []
                        for srow in sess_rows:
                            timg_ok = True
                            if srow.temp_image_id and srow.temp_image_id not in batch_img_candidates:
                                timg = await db_sess.get(TempUserImage, srow.temp_image_id)
                                if timg is not None and not timg.is_purged:
                                    if await _confirm_minio_deleted(timg.minio_object_key):
                                        report.purged_images += 1
                                        _scrub_temp_user_image_pii(timg, actual_now)
                                        batch_img_candidates[timg.id] = timg
                                    else:
                                        timg_ok = False
                            if not timg_ok:
                                continue
                            await _delete_intermediate_steps(srow.id)
                            srow.is_purged = True
                            srow.purged_at = actual_now
                            expired_session_ids.add(srow.id)
                            batch_sids.append(srow.id)
                            report.purged_sessions += 1
                            if srow.cache_key:
                                cache_keys_to_clear.add(srow.cache_key)
                        await _hard_delete_unreferenced_images(db_sess, batch_img_candidates)
                        if batch_sids:
                            await _collect_job_cache_hashes(db_sess, batch_sids)

                    # Batch 3a: Unpurged expired TryOnSession by timestamps
                    last_sess_id = ""
                    while True:
                        async with self.db.session() as db_sess:
                            s_stmt = select(TryOnSession).where(
                                TryOnSession.is_purged.is_(False),
                                or_(
                                    TryOnSession.expires_at <= effective_now,
                                    TryOnSession.created_at <= cutoff_utc,
                                ),
                            )
                            if last_sess_id:
                                s_stmt = s_stmt.where(TryOnSession.id > last_sess_id)
                            sess_rows = (
                                await db_sess.execute(
                                    s_stmt.order_by(TryOnSession.id).limit(PURGE_BATCH_SIZE)
                                )
                            ).scalars().all()
                            if not sess_rows:
                                break
                            last_sess_id = sess_rows[-1].id
                            await _purge_session_batch(db_sess, list(sess_rows))
                            await db_sess.commit()
                            if len(sess_rows) < PURGE_BATCH_SIZE:
                                break

                    # Batch 3b: Cascade to unpurged sessions linked to purged results/temp_images (chunked <= 500)
                    extra_sids_list = sorted(extra_session_ids)
                    for idx in range(0, len(extra_sids_list), PURGE_BATCH_SIZE):
                        chunk = extra_sids_list[idx : idx + PURGE_BATCH_SIZE]
                        async with self.db.session() as db_sess:
                            sess_rows = (
                                await db_sess.execute(
                                    select(TryOnSession).where(
                                        TryOnSession.is_purged.is_(False),
                                        TryOnSession.id.in_(chunk),
                                    )
                                )
                            ).scalars().all()
                            if sess_rows:
                                await _purge_session_batch(db_sess, list(sess_rows))
                                await db_sess.commit()

                    for idx in range(0, len(confirmed_temp_img_ids), PURGE_BATCH_SIZE):
                        chunk = confirmed_temp_img_ids[idx : idx + PURGE_BATCH_SIZE]
                        async with self.db.session() as db_sess:
                            sess_rows = (
                                await db_sess.execute(
                                    select(TryOnSession).where(
                                        TryOnSession.is_purged.is_(False),
                                        TryOnSession.temp_image_id.in_(chunk),
                                    )
                                )
                            ).scalars().all()
                            if sess_rows:
                                await _purge_session_batch(db_sess, list(sess_rows))
                                await db_sess.commit()

                # Delete Redis cache keys & live job states
                if self.cache_quota is not None:
                    for ch in sorted(cache_keys_to_clear):
                        await self.cache_quota.delete_cached(ch)
                        report.deleted_cache_keys.append(
                            self.cache_quota.build_cache_redis_key(ch)
                        )
                    for sid in sorted(expired_session_ids):
                        await self.cache_quota.delete_job_state(sid)
            except Exception as exc:
                report.errors.append(f"tryon_db: {exc.__class__.__name__}: {exc}")

        # 2. Sweep orphaned MinIO files older than retention_seconds via Shield 5 (`StrictAutoPurge15Min`)
        if self.minio is not None and not session_id:
            try:
                purged_orphans = await StrictAutoPurge15Min.purge_expired_private_tryon_objects(
                    self.minio,
                    self.private_bucket,
                    retention_seconds=self.retention_seconds,
                    now=effective_now,
                )
                for obj_key in purged_orphans:
                    if obj_key not in report.deleted_keys:
                        report.deleted_keys.append(obj_key)
            except Exception as exc:
                report.errors.append(f"minio: {exc.__class__.__name__}")

        # 3. Sweep stale Gradio temporary files on D: drive (> 5 min old) via Shield 5
        if not session_id and self.gradio_temp_dir is not None:
            try:
                await asyncio.to_thread(
                    StrictAutoPurge15Min.cleanup_gradio_temp_dir,
                    self.gradio_temp_dir,
                    max_age_seconds=300.0,
                )
            except Exception as exc:
                report.errors.append(f"gradio_tmp: {exc.__class__.__name__}")

        self.last_report = report
        return report

    async def expire_session_for_test(
        self,
        *,
        session_id: str | None = None,
        temp_image_id: str | None = None,
    ) -> dict[str, Any]:
        """Dev/test helper: backdate expires_at by 20 minutes so run_once() purges immediately."""
        if self.db is None or self.db.session_factory is None:
            raise RuntimeError("TryOnDatabase is not initialized.")

        past = utcnow() - timedelta(minutes=max(self.ttl_minutes + 5, 20))
        expired_images = 0
        expired_results = 0
        target_image_ids: set[str] = set()
        target_result_keys: set[str] = set()

        async with self.db.session() as db_sess:
            if session_id:
                sess = await db_sess.get(TryOnSession, session_id)
                if sess is not None:
                    target_image_ids.add(sess.temp_image_id)
                res_row = (
                    await db_sess.execute(
                        select(TryOnResult).where(TryOnResult.session_id == session_id)
                    )
                ).scalar_one_or_none()
                if res_row is not None:
                    res_row.expires_at = past
                    expired_results += 1
                    if res_row.result_object_key:
                        target_result_keys.add(res_row.result_object_key)
                if target_result_keys:
                    related_results = (
                        await db_sess.execute(
                            select(TryOnResult).where(
                                TryOnResult.result_object_key.in_(list(target_result_keys))
                            )
                        )
                    ).scalars().all()
                    for rel in related_results:
                        if rel.session_id != session_id:
                            rel.expires_at = past
                            expired_results += 1

            if temp_image_id:
                target_image_ids.add(temp_image_id)

            if target_image_ids:
                imgs = (
                    await db_sess.execute(
                        select(TempUserImage).where(
                            TempUserImage.id.in_(list(target_image_ids))
                        )
                    )
                ).scalars().all()
                for img in imgs:
                    img.expires_at = past
                    expired_images += 1
            elif not session_id and not temp_image_id:
                imgs = (
                    await db_sess.execute(
                        select(TempUserImage).where(TempUserImage.is_purged.is_(False))
                    )
                ).scalars().all()
                for img in imgs:
                    img.expires_at = past
                    expired_images += 1
                results = (
                    await db_sess.execute(
                        select(TryOnResult).where(TryOnResult.is_purged.is_(False))
                    )
                ).scalars().all()
                for r in results:
                    r.expires_at = past
                    expired_results += 1

            await db_sess.commit()

        return {
            "sessionId": session_id,
            "tempImageId": temp_image_id,
            "expiredImages": expired_images,
            "expiredResults": expired_results,
            "backdatedTo": past.isoformat(),
        }

    async def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(
                    self._stop_event.wait(),
                    timeout=float(self.interval_seconds),
                )
            except asyncio.TimeoutError:
                try:
                    report = await self.run_once()
                    if report.purged_images or report.purged_results or report.deleted_keys:
                        logger.info(
                            "Auto-purge removed %d images, %d results, %d MinIO objects",
                            report.purged_images,
                            report.purged_results,
                            len(report.deleted_keys),
                        )
                except Exception as exc:
                    logger.warning("Auto-purge cycle encountered unexpected error: %s", exc)

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._stop_event.clear()
            self._task = asyncio.create_task(self._loop(), name="tryon-auto-purge")

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    def status_summary(self) -> dict[str, Any]:
        return {
            "enabled": self._task is not None and not self._task.done(),
            "shield": "StrictAutoPurge15Min",
            "targetBucket": self.private_bucket,
            "targetDatabase": "tryon_db",
            "ttlMinutes": self.ttl_minutes,
            "retentionSeconds": self.retention_seconds,
            "intervalSeconds": self.interval_seconds,
            "gradioTempDir": str(self.gradio_temp_dir) if self.gradio_temp_dir else None,
            "lastRun": self.last_report.as_dict() if self.last_report else None,
        }
