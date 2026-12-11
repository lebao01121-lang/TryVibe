"""Sync 7 Phase-5 tryon_sessions columns and cache_key index with SQLAlchemy TryOnSession model.

Revision ID: 0004_sync_tryon_session_phase5_columns
Revises: 0003_phase6_unpurged_index
Create Date: 2026-12-11 10:50:00
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0004_sync_tryon_session_phase5_columns"
down_revision: Union[str, Sequence[str], None] = "0003_phase6_unpurged_index"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE_NAME = "tryon_sessions"
_CACHE_KEY_INDEX = "ix_tryon_sessions_cache_key"


def _inspect_table(table_name: str) -> tuple[bool, set[str], set[str]]:
    """Inspect existing columns and indexes when connected to a live DB engine.

    Returns ``(inspected, columns, indexes)``. In Alembic offline ``--sql`` mode
    ``sa.inspect(op.get_bind())`` raises ``NoInspectionAvailable``, in which case
    ``inspected`` is ``False`` so DDL statements are still emitted unconditionally.
    """
    bind = op.get_bind()
    if bind is None:
        return False, set(), set()
    try:
        inspector = sa.inspect(bind)
    except sa.exc.NoInspectionAvailable:
        return False, set(), set()

    if not inspector.has_table(table_name):
        return True, set(), set()

    existing_columns = {str(col["name"]) for col in inspector.get_columns(table_name)}
    existing_indexes = {
        str(idx["name"])
        for idx in inspector.get_indexes(table_name)
        if idx.get("name")
    }
    return True, existing_columns, existing_indexes


def _phase5_columns() -> tuple[sa.Column[object], ...]:
    return (
        sa.Column("provider_display_badge", sa.String(length=96), nullable=True),
        sa.Column("error_code", sa.String(length=64), nullable=True),
        sa.Column("cache_key", sa.String(length=128), nullable=True),
        sa.Column(
            "lighting_preset",
            sa.String(length=32),
            nullable=True,
            server_default="atelier",
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "is_purged",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
        sa.Column("purged_at", sa.DateTime(timezone=True), nullable=True),
    )


def upgrade() -> None:
    inspected, existing_columns, existing_indexes = _inspect_table(_TABLE_NAME)
    columns_to_add = [
        column
        for column in _phase5_columns()
        if (not inspected) or (column.name not in existing_columns)
    ]

    if columns_to_add:
        with op.batch_alter_table(_TABLE_NAME) as batch_op:
            for column in columns_to_add:
                batch_op.add_column(column)

    if (not inspected) or (_CACHE_KEY_INDEX not in existing_indexes):
        op.create_index(
            _CACHE_KEY_INDEX,
            _TABLE_NAME,
            ["cache_key"],
            unique=False,
        )


def downgrade() -> None:
    inspected, existing_columns, existing_indexes = _inspect_table(_TABLE_NAME)

    if (not inspected) or (_CACHE_KEY_INDEX in existing_indexes):
        op.drop_index(_CACHE_KEY_INDEX, table_name=_TABLE_NAME)

    drop_order = (
        "purged_at",
        "is_purged",
        "expires_at",
        "lighting_preset",
        "cache_key",
        "error_code",
        "provider_display_badge",
    )
    columns_to_drop = [
        column_name
        for column_name in drop_order
        if (not inspected) or (column_name in existing_columns)
    ]

    if columns_to_drop:
        with op.batch_alter_table(_TABLE_NAME) as batch_op:
            for column_name in columns_to_drop:
                batch_op.drop_column(column_name)
