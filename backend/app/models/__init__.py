"""ORM models. Import everything here so Alembic autogenerate sees all tables."""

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
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db import Base, utcnow
from app.models.enums import (
    AccommodationKind,
    ActorType,
    AssessmentKind,
    ConsentAction,
    DataRequestKind,
    EndReason,
    InterviewMode,
    InterviewStatus,
    LiveSessionStatus,
    Provenance,
    RecordingStatus,
    RequestStatus,
    ReviewStatus,
    Role,
    SignalKind,
    enum_column,
)


def _pk() -> Mapped[uuid.UUID]:
    return mapped_column(primary_key=True, default=uuid.uuid4)


def _created() -> Mapped[datetime]:
    return mapped_column(default=utcnow, nullable=False)


# --------------------------------------------------------------------- tenancy & staff


class Organization(Base):
    __tablename__ = "organizations"

    id: Mapped[uuid.UUID] = _pk()
    name: Mapped[str] = mapped_column(String(200))
    slug: Mapped[str] = mapped_column(String(80), unique=True)
    # Days after interview completion before media/analytics are purged.
    retention_days: Mapped[int] = mapped_column(Integer, default=90)
    created_at: Mapped[datetime] = _created()


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    email: Mapped[str] = mapped_column(String(320), unique=True)
    full_name: Mapped[str] = mapped_column(String(200))
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[Role] = mapped_column(enum_column(Role))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = _created()
    last_login_at: Mapped[datetime | None] = mapped_column(nullable=True)

    org: Mapped[Organization] = relationship()


class StaffSession(Base):
    __tablename__ = "staff_sessions"

    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    csrf_token: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column()
    revoked_at: Mapped[datetime | None] = mapped_column(nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(400), nullable=True)

    user: Mapped[User] = relationship()


# --------------------------------------------------------------------- hiring


class Job(Base):
    __tablename__ = "jobs"

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    title: Mapped[str] = mapped_column(String(200))
    department: Mapped[str | None] = mapped_column(String(120), nullable=True)
    description: Mapped[str] = mapped_column(Text, default="")
    requirements: Mapped[list[str]] = mapped_column(JSON, default=list)
    is_open: Mapped[bool] = mapped_column(Boolean, default=True)
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created()

    competencies: Mapped[list[Competency]] = relationship(
        back_populates="job", cascade="all, delete-orphan", order_by="Competency.position"
    )


class Competency(Base):
    """A rubric criterion. Every candidate for a job is assessed on the same set."""

    __tablename__ = "competencies"

    id: Mapped[uuid.UUID] = _pk()
    job_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(120))
    description: Mapped[str] = mapped_column(Text, default="")
    weight: Mapped[int] = mapped_column(Integer, default=1)
    position: Mapped[int] = mapped_column(Integer, default=0)

    job: Mapped[Job] = relationship(back_populates="competencies")


class Candidate(Base):
    __tablename__ = "candidates"
    __table_args__ = (UniqueConstraint("org_id", "email"),)

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    full_name: Mapped[str] = mapped_column(String(200))
    email: Mapped[str] = mapped_column(String(320))
    created_at: Mapped[datetime] = _created()
    # Set when personal data has been erased following a deletion request.
    erased_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # The position the candidate applied for, as given on import (free text).
    applied_position: Mapped[str | None] = mapped_column(String(200), nullable=True)


class Interview(Base):
    __tablename__ = "interviews"

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    job_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("jobs.id"), index=True)
    candidate_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("candidates.id"), index=True)
    scheduled_start: Mapped[datetime] = mapped_column()
    duration_minutes: Mapped[int] = mapped_column(Integer, default=45)
    mode: Mapped[InterviewMode] = mapped_column(
        enum_column(InterviewMode), default=InterviewMode.MONITORED
    )
    status: Mapped[InterviewStatus] = mapped_column(
        enum_column(InterviewStatus), default=InterviewStatus.SCHEDULED
    )
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created()
    # Optional setup checks the hiring team enabled (notice keys, e.g. "screen_share").
    # For an exam sitting: the exam categories of the agreement that its safeguards need.
    setup_checks: Mapped[list[str]] = mapped_column(JSON, default=list)
    # This table holds every assessment of a candidate: interviews and exam sittings. An
    # exam sitting reuses the invitation, agreement, device check, accommodation and
    # privacy-centre code unchanged; its own state lives in `exam_sessions`.
    kind: Mapped[AssessmentKind] = mapped_column(
        enum_column(AssessmentKind), default=AssessmentKind.INTERVIEW, server_default="interview"
    )
    exam_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("exams.id"), nullable=True, index=True
    )

    org: Mapped[Organization] = relationship()
    job: Mapped[Job] = relationship()
    candidate: Mapped[Candidate] = relationship()
    interviewers: Mapped[list[User]] = relationship(secondary="interview_interviewers")


