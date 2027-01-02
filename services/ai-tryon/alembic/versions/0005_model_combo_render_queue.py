"""Add model_combo_render_jobs and admin_prebake_batches tables for Tier-2 GPU priority queue.

Revision ID: 0005_model_combo_render_queue
Revises: 0004_sync_tryon_session_phase5_columns
Create Date: 2026-12-19 16:00:00
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "0005_model_combo_render_queue"
down_revision: Union[str, Sequence[str], None] = "0004_sync_tryon_session_phase5_columns"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_JOBS_TABLE = "model_combo_render_jobs"
_BATCHES_TABLE = "admin_prebake_batches"

_JSONB_COMPAT = sa.JSON().with_variant(
    postgresql.JSONB(astext_type=sa.Text()),
    "postgresql",
)

_JOBS_INDEXES: tuple[tuple[str, list[str]], ...] = (
    ("ix_model_combo_render_jobs_combo_hash", ["combo_hash"]),
    ("ix_model_combo_render_jobs_studio_model_id", ["studio_model_id"]),
    ("ix_model_combo_render_jobs_requested_by_user_id", ["requested_by_user_id"]),
    ("ix_model_combo_render_jobs_batch_id", ["batch_id"]),
    ("ix_model_combo_render_jobs_status", ["status"]),
    (
        "idx_model_combo_jobs_status_priority_created",
        ["status", "priority_class", "created_at"],
    ),
    ("idx_model_combo_jobs_user_status", ["requested_by_user_id", "status"]),
)

_BATCHES_INDEXES: tuple[tuple[str, list[str]], ...] = (
    ("ix_admin_prebake_batches_preset_id", ["preset_id"]),
    ("ix_admin_prebake_batches_studio_model_id", ["studio_model_id"]),
    ("ix_admin_prebake_batches_status", ["status"]),
    ("idx_admin_prebake_batches_model_status", ["studio_model_id", "status"]),
)


def _inspect_table(table_name: str) -> tuple[bool, bool, set[str]]:
    """Inspect whether table & indexes exist when connected to a live DB engine.

    Returns ``(inspected, table_exists, existing_indexes)``. In offline ``--sql`` mode
    ``sa.inspect(op.get_bind())`` raises ``NoInspectionAvailable``, so ``inspected`` is
    ``False`` and DDL statements are emitted unconditionally.
    """
    bind = op.get_bind()
    if bind is None:
        return False, False, set()
    try:
        inspector = sa.inspect(bind)
    except sa.exc.NoInspectionAvailable:
        return False, False, set()

    if not inspector.has_table(table_name):
        return True, False, set()

    existing_indexes = {
        str(idx["name"])
        for idx in inspector.get_indexes(table_name)
        if idx.get("name")
    }
    return True, True, existing_indexes


def upgrade() -> None:
    inspected_jobs, jobs_exists, jobs_indexes = _inspect_table(_JOBS_TABLE)
    if (not inspected_jobs) or (not jobs_exists):
        op.create_table(
            _JOBS_TABLE,
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("combo_hash", sa.String(length=64), nullable=False),
            sa.Column("studio_model_id", sa.String(length=36), nullable=False),
            sa.Column("priority_class", sa.String(length=32), nullable=False),
            sa.Column("requested_by_user_id", sa.String(length=64), nullable=True),
            sa.Column("batch_id", sa.String(length=36), nullable=True),
            sa.Column("slots_jsonb", _JSONB_COMPAT, nullable=False),
            sa.Column(
                "quality_mode",
                sa.String(length=16),
                nullable=False,
                server_default="fast",
            ),
            sa.Column(
                "status",
                sa.String(length=32),
                nullable=False,
                server_default="QUEUED",
            ),
            sa.Column("result_image_url", sa.Text(), nullable=True),
            sa.Column("combo_record_jsonb", _JSONB_COMPAT, nullable=True),
            sa.Column("error_code", sa.String(length=64), nullable=True),
            sa.Column("error_message", sa.Text(), nullable=True),
            sa.Column("render_duration_ms", sa.Integer(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
            sa.PrimaryKeyConstraint("id"),
        )
        jobs_indexes = set()

    for idx_name, cols in _JOBS_INDEXES:
        if (not inspected_jobs) or (idx_name not in jobs_indexes):
            op.create_index(idx_name, _JOBS_TABLE, cols, unique=False)

    inspected_batches, batches_exists, batches_indexes = _inspect_table(_BATCHES_TABLE)
    if (not inspected_batches) or (not batches_exists):
        op.create_table(
            _BATCHES_TABLE,
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("preset_id", sa.String(length=36), nullable=True),
            sa.Column("studio_model_id", sa.String(length=36), nullable=False),
            sa.Column(
                "total_combos",
                sa.Integer(),
                nullable=False,
                server_default="0",
            ),
            sa.Column(
                "completed_combos",
                sa.Integer(),
                nullable=False,
                server_default="0",
            ),
            sa.Column(
                "cached_skipped_combos",
                sa.Integer(),
                nullable=False,
                server_default="0",
            ),
            sa.Column(
                "failed_combos",
                sa.Integer(),
                nullable=False,
                server_default="0",
            ),
            sa.Column(
                "status",
                sa.String(length=24),
                nullable=False,
                server_default="QUEUED",
            ),
            sa.Column("job_ids_jsonb", _JSONB_COMPAT, nullable=False),
            sa.Column("created_by", sa.String(length=64), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("id"),
        )
        batches_indexes = set()

    for idx_name, cols in _BATCHES_INDEXES:
        if (not inspected_batches) or (idx_name not in batches_indexes):
            op.create_index(idx_name, _BATCHES_TABLE, cols, unique=False)


def downgrade() -> None:
    inspected_batches, batches_exists, batches_indexes = _inspect_table(_BATCHES_TABLE)
    if (not inspected_batches) or batches_exists:
        for idx_name, _cols in reversed(_BATCHES_INDEXES):
            if (not inspected_batches) or (idx_name in batches_indexes):
                op.drop_index(idx_name, table_name=_BATCHES_TABLE)
        op.drop_table(_BATCHES_TABLE)

    inspected_jobs, jobs_exists, jobs_indexes = _inspect_table(_JOBS_TABLE)
    if (not inspected_jobs) or jobs_exists:
        for idx_name, _cols in reversed(_JOBS_INDEXES):
            if (not inspected_jobs) or (idx_name in jobs_indexes):
                op.drop_index(idx_name, table_name=_JOBS_TABLE)
        op.drop_table(_JOBS_TABLE)
