"""Written exams: the question bank and exam definitions.

A question's content lives in immutable versions. Editing a question adds a version; an exam
pins the versions it uses, so a session and its report always show the wording the candidate
actually saw. Questions are archived, never deleted.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db import Base, utcnow
from app.models.enums import Difficulty, QuestionSelection, enum_column


class Question(Base):
    __tablename__ = "questions"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    # Topic and difficulty of the current version, kept here for filtering.
    topic: Mapped[str] = mapped_column(String(60), index=True)
    difficulty: Mapped[Difficulty] = mapped_column(enum_column(Difficulty))
    # Number of the current version (1-based).
    version: Mapped[int] = mapped_column(Integer, default=1)
    archived_at: Mapped[datetime | None] = mapped_column(nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)

    versions: Mapped[list[QuestionVersion]] = relationship(
        back_populates="question", order_by="QuestionVersion.version"
    )


class QuestionVersion(Base):
    """Immutable once written. `correct_index` never leaves the server for candidates."""

    __tablename__ = "question_versions"
    __table_args__ = (UniqueConstraint("question_id", "version"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    question_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("questions.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    topic: Mapped[str] = mapped_column(String(60))
    difficulty: Mapped[Difficulty] = mapped_column(enum_column(Difficulty))
    stem: Mapped[str] = mapped_column(Text)
    options: Mapped[list[str]] = mapped_column(JSON)
    correct_index: Mapped[int] = mapped_column(Integer)
    marks: Mapped[int] = mapped_column(Integer, default=1)
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)

    question: Mapped[Question] = relationship(back_populates="versions")


class Exam(Base):
    """A timed multiple-choice exam for a job role: an assessment type next to interviews."""

    __tablename__ = "exams"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    job_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("jobs.id"), index=True)
    title: Mapped[str] = mapped_column(String(200))
    duration_minutes: Mapped[int] = mapped_column(Integer)
    # The window in which candidates may start. Either end may be open.
    opens_at: Mapped[datetime | None] = mapped_column(nullable=True)
    closes_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # A label on the result ("Above / Below pass mark"), never a decision.
    pass_mark_percent: Mapped[int] = mapped_column(Integer, default=60)
    # None: each question carries its own marks. A number: every question is worth this.
    marks_per_question: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Marks taken off for a wrong answer; 0 means wrong answers only score zero.
    negative_marks: Mapped[float] = mapped_column(Float, default=0.0)
    selection: Mapped[QuestionSelection] = mapped_column(
        enum_column(QuestionSelection), default=QuestionSelection.FIXED
    )
    # {topic: how many questions to draw} when selection is per_topic.
    per_topic: Mapped[dict[str, int]] = mapped_column(JSON, default=dict)
    shuffle_questions: Mapped[bool] = mapped_column(Boolean, default=True)
    shuffle_options: Mapped[bool] = mapped_column(Boolean, default=True)
    # Validated by `app.schemas.exams.Safeguards`; the agreement lists exactly these.
    safeguards: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    archived_at: Mapped[datetime | None] = mapped_column(nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)

    questions: Mapped[list[ExamQuestion]] = relationship(
        cascade="all, delete-orphan", order_by="ExamQuestion.position"
    )


class ExamQuestion(Base):
    """A question version pinned to a fixed-list exam, in authoring order."""

    __tablename__ = "exam_questions"

    exam_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("exams.id", ondelete="CASCADE"), primary_key=True
    )
    question_version_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("question_versions.id"), primary_key=True
    )
    position: Mapped[int] = mapped_column(Integer, default=0)

    version: Mapped[QuestionVersion] = relationship()
