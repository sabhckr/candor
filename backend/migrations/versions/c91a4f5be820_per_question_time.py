"""A question can carry its own time to answer

Revision ID: c91a4f5be820
Revises: b8e41d73a2c6
Create Date: 2026-12-24
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c91a4f5be820"
down_revision: str | Sequence[str] | None = "b8e41d73a2c6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    with op.batch_alter_table("question_versions", schema=None) as batch_op:
        batch_op.add_column(sa.Column("time_limit_seconds", sa.Integer(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    with op.batch_alter_table("question_versions", schema=None) as batch_op:
        batch_op.drop_column("time_limit_seconds")
