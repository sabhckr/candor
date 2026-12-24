"""Schemas for the question bank and exams. Staff-only: these include correct answers."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, StringConstraints, model_validator

from app.models.enums import CameraEvidence, Difficulty, QuestionKind, QuestionSelection
from app.schemas import Name, ShortText
from app.services.app_list import APP_IDS

Topic = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]
Stem = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=5000)]
OptionText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]

Guidance = Annotated[str, StringConstraints(strip_whitespace=True, max_length=5000)]
AnswerText = Annotated[str, StringConstraints(max_length=20_000)]

MIN_OPTIONS = 2
MAX_OPTIONS = 6
# A written answer's word limit, when the question sets one.
MIN_MAX_WORDS = 10
MAX_MAX_WORDS = 2000
# A question's own time to answer. Short enough to be strict, long enough to read and think
# about the question; the exam's own clock still applies on top.
MIN_QUESTION_SECONDS = 10
MAX_QUESTION_SECONDS = 3600
MAX_EXAM_QUESTIONS = 200
MAX_IMPORT_BYTES = 1_000_000
MAX_IMPORT_ROWS = 500


# ------------------------------------------------------------------ questions


class QuestionIn(BaseModel):
    """A choice question carries options and the correct one. A written question carries
    neither: there is nothing to compare an answer against, so only a person can mark it."""

    topic: Topic
    kind: QuestionKind = QuestionKind.CHOICE
    difficulty: Difficulty = Difficulty.MEDIUM
    stem: Stem
    options: list[OptionText] = Field(default_factory=list, max_length=MAX_OPTIONS)
    # Position of the one correct option in `options` (0-based). None for a written question.
    correct_index: int | None = Field(default=None, ge=0, lt=MAX_OPTIONS)
    # Written questions: the mark scheme for whoever marks the answer, never shown to the
    # candidate, and an optional word limit, which is shown to them.
    guidance: Guidance = ""
    max_words: int | None = Field(default=None, ge=MIN_MAX_WORDS, le=MAX_MAX_WORDS)
    # This question's own time to answer, counted from when the candidate first opens it.
    # None means the exam's clock is the only limit.
    time_limit_seconds: int | None = Field(
        default=None, ge=MIN_QUESTION_SECONDS, le=MAX_QUESTION_SECONDS
    )
    marks: int = Field(default=1, ge=1, le=100)

    @property
    def written(self) -> bool:
        return self.kind is QuestionKind.WRITTEN

    @model_validator(mode="after")
    def _kind_fits_its_fields(self) -> QuestionIn:
        if self.written:
            if self.options:
                raise ValueError("a written question has no options")
            if self.correct_index is not None:
                raise ValueError("a written question has no correct answer")
            return self
        if self.guidance:
            raise ValueError("guidance is for written questions only")
        if self.max_words is not None:
            raise ValueError("a word limit is for written questions only")
        if len(self.options) < MIN_OPTIONS:
            raise ValueError(f"a choice question needs at least {MIN_OPTIONS} options")
        if self.correct_index is None:
            raise ValueError("choose which option is correct")
        if self.correct_index >= len(self.options):
            raise ValueError("the correct option must be one of the options")
        if len({o.casefold() for o in self.options}) != len(self.options):
            raise ValueError("options must be different from each other")
        return self


class QuestionOut(BaseModel):
    id: uuid.UUID
    version_id: uuid.UUID
    version: int
    topic: str
    kind: QuestionKind
    difficulty: Difficulty
    stem: str
    options: list[str]
    correct_index: int | None
    guidance: str
    max_words: int | None
    time_limit_seconds: int | None
    marks: int
    archived: bool
    created_at: datetime
    updated_at: datetime


class TopicOut(BaseModel):
    topic: str
    questions: int


class QuestionImportIn(BaseModel):
    # The CSV file's text. Sent as JSON so the upload is size-checked like any other body.
    content: Annotated[str, StringConstraints(min_length=1, max_length=MAX_IMPORT_BYTES)]
    # False: check and preview only. True: import, but only if every row is valid.
    confirm: bool = False


class ImportRowOut(BaseModel):
    row: int  # 1-based line in the file, counting the header as line 1
    ok: bool
    errors: list[str]
    question: QuestionIn | None


class QuestionImportOut(BaseModel):
    rows: list[ImportRowOut]
    valid: int
    invalid: int
    imported: int


# ------------------------------------------------------------------ exams


class Safeguards(BaseModel):
    """The safeguards switched on for one exam. The candidate's agreement lists exactly
    these, and nothing that is off is collected."""

    model_config = ConfigDict(extra="forbid")

    fullscreen: bool = True
    screen_share: bool = False
    copy_block: bool = True
    watermark: bool = True
    # Optional desktop helper, and which entries of the published app list it looks for.
    helper: bool = False
    helper_apps: list[str] = Field(default_factory=list, max_length=100)
    camera_evidence: CameraEvidence = CameraEvidence.NONE
    snapshot_interval_s: Literal[60, 120, 300] = 120
    identity: bool = False
    email_approval: bool = True
    # Live exam room: camera, microphone and the shared screen go live to examiners.
    group_room: bool = False
    # 10-second return rule: leaving the exam for longer ends the sitting.
    exit_rule: bool = False
    # Long looks away from the screen, measured in the candidate's browser from the live
    # room's camera. Only the direction and how long are sent.
    look_away: bool = False

    @model_validator(mode="after")
    def _room_and_rule_need_their_parts(self) -> Safeguards:
        if self.group_room and not self.screen_share:
            raise ValueError("the live exam room shares the screen: switch on screen sharing")
        if self.look_away and not self.group_room:
            raise ValueError("looking-away notes use the live exam room's camera: switch it on")
        if self.exit_rule and not self.fullscreen:
            raise ValueError("the 10-second return rule needs full screen: switch it on")
        return self

    @model_validator(mode="after")
    def _helper_apps_from_published_list(self) -> Safeguards:
        if not self.helper:
            self.helper_apps = []
            return self
        unknown = sorted(set(self.helper_apps) - APP_IDS)
        if unknown:
            raise ValueError(f"not on the published app list: {', '.join(unknown)}")
        self.helper_apps = sorted(set(self.helper_apps))
        return self


class ExamIn(BaseModel):
    title: Name
    job_id: uuid.UUID
    duration_minutes: int = Field(ge=5, le=300)
    opens_at: datetime | None = None
    closes_at: datetime | None = None
    pass_mark_percent: int = Field(default=60, ge=0, le=100)
    marks_per_question: int | None = Field(default=None, ge=1, le=100)
    negative_marks: float = Field(default=0.0, ge=0, le=100)
    selection: QuestionSelection = QuestionSelection.FIXED
    # Fixed list: questions in exam order. Their current versions are pinned on save.
    question_ids: list[uuid.UUID] = Field(default_factory=list, max_length=MAX_EXAM_QUESTIONS)
    # Per topic: how many questions each session draws from each topic.
    per_topic: dict[Topic, Annotated[int, Field(ge=1, le=MAX_EXAM_QUESTIONS)]] = Field(
        default_factory=dict, max_length=30
    )
    shuffle_questions: bool = True
    shuffle_options: bool = True
    safeguards: Safeguards = Field(default_factory=Safeguards)
    # When editing: the `updated_at` of the exam as the editor last loaded it. If the exam
    # changed since (another person, or another tab), the save is refused rather than
    # silently putting older settings back. Ignored when creating.
    expected_updated_at: datetime | None = None

    @model_validator(mode="after")
    def _consistent(self) -> ExamIn:
        if self.opens_at and self.closes_at and self.closes_at <= self.opens_at:
            raise ValueError("the exam must close after it opens")
        if self.selection == QuestionSelection.FIXED:
            if not self.question_ids:
                raise ValueError("choose at least one question")
            if len(set(self.question_ids)) != len(self.question_ids):
                raise ValueError("a question can only be in an exam once")
            if self.per_topic:
                raise ValueError("per-topic counts apply only to per-topic selection")
        else:
            if not self.per_topic:
                raise ValueError("choose how many questions to draw from at least one topic")
            if self.question_ids:
                raise ValueError("a question list applies only to fixed selection")
            if sum(self.per_topic.values()) > MAX_EXAM_QUESTIONS:
                raise ValueError(f"an exam can have at most {MAX_EXAM_QUESTIONS} questions")
        return self


class ExamQuestionOut(BaseModel):
    question_id: uuid.UUID
    version_id: uuid.UUID
    version: int
    position: int
    topic: str
    difficulty: Difficulty
    stem: str
    marks: int
    # False when the question was edited after the exam pinned it.
    is_latest: bool
    archived: bool


class ExamSummaryOut(BaseModel):
    id: uuid.UUID
    title: str
    job_id: uuid.UUID
    job_title: str
    duration_minutes: int
    opens_at: datetime | None
    closes_at: datetime | None
    pass_mark_percent: int
    marks_per_question: int | None
    negative_marks: float
    selection: QuestionSelection
    per_topic: dict[str, int]
    shuffle_questions: bool
    shuffle_options: bool
    safeguards: Safeguards
    question_count: int
    # None when sessions can differ (per-topic selection with questions of unequal marks).
    total_marks: int | None
    archived: bool
    created_at: datetime
    updated_at: datetime


class ExamOut(ExamSummaryOut):
    questions: list[ExamQuestionOut]


# ------------------------------------------------------------------ candidates and sittings

Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=5, max_length=1000)]
EventId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{8,64}$")]


class CandidateImportIn(BaseModel):
    content: Annotated[str, StringConstraints(min_length=1, max_length=MAX_IMPORT_BYTES)]
    confirm: bool = False


class CandidateRowOut(BaseModel):
    row: int
    # "new": will be created. "existing": already a candidate, left as is. "error": see errors.
    status: Literal["new", "existing", "error"]
    errors: list[str]
    full_name: str = ""
    email: str = ""
    applied_position: str = ""
    candidate_id: uuid.UUID | None = None


class CandidateImportOut(BaseModel):
    rows: list[CandidateRowOut]
    new: int
    existing: int
    invalid: int
    imported: int
    # Ids of the new and existing candidates in the file, for assigning an exam next.
    candidate_ids: list[uuid.UUID]


class CandidateNewIn(BaseModel):
    full_name: Name
    email: EmailStr
    applied_position: Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)] = ""


class AssignIn(BaseModel):
    candidate_ids: list[uuid.UUID] = Field(min_length=1, max_length=MAX_IMPORT_ROWS)
    send_invitations: bool = True


class AssignOut(BaseModel):
    assigned: int
    already_assigned: int
    emails_queued: int


class ReasonIn(BaseModel):
    reason: Reason


class ExceptionIn(BaseModel):
    check: Literal["identity", "device_check", "screen_share"]
    reason: Reason


class AddTimeIn(BaseModel):
    minutes: int = Field(ge=1, le=120)
    reason: Reason


class IdentityReviewIn(BaseModel):
    result: Literal["matches", "does_not_match", "unclear"]
    note: ShortText = ""


class ReviewIn(BaseModel):
    notes: Annotated[str, StringConstraints(strip_whitespace=True, max_length=20000)] = ""
    # None leaves the sitting as "Waiting for HR". Only a person sets this.
    decision: Literal["advance", "hold", "not_advance"] | None = None


class LinkOut(BaseModel):
    # Shown once; only its hash is stored.
    url: str
    expires_at: datetime


class EventOut(BaseModel):
    id: int
    type: str
    label: str
    at: datetime
    client_at: datetime | None
    details: dict[str, object]
    # Worth a look, never proof of anything.
    notable: bool


class SittingRowOut(BaseModel):
    """One row of the examiners' live board."""

    session_id: uuid.UUID
    interview_id: uuid.UUID
    code: str
    candidate_id: uuid.UUID
    candidate_name: str
    candidate_email: str
    state: str
    chip: str
    chip_label: str
    consent: Literal["agreed", "declined", "withdrawn", "pending"]
    email_approval: Literal["not_used", "pending", "approved"]
    identity: Literal["not_used", "pending", "taken", "waived"]
    identity_result: str | None
    screen_share: Literal["not_used", "pending", "sharing", "stopped", "ended", "waived"]
    fullscreen: Literal["not_used", "in", "out", "unknown"]
    connection: Literal["ok", "lost", "none"]
    focus_changes: int
    blocked_attempts: int
    needs_examiner: bool
    # The 10-second return rule: away from the exam right now, and why a sitting ended.
    away_reason: str | None = None
    away_until: datetime | None = None
    termination: dict[str, object] | None = None
    # Re-sits: asked for by the candidate, given by HR, and the sitting this one replaces.
    resit_requested_at: datetime | None = None
    resit_note: str | None = None
    resit_session_id: uuid.UUID | None = None
    resit_of_id: uuid.UUID | None = None
    last_event: EventOut | None
    # Alerts for the examiners: how many strict ones (out of view, or left the exam), and
    # the latest few of any kind.
    strict_warnings: int = 0
    alerts: list[EventOut] = Field(default_factory=list)
    invitation_email: str | None
    started_at: datetime | None
    deadline_at: datetime | None
    ended_at: datetime | None
    percent: float | None
    above_pass_mark: bool | None
    # Written answers still waiting for a person; while above zero the percentage covers
    # part of the paper only.
    awaiting_marking: int = 0
    decision: str | None


