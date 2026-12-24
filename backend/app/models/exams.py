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
    BigInteger,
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
from app.models.enums import (
    Difficulty,
    EmailStatus,
    ExamState,
    JobStatus,
    QuestionKind,
    QuestionSelection,
    enum_column,
)


class Question(Base):
    __tablename__ = "questions"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    # Topic, kind and difficulty of the current version, kept here for filtering.
    topic: Mapped[str] = mapped_column(String(60), index=True)
    kind: Mapped[QuestionKind] = mapped_column(
        enum_column(QuestionKind), default=QuestionKind.CHOICE, index=True
    )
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
    """Immutable once written. `correct_index` and `guidance` never leave the server for
    candidates.

    A choice question carries its options and the index of the correct one. A written
    question carries no options and no correct answer: there is nothing for the server to
    compare an answer against, so only a person can mark it.
    """

    __tablename__ = "question_versions"
    __table_args__ = (UniqueConstraint("question_id", "version"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    question_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("questions.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    topic: Mapped[str] = mapped_column(String(60))
    kind: Mapped[QuestionKind] = mapped_column(
        enum_column(QuestionKind), default=QuestionKind.CHOICE
    )
    difficulty: Mapped[Difficulty] = mapped_column(enum_column(Difficulty))
    stem: Mapped[str] = mapped_column(Text)
    # Choice questions only; an empty list for a written question.
    options: Mapped[list[str]] = mapped_column(JSON, default=list)
    # Choice questions only; None for a written question.
    correct_index: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Written questions only: the mark scheme shown to whoever marks the answer. Never sent
    # to a candidate, and never used to mark anything automatically.
    guidance: Mapped[str] = mapped_column(Text, default="")
    # Written questions only: a word limit shown to the candidate, or None for no limit.
    max_words: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # This question's own time to answer, in seconds, counted from when the candidate first
    # opens it. None means the exam's own clock is the only limit.
    time_limit_seconds: Mapped[int | None] = mapped_column(Integer, nullable=True)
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


class ExamSession(Base):
    """One candidate's sitting of one exam. Exactly one per assessment (unique), so an
    invitation link can never create a second sitting."""

    __tablename__ = "exam_sessions"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), unique=True)
    exam_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exams.id"), index=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    state: Mapped[ExamState] = mapped_column(enum_column(ExamState), default=ExamState.INVITED)
    state_changed_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    # Short code shown in the watermark and on reports (not a credential).
    code: Mapped[str] = mapped_column(String(12), index=True)
    approved_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # The server's clock decides the exam; the candidate's computer only displays it.
    started_at: Mapped[datetime | None] = mapped_column(nullable=True)
    deadline_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # A screen-share pause stops the clock, up to an allowance for the whole sitting.
    paused_at: Mapped[datetime | None] = mapped_column(nullable=True)
    pause_reason: Mapped[str | None] = mapped_column(String(40), nullable=True)
    pause_used_ms: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), default=0
    )
    # Set by HR to let a sitting continue after the pause allowance ran out.
    continue_allowed: Mapped[bool] = mapped_column(Boolean, default=False)
    # Time HR added back, with an audited reason.
    extra_time_ms: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), default=0
    )
    submitted_at: Mapped[datetime | None] = mapped_column(nullable=True)
    ended_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # What this candidate was served: [{"version_id": "...", "options": [2, 0, 1, 3]}, ...],
    # where "options" maps shown position to the option's index in the question version.
    served: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(nullable=True)
    connection_lost: Mapped[bool] = mapped_column(Boolean, default=False)
    # Required checks HR allowed to be skipped: {"device_check": "<exception id>"}.
    exceptions: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    # The 10-second return rule: when the candidate left the exam and how (full screen,
    # hidden, focus, screen share, camera, microphone). Cleared when they come back in time.
    away_since: Mapped[datetime | None] = mapped_column(nullable=True)
    away_reason: Mapped[str | None] = mapped_column(String(20), nullable=True)
    # Why the sitting was ended by the rule: {"reason", "left_at", "ended_at"}.
    termination: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # The candidate asked for a new sitting; HR decides.
    resit_requested_at: Mapped[datetime | None] = mapped_column(nullable=True)
    resit_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    # A new sitting HR gave in place of this one, and the sitting this one replaces.
    resit_session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("exam_sessions.id"), nullable=True
    )
    resit_of_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("exam_sessions.id"), nullable=True, index=True
    )
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class ApprovalToken(Base):
    """A one-time email approval link. Only the token's digest is stored."""

    __tablename__ = "approval_tokens"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    candidate_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("candidates.id"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column()
    used_at: Mapped[datetime | None] = mapped_column(nullable=True)
    superseded_at: Mapped[datetime | None] = mapped_column(nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class JobRecord(Base):
    """Background work, queued in the same transaction as the change that needs it."""

    __tablename__ = "job_queue"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    kind: Mapped[str] = mapped_column(String(60))
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    status: Mapped[JobStatus] = mapped_column(
        enum_column(JobStatus), default=JobStatus.QUEUED, index=True
    )
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    max_attempts: Mapped[int] = mapped_column(Integer, default=5)
    run_at: Mapped[datetime] = mapped_column(default=utcnow, index=True)
    locked_at: Mapped[datetime | None] = mapped_column(nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    finished_at: Mapped[datetime | None] = mapped_column(nullable=True)


class EmailMessage(Base):
    """Delivery record of one email. The body is not stored: it can contain a one-time link."""

    __tablename__ = "email_messages"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    interview_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("interviews.id"), nullable=True, index=True
    )
    template: Mapped[str] = mapped_column(String(40))
    to_email: Mapped[str] = mapped_column(String(320))
    subject: Mapped[str] = mapped_column(String(300), default="")
    status: Mapped[EmailStatus] = mapped_column(
        enum_column(EmailStatus), default=EmailStatus.QUEUED
    )
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    error: Mapped[str | None] = mapped_column(String(300), nullable=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    sent_at: Mapped[datetime | None] = mapped_column(nullable=True)


class ExamAnswer(Base):
    """The current answer to one served question. Its history is in `session_events`.

    A choice question sets `option_index`; a written question sets `text`. Exactly one of
    the two is used, decided by the served question's kind.
    """

    __tablename__ = "exam_answers"
    __table_args__ = (UniqueConstraint("session_id", "position"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    # Index into the sitting's `served` list.
    position: Mapped[int] = mapped_column(Integer)
    # Index of the chosen option in the question version (not the shuffled position);
    # None when the candidate cleared the answer.
    option_index: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Written questions only: what the candidate wrote, or None when they cleared it. The
    # text is never copied into the append-only activity record, which keeps only its length.
    text: Mapped[str | None] = mapped_column(Text, nullable=True)
    changes: Mapped[int] = mapped_column(Integer, default=0)
    saved_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class ExamAnswerMark(Base):
    """What a person awarded for one written answer. Never set by the system: the server
    cannot judge a written answer, so a sitting with written questions is not fully marked
    until a person has marked every one of them."""

    __tablename__ = "exam_answer_marks"
    __table_args__ = (UniqueConstraint("session_id", "position"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    # Index into the sitting's `served` list, matching `ExamAnswer.position`.
    position: Mapped[int] = mapped_column(Integer)
    awarded_marks: Mapped[float] = mapped_column(Float)
    note: Mapped[str] = mapped_column(Text, default="")
    marked_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    marked_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class SessionEvent(Base):
    """Append-only activity record of a sitting. `client_event_id` is unique per sitting, so
    a retried request never stores an event twice."""

    __tablename__ = "session_events"
    __table_args__ = (UniqueConstraint("session_id", "client_event_id"),)

    id: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True
    )
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    type: Mapped[str] = mapped_column(String(40))
    # Server time is the order of record; the client's time is kept when it sent one.
    at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
    client_at: Mapped[datetime | None] = mapped_column(nullable=True)
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    client_event_id: Mapped[str] = mapped_column(String(64))


class EvidenceItem(Base):
    """An encrypted still: a camera snapshot or the identity photo. Each has its own key,
    wrapped by the server's master key, exactly as recordings do. Rows and files are
    hard-deleted by the retention job."""

    __tablename__ = "evidence_items"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    kind: Mapped[str] = mapped_column(String(20))  # "snapshot" | "id_photo"
    mime_type: Mapped[str] = mapped_column(String(40))
    size_bytes: Mapped[int] = mapped_column(Integer)
    wrapped_key: Mapped[str] = mapped_column(String(200))
    storage_key: Mapped[str] = mapped_column(String(300))
    captured_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False, index=True)


class RetentionLog(Base):
    """What the retention job deleted: counts only, never the content."""

    __tablename__ = "retention_log"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    kind: Mapped[str] = mapped_column(String(20))
    deleted: Mapped[int] = mapped_column(Integer)
    older_than: Mapped[datetime] = mapped_column()
    ran_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class ExamException(Base):
    """HR allowed a sitting to go on although a required check failed. Always with a reason."""

    __tablename__ = "exam_exceptions"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    check: Mapped[str] = mapped_column(String(40))
    reason: Mapped[str] = mapped_column(Text)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class ExamResult(Base):
    """Marked by the server when a sitting is submitted or its time runs out.

    The server marks choice questions only. `awaiting_marking` counts written answers no
    one has marked yet; while it is above zero the marks and percentage cover part of the
    paper, and `above_pass_mark` is not meaningful until it reaches zero.
    """

    __tablename__ = "exam_results"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), unique=True)
    correct: Mapped[int] = mapped_column(Integer)
    wrong: Mapped[int] = mapped_column(Integer)
    unanswered: Mapped[int] = mapped_column(Integer)
    marks: Mapped[float] = mapped_column(Float)
    minus_marks: Mapped[float] = mapped_column(Float, default=0.0)
    total_marks: Mapped[float] = mapped_column(Float)
    percent: Mapped[float] = mapped_column(Float)
    # A label only ("Above pass mark" / "Below pass mark"). Never a decision.
    above_pass_mark: Mapped[bool] = mapped_column(Boolean)
    # Written questions: how many answers are still waiting for a person to mark them, and
    # the marks available from written questions in this paper.
    awaiting_marking: Mapped[int] = mapped_column(Integer, default=0)
    written_total_marks: Mapped[float] = mapped_column(Float, default=0.0)
    per_topic: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    timing: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    marked_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)


class ExamReview(Base):
    """What people concluded: notes, the identity comparison and the decision. Nothing here
    is ever set by the system."""

    __tablename__ = "exam_reviews"

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), unique=True)
    notes: Mapped[str] = mapped_column(Text, default="")
    # None means "Waiting for HR".
    decision: Mapped[str | None] = mapped_column(String(20), nullable=True)
    decided_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    decided_at: Mapped[datetime | None] = mapped_column(nullable=True)
    identity_result: Mapped[str | None] = mapped_column(String(20), nullable=True)
    identity_note: Mapped[str] = mapped_column(Text, default="")
    identity_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    identity_at: Mapped[datetime | None] = mapped_column(nullable=True)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, nullable=False)
