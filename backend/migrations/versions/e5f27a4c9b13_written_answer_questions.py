"""written answer questions: a question kind, written answers and marks awarded by a person

Revision ID: e5f27a4c9b13
Revises: c4d81b7e2f60
Create Date: 2026-12-24 11:05:00.000000

Existing questions become `choice`, which is what they already were, so the version before
this one runs on it. `question_versions.correct_index` becomes nullable because a written
question has no correct answer to store; existing rows keep theirs. No row is rewritten, so
the append-only trigger on `question_versions` is not touched.
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "e5f27a4c9b13"
down_revision: Union[str, Sequence[str], None] = "c4d81b7e2f60"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("questions") as b:
        b.add_column(
            sa.Column("kind", sa.String(length=32), nullable=False, server_default="choice")
        )
    op.create_index("ix_questions_kind", "questions", ["kind"])

    with op.batch_alter_table("question_versions") as b:
        b.add_column(
            sa.Column("kind", sa.String(length=32), nullable=False, server_default="choice")
        )
        b.add_column(sa.Column("guidance", sa.Text(), nullable=False, server_default=""))
        b.add_column(sa.Column("max_words", sa.Integer(), nullable=True))
        # A written question has no correct answer.
        b.alter_column("correct_index", existing_type=sa.Integer(), nullable=True)

    with op.batch_alter_table("exam_answers") as b:
        b.add_column(sa.Column("text", sa.Text(), nullable=True))

    op.create_table(
        "exam_answer_marks",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("session_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("awarded_marks", sa.Float(), nullable=False),
        sa.Column("note", sa.Text(), nullable=False),
        sa.Column("marked_by", sa.Uuid(), nullable=False),
        sa.Column("marked_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["session_id"], ["exam_sessions.id"]),
        sa.ForeignKeyConstraint(["marked_by"], ["users.id"]),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("session_id", "position"),
    )
    op.create_index("ix_exam_answer_marks_session_id", "exam_answer_marks", ["session_id"])

    with op.batch_alter_table("exam_results") as b:
        b.add_column(
            sa.Column("awaiting_marking", sa.Integer(), nullable=False, server_default="0")
        )
        b.add_column(
            sa.Column("written_total_marks", sa.Float(), nullable=False, server_default="0")
        )


def downgrade() -> None:
    with op.batch_alter_table("exam_results") as b:
        b.drop_column("written_total_marks")
        b.drop_column("awaiting_marking")

    op.drop_index("ix_exam_answer_marks_session_id", table_name="exam_answer_marks")
    op.drop_table("exam_answer_marks")

    with op.batch_alter_table("exam_answers") as b:
        b.drop_column("text")

    with op.batch_alter_table("question_versions") as b:
        # Written questions cannot survive the column becoming NOT NULL again.
        op.execute("DELETE FROM question_versions WHERE kind = 'written'")
        b.alter_column("correct_index", existing_type=sa.Integer(), nullable=False)
        b.drop_column("max_words")
        b.drop_column("guidance")
        b.drop_column("kind")

    op.drop_index("ix_questions_kind", table_name="questions")
    with op.batch_alter_table("questions") as b:
        b.drop_column("kind")