class InterviewInterviewer(Base):
    __tablename__ = "interview_interviewers"

    interview_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("interviews.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)


# --------------------------------------------------------------------- candidate access


class Invitation(Base):
    __tablename__ = "invitations"

    id: Mapped[uuid.UUID] = _pk()
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column()
    first_opened_at: Mapped[datetime | None] = mapped_column(nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(nullable=True)

    interview: Mapped[Interview] = relationship()


class CandidateSession(Base):
    __tablename__ = "candidate_sessions"

    id: Mapped[uuid.UUID] = _pk()
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    invitation_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("invitations.id"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    csrf_token: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column()
    revoked_at: Mapped[datetime | None] = mapped_column(nullable=True)

    interview: Mapped[Interview] = relationship()


# --------------------------------------------------------------------- consent & privacy


class MonitoringNotice(Base):
    """An immutable, versioned monitoring disclosure. Consent records pin the exact text."""

    __tablename__ = "monitoring_notices"
    __table_args__ = (UniqueConstraint("version"),)

    id: Mapped[uuid.UUID] = _pk()
    version: Mapped[str] = mapped_column(String(40))
    body: Mapped[dict[str, Any]] = mapped_column(JSON)
    sha256: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = _created()


class ConsentRecord(Base):
    """Append-only. The current state for an interview is its latest record."""

    __tablename__ = "consent_records"

    id: Mapped[uuid.UUID] = _pk()
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    candidate_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("candidates.id"), index=True)
    notice_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("monitoring_notices.id"))
    notice_sha256: Mapped[str] = mapped_column(String(64))
    action: Mapped[ConsentAction] = mapped_column(enum_column(ConsentAction))
    # {scope_key: bool} for every scope in the notice.
    decisions: Mapped[dict[str, bool]] = mapped_column(JSON)
    ip_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(400), nullable=True)
    created_at: Mapped[datetime] = _created()


class AccommodationRequest(Base):
    __tablename__ = "accommodation_requests"

    id: Mapped[uuid.UUID] = _pk()
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    kind: Mapped[AccommodationKind] = mapped_column(enum_column(AccommodationKind))
    details: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[RequestStatus] = mapped_column(
        enum_column(RequestStatus), default=RequestStatus.OPEN
    )
    resolution_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolved_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = _created()
    resolved_at: Mapped[datetime | None] = mapped_column(nullable=True)


class DataRequest(Base):
    __tablename__ = "data_requests"

    id: Mapped[uuid.UUID] = _pk()
    candidate_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("candidates.id"), index=True)
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"))
    kind: Mapped[DataRequestKind] = mapped_column(enum_column(DataRequestKind))
    status: Mapped[RequestStatus] = mapped_column(
        enum_column(RequestStatus), default=RequestStatus.OPEN
    )
    created_at: Mapped[datetime] = _created()
    resolved_at: Mapped[datetime | None] = mapped_column(nullable=True)


class DeviceCheck(Base):
    """Results the candidate's browser measured during the pre-interview check."""

    __tablename__ = "device_checks"

    id: Mapped[uuid.UUID] = _pk()
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    results: Mapped[dict[str, Any]] = mapped_column(JSON)
    ready: Mapped[bool] = mapped_column(Boolean)
    created_at: Mapped[datetime] = _created()


# --------------------------------------------------------------------- live interviews
#
# Time inside a live session is `t_ms`: milliseconds since the session opened, on the
# server's clock. Clients are told their offset when they join and send monotonic times
# relative to it, so video, transcript, signals and observations share one timeline.