class EvidenceOut(BaseModel):
    id: uuid.UUID
    kind: str
    captured_at: datetime
    size_bytes: int


class ExamRecordingOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    status: str
    started_at: datetime
    duration_ms: int | None
    size_bytes: int


class PeriodOut(BaseModel):
    """A stretch of the exam to look at. `strong`: out of view or out of the exam for more
    than five seconds."""

    group: Literal["absent", "left", "look", "talk"]
    label: str
    start: datetime
    end: datetime
    strong: bool


class RecordingStart(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mime_type: str = Field(pattern=r"^video/webm(;codecs=[a-z0-9.,]{1,40})?$", max_length=80)


class ReportQuestionOut(BaseModel):
    position: int
    topic: str
    kind: QuestionKind
    stem: str
    options: list[str]  # in the order this candidate saw them; empty when written
    chosen: int | None  # index into `options`
    correct: int | None  # index into `options`; None when written
    marks: int
    open_ms: int
    changes: int
    # Written questions only.
    written_answer: str | None = None
    guidance: str = ""
    awarded_marks: float | None = None
    mark_note: str = ""
    marked_by: str = ""
    marked_at: datetime | None = None


class ReportOut(BaseModel):
    row: SittingRowOut
    exam_id: uuid.UUID
    exam_title: str
    job_title: str
    org_name: str
    duration_minutes: int
    pass_mark_percent: int
    negative_marks: float
    question_count: int
    result: dict[str, object] | None
    questions: list[ReportQuestionOut]
    events: list[EventOut]
    evidence: list[EvidenceOut]
    evidence_retention_days: int
    recordings: list[ExamRecordingOut] = Field(default_factory=list)
    recording_retention_days: int
    periods: list[PeriodOut] = Field(default_factory=list)
    exceptions: list[dict[str, object]]
    notes: str
    decision: str | None
    decision_label: str
    identity_note: str
    sorting_note: str = "Sorting aid, not a decision"


# ------------------------------------------------------------------ candidate side


class ExamPortalOut(BaseModel):
    """What the candidate's page needs. Never a correct answer or a score."""

    state: str
    exam_title: str
    org_name: str
    candidate_name: str
    duration_minutes: int
    question_count: int
    opens_at: datetime | None
    closes_at: datetime | None
    safeguards: Safeguards
    # The onboarding steps this exam uses, in order, for the step indicator.
    steps: list[str]
    code: str | None
    approval_email: str | None  # status of the latest approval email
    device_missing: list[str]
    waived: list[str]
    clock: dict[str, object] | None
    heartbeat_seconds: int
    pause_allowance_seconds: int
    # "received" once handed in. The score is not shown to candidates.
    received: bool
    ended_reason: str | None
    # For the live, never-recorded view of the shared screen an examiner may open.
    ice_servers: list[dict[str, object]] = Field(default_factory=list)
    # The 10-second return rule and the live exam room.
    exit_grace_seconds: int = 10
    termination: dict[str, object] | None = None
    resit_requested_at: datetime | None = None
    resit_given: bool = False


class RoomTokenOut(BaseModel):
    """Where and how to join the live exam room. The token is short-lived."""

    url: str
    token: str
    # For examiners: the prefix candidate identities carry in the room.
    candidate_prefix: str = ""


class AwayIn(BaseModel):
    reason: Literal["fullscreen", "hidden", "focus", "screen_share", "camera", "microphone"]
    event_id: EventId
    client_at: datetime | None = None


class BackIn(BaseModel):
    event_id: EventId
    # The candidate has read and confirmed the strict warning. Required to return from an
    # absence that only warns, so the warning cannot be clicked past or ignored.
    acknowledged: bool = False


class QuestionDeleteIn(BaseModel):
    """Which questions to take out of the bank. Ids that are not this org's are ignored."""

    ids: Annotated[list[uuid.UUID], Field(min_length=1, max_length=500)]


class QuestionDeleteOut(BaseModel):
    """What happened to them. A question nobody has sat is gone; one an exam pins or a
    candidate was served is archived instead, so past reports keep what was asked."""

    deleted: int
    archived: int
    archived_questions: list[QuestionOut] = []


class ResitRequestIn(BaseModel):
    note: Annotated[str, StringConstraints(max_length=1000)] = ""


class ResitIn(BaseModel):
    reason: Reason
    send_invitation: bool = True


class FocusIn(BaseModel):
    session_id: uuid.UUID
    # False: opened with sound; True: sound switched on from the grid.
    listen: bool = False


class PaperOut(BaseModel):
    questions: list[dict[str, object]]
    # {position: chosen option as shown} for choice questions.
    answers: dict[int, int | None]
    # {position: what the candidate wrote} for written questions.
    written_answers: dict[int, str] = Field(default_factory=dict)
    # {position: milliseconds left} for questions with their own time that are already
    # open. Absent means the question's own clock has not started.
    question_time_left_ms: dict[int, int] = Field(default_factory=dict)
    clock: dict[str, object]


class AnswerIn(BaseModel):
    """One saved answer. A choice question sends `option`, a written question sends `text`;
    the served question decides which is accepted."""

    position: int = Field(ge=0, lt=MAX_EXAM_QUESTIONS)
    # Index of the chosen option as shown, or None to clear the answer.
    option: int | None = Field(default=None, ge=0, lt=MAX_OPTIONS)
    # What the candidate wrote, or None to clear it.
    text: AnswerText | None = None
    event_id: EventId
    client_at: datetime | None = None

    @model_validator(mode="after")
    def _one_kind_of_answer(self) -> AnswerIn:
        if self.option is not None and self.text is not None:
            raise ValueError("send either a chosen option or written text, not both")
        return self


class AnswerMarkIn(BaseModel):
    """What a person awards for one written answer. `awarded_marks` is checked against the
    question's own marks when it is saved."""

    position: int = Field(ge=0, lt=MAX_EXAM_QUESTIONS)
    awarded_marks: float = Field(ge=0)
    note: ShortText = ""


class AnswerMarkOut(BaseModel):
    position: int
    awarded_marks: float
    note: str
    marked_by: str
    marked_at: datetime
    updated_at: datetime


class MarkingOut(BaseModel):
    """Where a sitting's written marking has got to."""

    written_questions: int
    marked: int
    awaiting_marking: int
    marks: list[AnswerMarkOut]


class ClientEventIn(BaseModel):
    type: Annotated[str, StringConstraints(pattern=r"^[a-z_]{3,40}$")]
    event_id: EventId
    client_at: datetime | None = None
    details: dict[str, int] = Field(default_factory=dict, max_length=4)


class ClientEventsIn(BaseModel):
    events: list[ClientEventIn] = Field(min_length=1, max_length=50)


class ExamDeviceCheckIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    browser: dict[str, bool] = Field(max_length=8)
    network: dict[str, str | float | int | None] = Field(max_length=8)
    # Present only when the exam uses the camera; the check never opens it otherwise.
    camera: dict[str, str | float | int | None] | None = Field(default=None, max_length=8)
    # Present only for the live exam room, which sends the microphone to examiners.
    microphone: dict[str, str | float | int | None] | None = Field(default=None, max_length=8)


class ScreenIn(BaseModel):
    # What the browser reported for the shared surface; "unknown" when it reports nothing.
    surface: Literal["monitor", "window", "browser", "unknown"]


class TokenIn(BaseModel):
    token: Annotated[str, StringConstraints(min_length=20, max_length=200)]


class ApprovalInfoOut(BaseModel):
    exam_title: str
    org_name: str
    candidate_name: str
    conditions: list[dict[str, str]]


class ApprovalResultOut(BaseModel):
    approved: bool
    next_step: str
