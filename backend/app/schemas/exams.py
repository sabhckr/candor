"""Schemas for the question bank and exams. Staff-only: these include correct answers."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.models.enums import CameraEvidence, Difficulty, QuestionSelection
from app.schemas import Name
from app.services.app_list import APP_IDS

Topic = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]
Stem = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=5000)]
OptionText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]

MIN_OPTIONS = 2
MAX_OPTIONS = 6
MAX_EXAM_QUESTIONS = 200
MAX_IMPORT_BYTES = 1_000_000
MAX_IMPORT_ROWS = 500


# ------------------------------------------------------------------ questions


class QuestionIn(BaseModel):
    topic: Topic
    difficulty: Difficulty = Difficulty.MEDIUM
    stem: Stem
    options: list[OptionText] = Field(min_length=MIN_OPTIONS, max_length=MAX_OPTIONS)
    # Position of the one correct option in `options` (0-based).
    correct_index: int = Field(ge=0, lt=MAX_OPTIONS)
    marks: int = Field(default=1, ge=1, le=100)

    @model_validator(mode="after")
    def _one_correct_distinct_options(self) -> QuestionIn:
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
    difficulty: Difficulty
    stem: str
    options: list[str]
    correct_index: int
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
