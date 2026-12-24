from __future__ import annotations

from enum import StrEnum

from sqlalchemy import Enum as SAEnum


class Role(StrEnum):
    ORG_ADMIN = "org_admin"
    HR_MANAGER = "hr_manager"
    INTERVIEWER = "interviewer"


class InterviewMode(StrEnum):
    # Live video plus the analytics the candidate opted into.
    MONITORED = "monitored"
    # Live video call only; no analytics regardless of consent.
    STANDARD = "standard"
    # Alternative arrangement agreed with the candidate (e.g. in person, phone).
    ALTERNATIVE = "alternative"


class InterviewStatus(StrEnum):
    SCHEDULED = "scheduled"  # created, no invitation yet
    INVITED = "invited"  # invitation link issued
    CONSENT_DECLINED = "consent_declined"  # candidate declined required monitoring
    READY = "ready"  # consented and device check submitted; in waiting room
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


class ConsentAction(StrEnum):
    GRANTED = "granted"  # required scopes accepted (optional scopes may be False)
    DECLINED = "declined"  # one or more required scopes declined
    UPDATED = "updated"  # candidate changed optional scopes
    WITHDRAWN = "withdrawn"  # candidate withdrew all consent


class AccommodationKind(StrEnum):
    DECLINE_MONITORING = "decline_monitoring"
    ACCESSIBILITY = "accessibility"
    RESCHEDULE = "reschedule"
    OTHER = "other"


class RequestStatus(StrEnum):
    OPEN = "open"
    ACKNOWLEDGED = "acknowledged"
    RESOLVED = "resolved"


class DataRequestKind(StrEnum):
    DELETION = "deletion"
    ACCESS = "access"


class ActorType(StrEnum):
    USER = "user"
    CANDIDATE = "candidate"
    SYSTEM = "system"


class LiveSessionStatus(StrEnum):
    OPEN = "open"  # room opened by staff; candidate may join
    ENDED = "ended"


class EndReason(StrEnum):
    COMPLETED = "completed"  # staff ended the interview normally
    CONSENT_WITHDRAWN = "consent_withdrawn"
    ABANDONED = "abandoned"  # closed by staff without completing (e.g. technical issue)


class SignalKind(StrEnum):
    VISUAL = "visual"  # face/hand/pose/gaze summary from the candidate's browser
    AUDIO = "audio"  # speech activity, level and pauses from the candidate's browser
    TRACKING = "tracking"  # tracker availability changes (started, unavailable, resumed)
    DEVICE = "device"  # measurement hardware and pipelines in use (camera, mic channels, GPU)
    TURN = "turn"
    GAZE = "gaze"  # approximate gaze-direction change (center/left/right/up/down/unknown)
    GAZE_CHECK = "gaze_check"  # result of the candidate's guided gaze-tracking check
    # Setup checks the hiring team enabled for the interview (see notice 2026-12.4).
    FOCUS = "focus"  # full screen, tab visibility and window focus of the interview window
    SCREEN = "screen"  # screen sharing state, shared surface and number of displays
    APPS = "apps"  # app-check helper reports (server-created from the paired helper)
    PHONE = "phone"  # phone companion page state (server-created from the paired phone)


class Provenance(StrEnum):
    """How an observation came to exist. Shown on every observation, always."""

    DETECTED = "detected"  # a direct measurement crossed a defined threshold
    AI_DESCRIPTION = "ai_description"  # a language model wrote a description of measurements
    NEEDS_VERIFICATION = "needs_verification"  # a pattern only a person can interpret
    HUMAN = "human"  # written or tagged by an interviewer


class ReviewStatus(StrEnum):
    UNREVIEWED = "unreviewed"
    NOTED = "noted"  # a person looked at it and kept it
    DISMISSED = "dismissed"  # a person judged it irrelevant or wrong


class RecordingStatus(StrEnum):
    RECORDING = "recording"
    FINALISING = "finalising"
    READY = "ready"
    FAILED = "failed"
    DELETED = "deleted"


class Difficulty(StrEnum):
    EASY = "easy"
    MEDIUM = "medium"
    HARD = "hard"


class QuestionKind(StrEnum):
    """How a question is answered, and therefore how it can be marked."""

    CHOICE = "choice"  # multiple choice: one correct option, marked by the server
    WRITTEN = "written"  # the candidate writes an answer; only a person can mark it


class QuestionSelection(StrEnum):
    FIXED = "fixed"  # the same pinned questions for every candidate
    PER_TOPIC = "per_topic"  # N questions drawn per topic for each session


class CameraEvidence(StrEnum):
    SNAPSHOTS = "snapshots"  # a still at a set interval, deleted after the snapshot period
    VIDEO = "video"  # the existing encrypted recording
    NONE = "none"


class AssessmentKind(StrEnum):
    INTERVIEW = "interview"
    EXAM = "exam"  # a written exam sitting; see `exam_sessions`


class ExamState(StrEnum):
    """One server-side source of truth for an exam sitting, used by the candidate pages, the
    live board and the audit log. Transitions are checked in `services/exam_sessions.py`."""

    INVITED = "invited"
    OPENED = "opened"
    AWAITING_CONSENT = "awaiting_consent"
    AWAITING_AUTHORIZATION = "awaiting_authorization"
    IDENTITY = "identity"
    DEVICE_CHECK = "device_check"
    SCREEN_SHARE = "screen_share"
    READY = "ready"
    ACTIVE = "active"
    INTERRUPTED = "interrupted"
    SUBMITTED = "submitted"
    EXPIRED = "expired"
    COMPLETED = "completed"
    DECLINED = "declined"
    WITHDRAWN = "withdrawn"
    REVOKED = "revoked"
    # Ended by the 10-second return rule: the candidate left the exam and did not come back.
    TERMINATED = "terminated"


class JobStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"


class EmailStatus(StrEnum):
    QUEUED = "queued"
    SENT = "sent"
    FAILED = "failed"  # gave up after retries
    BOUNCED = "bounced"  # the mail server refused the recipient


def enum_column(enum_cls: type[StrEnum]) -> SAEnum:
    return SAEnum(
        enum_cls,
        native_enum=False,
        length=32,
        validate_strings=True,
        values_callable=lambda e: [m.value for m in e],
    )
