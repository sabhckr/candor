"""exam recordings: the candidate's camera and microphone during a written exam

Revision ID: c4d81b7e2f60
Revises: a7c3e91f0b42
Create Date: 2026-12-23 18:00:00.000000

A new table only: nothing existing changes, so the version before this one runs on it.
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "c4d81b7e2f60"
down_revision: Union[str, Sequence[str], None] = "a7c3e91f0b42"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "exam_recordings",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("org_id", sa.Uuid(), nullable=False),
        sa.Column("session_id", sa.Uuid(), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("mime_type", sa.String(length=80), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("chunk_count", sa.Integer(), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("storage_key", sa.String(length=300), nullable=True),
        sa.Column("wrapped_key", sa.String(length=200), nullable=False),
        sa.ForeignKeyConstraint(["org_id"], ["organizations.id"]),
        sa.ForeignKeyConstraint(["session_id"], ["exam_sessions.id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_exam_recordings_org_id", "exam_recordings", ["org_id"])
    op.create_index("ix_exam_recordings_session_id", "exam_recordings", ["session_id"])


def downgrade() -> None:
    op.drop_table("exam_recordings")
