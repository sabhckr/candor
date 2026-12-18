"""exam sittings: the 10-second return rule and re-sits

Revision ID: a7c3e91f0b42
Revises: 3118804baed3
Create Date: 2026-12-18 12:00:00.000000

The new "terminated" sitting state needs no change here: exam states are stored as plain
strings of up to 32 characters, without a database check constraint.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "a7c3e91f0b42"
down_revision: Union[str, Sequence[str], None] = "3118804baed3"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("exam_sessions") as b:
        b.add_column(sa.Column("away_since", sa.DateTime(timezone=True), nullable=True))
        b.add_column(sa.Column("away_reason", sa.String(length=20), nullable=True))
        b.add_column(sa.Column("termination", sa.JSON(), nullable=True))
        b.add_column(sa.Column("resit_requested_at", sa.DateTime(timezone=True), nullable=True))
        b.add_column(sa.Column("resit_note", sa.Text(), nullable=True))
        b.add_column(sa.Column("resit_session_id", sa.Uuid(), nullable=True))
        b.add_column(sa.Column("resit_of_id", sa.Uuid(), nullable=True))
        b.create_foreign_key(
            "fk_exam_sessions_resit_session_id", "exam_sessions", ["resit_session_id"], ["id"]
        )
        b.create_foreign_key(
            "fk_exam_sessions_resit_of_id", "exam_sessions", ["resit_of_id"], ["id"]
        )
        b.create_index("ix_exam_sessions_resit_of_id", ["resit_of_id"])


def downgrade() -> None:
    with op.batch_alter_table("exam_sessions") as b:
        b.drop_index("ix_exam_sessions_resit_of_id")
        b.drop_constraint("fk_exam_sessions_resit_of_id", type_="foreignkey")
        b.drop_constraint("fk_exam_sessions_resit_session_id", type_="foreignkey")
        for col in (
            "resit_of_id",
            "resit_session_id",
            "resit_note",
            "resit_requested_at",
            "termination",
            "away_reason",
            "away_since",
        ):
            b.drop_column(col)
