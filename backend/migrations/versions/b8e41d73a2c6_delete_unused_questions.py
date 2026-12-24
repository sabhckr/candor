"""Let a question nobody has sat be deleted outright

Revision ID: b8e41d73a2c6
Revises: e5f27a4c9b13
Create Date: 2026-12-24

The question bank archives, because exams pin a question *version* and reports show what
was actually asked. But a question that no exam pins and no candidate was ever served has
nothing behind it, and leaving a typo or a duplicate in the bank for ever helps nobody.

`question_versions` keeps its own guard instead of the shared one: an UPDATE is still
impossible, and a DELETE goes through only while `candor.delete_unused_questions` is set
for the transaction, which only `exams.delete_questions` does, after checking that nothing
references the version. The shared `candor_reject_mutation` is untouched, so audit events
and consent records stay append-only with no way around them at all.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "b8e41d73a2c6"
down_revision: str | Sequence[str] | None = "e5f27a4c9b13"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

GUARD = """
CREATE FUNCTION candor_question_versions_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('candor.delete_unused_questions', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'question_versions is append-only';
END;
$$ LANGUAGE plpgsql;
"""


def upgrade() -> None:
    """Upgrade schema."""
    if op.get_bind().dialect.name != "postgresql":
        return
    op.execute(GUARD)
    op.execute("DROP TRIGGER question_versions_append_only ON question_versions")
    op.execute(
        "CREATE TRIGGER question_versions_append_only BEFORE UPDATE OR DELETE ON "
        "question_versions FOR EACH ROW EXECUTE FUNCTION candor_question_versions_guard()"
    )


def downgrade() -> None:
    """Downgrade schema."""
    if op.get_bind().dialect.name != "postgresql":
        return
    op.execute("DROP TRIGGER question_versions_append_only ON question_versions")
    op.execute(
        "CREATE TRIGGER question_versions_append_only BEFORE UPDATE OR DELETE ON "
        "question_versions FOR EACH ROW EXECUTE FUNCTION candor_reject_mutation()"
    )
    op.execute("DROP FUNCTION candor_question_versions_guard()")