class LiveSession(Base):
    """One opening of the interview room. An interview normally has exactly one."""

    __tablename__ = "live_sessions"
    __table_args__ = (
        # At most one open room per interview, enforced by the database.
        Index(
            "uq_live_session_open",
            "interview_id",
            unique=True,
            postgresql_where=text("status = 'open'"),
            sqlite_where=text("status = 'open'"),
        ),
    )

    id: Mapped[uuid.UUID] = _pk()
    interview_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("interviews.id"), index=True)
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    status: Mapped[LiveSessionStatus] = mapped_column(
        enum_column(LiveSessionStatus), default=LiveSessionStatus.OPEN
    )
    opened_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    started_at: Mapped[datetime] = _created()
    candidate_joined_at: Mapped[datetime | None] = mapped_column(nullable=True)
    ended_at: Mapped[datetime | None] = mapped_column(nullable=True)
    end_reason: Mapped[EndReason | None] = mapped_column(enum_column(EndReason), nullable=True)

    interview: Mapped[Interview] = relationship()


class CompanionDevice(Base):
    """A device the candidate paired for a setup check: the desktop app-check helper or the
    phone companion page. Its credential is a random token stored only as a digest."""

    __tablename__ = "companion_devices"

    id: Mapped[uuid.UUID] = _pk()
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("live_sessions.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(String(20))  # "app_check" | "phone"
    # Desktop helper: a short pairing code the candidate types into the helper (digest).
    code_digest: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    code_expires_at: Mapped[datetime | None] = mapped_column(nullable=True)
    token_digest: Mapped[str | None] = mapped_column(String(64), nullable=True, unique=True)
    paired_at: Mapped[datetime | None] = mapped_column(nullable=True)
    last_seen_at: Mapped[datetime | None] = mapped_column(nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # What the device said about itself: {"os": "macOS", "helper": "1.0"} or a phone's UA.
    info: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    # Last reported state, to report only changes: {"apps": [...]} or {"visible": true}.
    state: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = _created()


class SignalSample(Base):
    """A per-second summary measured on the candidate's device. Never images or audio."""

    __tablename__ = "signal_samples"
    __table_args__ = (Index("ix_signal_session_kind_t", "session_id", "kind", "t_ms"),)

    id: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True
    )
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("live_sessions.id"))
    kind: Mapped[SignalKind] = mapped_column(enum_column(SignalKind))
    t_ms: Mapped[int] = mapped_column(Integer)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)


class TranscriptSegment(Base):
    __tablename__ = "transcript_segments"
    __table_args__ = (Index("ix_transcript_session_t", "session_id", "start_ms"),)

    id: Mapped[uuid.UUID] = _pk()
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("live_sessions.id"))
    speaker: Mapped[str] = mapped_column(String(20), default="candidate")
    start_ms: Mapped[int] = mapped_column(Integer)
    end_ms: Mapped[int] = mapped_column(Integer)
    text: Mapped[str] = mapped_column(Text)
    # Mean token probability from the speech model (0..1), not a measure of the speaker.
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    engine: Mapped[str] = mapped_column(String(80))
    created_at: Mapped[datetime] = _created()


class ObservationCategory(Base):
    """Categories an organisation uses to file and filter observations. Built-in ones map
    to measurements; custom ones are for interviewers' own tags (e.g. "Technical depth")."""

    __tablename__ = "observation_categories"
    __table_args__ = (UniqueConstraint("org_id", "key"),)

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    key: Mapped[str] = mapped_column(String(60))
    label: Mapped[str] = mapped_column(String(80))
    description: Mapped[str] = mapped_column(Text, default="")
    built_in: Mapped[bool] = mapped_column(Boolean, default=False)
    # Built-in categories can be hidden from the live view but not deleted.
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    # Shown as a one-click tag in the live room (custom categories only).
    quick_tag: Mapped[bool] = mapped_column(Boolean, default=False)
    sort_order: Mapped[int] = mapped_column(Integer, default=100)
    created_at: Mapped[datetime] = _created()


class Observation(Base):
    __tablename__ = "observations"
    __table_args__ = (Index("ix_observation_session_t", "session_id", "t_ms"),)

    id: Mapped[uuid.UUID] = _pk()
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("live_sessions.id"))
    t_ms: Mapped[int] = mapped_column(Integer)
    end_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    category_key: Mapped[str] = mapped_column(String(60))
    provenance: Mapped[Provenance] = mapped_column(enum_column(Provenance))
    title: Mapped[str] = mapped_column(String(200))
    detail: Mapped[str] = mapped_column(Text, default="")
    # How reliable the underlying measurement was (0..1); None when not applicable.
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Measurements the observation rests on, so a reviewer can check it.
    evidence: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    # Rule id, model name, or "user:<id>".
    source: Mapped[str] = mapped_column(String(120))
    author_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    review_status: Mapped[ReviewStatus] = mapped_column(
        enum_column(ReviewStatus), default=ReviewStatus.UNREVIEWED
    )
    reviewed_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(nullable=True)
    review_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = _created()


class Recording(Base):
    """An encrypted recording of the candidate's camera and microphone for one join."""

    __tablename__ = "recordings"

    id: Mapped[uuid.UUID] = _pk()
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("live_sessions.id"), index=True)
    status: Mapped[RecordingStatus] = mapped_column(
        enum_column(RecordingStatus), default=RecordingStatus.RECORDING
    )
    mime_type: Mapped[str] = mapped_column(String(80))
    # Session time at which the first frame was captured.
    offset_ms: Mapped[int] = mapped_column(Integer)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    chunk_count: Mapped[int] = mapped_column(Integer, default=0)
    size_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    # Storage key (relative path) of the finalised encrypted file.
    storage_key: Mapped[str | None] = mapped_column(String(300), nullable=True)
    # Per-recording data key, wrapped (encrypted) with the server's master key.
    wrapped_key: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = _created()
    finalised_at: Mapped[datetime | None] = mapped_column(nullable=True)


class ExamRecording(Base):
    """An encrypted recording of the candidate's camera and microphone during an exam."""

    __tablename__ = "exam_recordings"

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    status: Mapped[str] = mapped_column(String(20), default=RecordingStatus.RECORDING)
    mime_type: Mapped[str] = mapped_column(String(80))
    # Server time of the first frame, which places the activity record on the recording.
    started_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _created()
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    chunk_count: Mapped[int] = mapped_column(Integer, default=0)
    size_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    storage_key: Mapped[str | None] = mapped_column(String(300), nullable=True)
    wrapped_key: Mapped[str] = mapped_column(String(200))


# --------------------------------------------------------------------- audit


class AuditEvent(Base):
    """Append-only, hash-chained per organisation (each row commits to the previous hash)."""

    __tablename__ = "audit_events"
    __table_args__ = (Index("ix_audit_org_seq", "org_id", "seq", unique=True),)

    id: Mapped[uuid.UUID] = _pk()
    org_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("organizations.id"))
    seq: Mapped[int] = mapped_column(Integer)
    actor_type: Mapped[ActorType] = mapped_column(enum_column(ActorType))
    actor_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    action: Mapped[str] = mapped_column(String(80))
    target_type: Mapped[str | None] = mapped_column(String(40), nullable=True)
    target_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = _created()
    prev_hash: Mapped[str] = mapped_column(String(64))
    hash: Mapped[str] = mapped_column(String(64))


# Written exams (Phase 8). Imported here so Alembic and `Base.metadata` see the tables.
from app.models.exams import (  # noqa: E402
    ApprovalToken,
    EmailMessage,
    EvidenceItem,
    Exam,
    ExamAnswer,
    ExamAnswerMark,
    ExamException,
    ExamQuestion,
    ExamResult,
    ExamReview,
    ExamSession,
    JobRecord,
    Question,
    QuestionVersion,
    RetentionLog,
    SessionEvent,
)

__all__ = [
    "AccommodationRequest",
    "ApprovalToken",
    "AuditEvent",
    "Candidate",
    "CandidateSession",
    "Competency",
    "ConsentRecord",
    "DataRequest",
    "DeviceCheck",
    "EmailMessage",
    "EvidenceItem",
    "ExamRecording",
    "Exam",
    "ExamAnswer",
    "ExamAnswerMark",
    "ExamException",
    "ExamQuestion",
    "ExamResult",
    "ExamReview",
    "ExamSession",
    "Interview",
    "InterviewInterviewer",
    "Invitation",
    "Job",
    "JobRecord",
    "LiveSession",
    "MonitoringNotice",
    "Observation",
    "ObservationCategory",
    "Organization",
    "Question",
    "QuestionVersion",
    "Recording",
    "RetentionLog",
    "SessionEvent",
    "SignalSample",
    "StaffSession",
    "TranscriptSegment",
    "User",
]
