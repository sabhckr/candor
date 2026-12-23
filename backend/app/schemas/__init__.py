"""Validated request/response schemas. Free text is length-bounded; React escapes on render."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, StringConstraints

from app.models.enums import (
    AccommodationKind,
    AssessmentKind,
    ConsentAction,
    DataRequestKind,
    InterviewMode,
    InterviewStatus,
    RequestStatus,
    Role,
)

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)]
LongText = Annotated[str, StringConstraints(strip_whitespace=True, max_length=20000)]


class ORM(BaseModel):
    model_config = ConfigDict(from_attributes=True)


# ------------------------------------------------------------------ auth & staff


class LoginIn(BaseModel):
    # Not EmailStr: sign-in only looks the address up, and format rules (e.g. reserved
    # TLDs) must never lock out an account that already exists.
    email: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=320)]
    password: Annotated[str, StringConstraints(min_length=1, max_length=512)]


class OrgOut(ORM):
    id: uuid.UUID
    name: str
    slug: str
    retention_days: int


class UserOut(ORM):
    id: uuid.UUID
    email: str
    full_name: str
    role: Role
    is_active: bool


class SessionOut(BaseModel):
    user: UserOut
    org: OrgOut
    csrf_token: str


class StaffCreateIn(BaseModel):
    email: EmailStr
    full_name: Name
    role: Role
    password: Annotated[str, StringConstraints(min_length=12, max_length=512)]


# ------------------------------------------------------------------ jobs & candidates


class CompetencyIn(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    description: ShortText = ""
    weight: int = Field(default=1, ge=1, le=5)


class CompetencyOut(ORM):
    id: uuid.UUID
    name: str
    description: str
    weight: int


class JobIn(BaseModel):
    title: Name
    department: Annotated[str, StringConstraints(strip_whitespace=True, max_length=120)] | None = (
        None
    )
    description: LongText = ""
    requirements: list[
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
    ] = Field(default_factory=list, max_length=50)
    competencies: list[CompetencyIn] = Field(default_factory=list, max_length=20)


class JobOut(ORM):
    id: uuid.UUID
    title: str
    department: str | None
    description: str
    requirements: list[str]
    is_open: bool
    created_at: datetime
    competencies: list[CompetencyOut]


class CandidateIn(BaseModel):
    full_name: Name
    email: EmailStr


class CandidateOut(ORM):
    id: uuid.UUID
    full_name: str
    email: str
    created_at: datetime
    erased_at: datetime | None


# ------------------------------------------------------------------ interviews


# Optional checks the hiring team can enable per interview (keys in the monitoring notice).
SetupCheck = Literal["fullscreen", "screen_share", "app_check", "phone_companion"]


class InterviewIn(BaseModel):
    job_id: uuid.UUID
    candidate_id: uuid.UUID
    scheduled_start: datetime
    duration_minutes: int = Field(default=45, ge=10, le=240)
    mode: InterviewMode = InterviewMode.MONITORED
    interviewer_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)
    setup_checks: list[SetupCheck] = Field(default_factory=list, max_length=4)


class SetupChecksIn(BaseModel):
    """Change which optional setup checks an interview uses. If the candidate already agreed,
    enabling a new check means they must agree again before it (or anything else) runs."""

    setup_checks: list[SetupCheck] = Field(max_length=4)


class PersonOut(ORM):
    id: uuid.UUID
    full_name: str


class InterviewSummaryOut(ORM):
    id: uuid.UUID
    scheduled_start: datetime
    duration_minutes: int
    mode: InterviewMode
    status: InterviewStatus
    job: PersonlessJob
    candidate: CandidateOut
    interviewers: list[PersonOut]
    setup_checks: list[str] = Field(default_factory=list)
    consent: ConsentStateOut | None = None
    open_requests: int = 0


class PersonlessJob(ORM):
    id: uuid.UUID
    title: str


class ConsentStateOut(BaseModel):
    action: ConsentAction
    decisions: dict[str, bool]
    notice_version: str
    recorded_at: datetime
    # False when the agreement was given to an older notice and must be renewed.
    is_current: bool = True


class ConsentRecordOut(ORM):
    id: uuid.UUID
    action: ConsentAction
    decisions: dict[str, bool]
    notice_sha256: str
    created_at: datetime


class DeviceCheckOut(ORM):
    id: uuid.UUID
    results: dict[str, Any]
    ready: bool
    created_at: datetime


class AccommodationOut(ORM):
    id: uuid.UUID
    kind: AccommodationKind
    details: str
    status: RequestStatus
    resolution_note: str | None
    created_at: datetime
    resolved_at: datetime | None


class AccommodationResolveIn(BaseModel):
    status: Literal[RequestStatus.ACKNOWLEDGED, RequestStatus.RESOLVED]
    note: ShortText = ""
    # Optionally switch the interview's mode as part of the agreed arrangement.
    new_mode: InterviewMode | None = None


class DataRequestOut(ORM):
    id: uuid.UUID
    kind: DataRequestKind
    status: RequestStatus
    created_at: datetime
    resolved_at: datetime | None


class InvitationOut(ORM):
    id: uuid.UUID
    created_at: datetime
    expires_at: datetime
    first_opened_at: datetime | None
    revoked_at: datetime | None


class InvitationCreatedOut(BaseModel):
    invitation: InvitationOut
    # Shown once; only its hash is stored.
    url: str


class AuditEventOut(ORM):
    seq: int
    actor_type: str
    actor_id: str | None
    action: str
    target_type: str | None
    target_id: str | None
    details: dict[str, Any]
    created_at: datetime


class InterviewDetailOut(InterviewSummaryOut):
    consent_history: list[ConsentRecordOut]
    device_checks: list[DeviceCheckOut]
    accommodations: list[AccommodationOut]
    data_requests: list[DataRequestOut]
    invitations: list[InvitationOut]


# ------------------------------------------------------------------ candidate portal


class CandidateTokenIn(BaseModel):
    token: Annotated[str, StringConstraints(min_length=20, max_length=128)]


class CsrfOut(BaseModel):
    csrf_token: str


class NoticeOut(BaseModel):
    version: str
    sha256: str
    body: dict[str, Any]
    required_scopes: list[str]
    # Filled when a candidate session or organisation context is known.
    org_name: str | None = None
    retention_days: int | None = None


class ConsentIn(BaseModel):
    """One decision on the whole agreement, pinned to the exact notice the candidate read."""

    notice_version: str
    notice_sha256: str
    agree: bool
    # The categories the agreement listed when the candidate read it (NoticeOut's
    # required_scopes). If the hiring team switched a check on or off meanwhile, the
    # decision is refused, so nobody agrees to monitoring they were not shown.
    required_scopes: list[str] | None = Field(default=None, max_length=50)


class CameraResult(BaseModel):
    status: Literal["ok", "denied", "unavailable", "error"]
    width: int | None = Field(default=None, ge=0, le=10000)
    height: int | None = Field(default=None, ge=0, le=10000)
    frame_rate: float | None = Field(default=None, ge=0, le=500)
    mean_luminance: float | None = Field(default=None, ge=0, le=255)
    lighting: Literal["ok", "dim", "bright", "unknown"] = "unknown"
    frozen: bool | None = None


class MicrophoneResult(BaseModel):
    status: Literal["ok", "denied", "unavailable", "error"]
    peak_level: float | None = Field(default=None, ge=0, le=1)
    noise_floor_dbfs: float | None = Field(default=None, ge=-160, le=0)


class NetworkResult(BaseModel):
    status: Literal["ok", "slow", "offline"]
    rtt_ms: float | None = Field(default=None, ge=0, le=60000)
    downlink_mbps: float | None = Field(default=None, ge=0, le=100000)


class BrowserResult(BaseModel):
    webrtc: bool
    media_devices: bool
    fullscreen: bool
    secure_context: bool
    family: Annotated[str, StringConstraints(max_length=60)] | None = None


class DeviceCheckIn(BaseModel):
    camera: CameraResult
    microphone: MicrophoneResult
    network: NetworkResult
    browser: BrowserResult
    accessibility_notes: Annotated[str, StringConstraints(max_length=1000)] = ""


class AccommodationIn(BaseModel):
    kind: AccommodationKind
    details: ShortText = ""


class DataRequestIn(BaseModel):
    kind: DataRequestKind


class CandidatePortalOut(BaseModel):
    csrf_token: str
    candidate_name: str
    org_name: str
    job_title: str
    scheduled_start: datetime
    duration_minutes: int
    mode: InterviewMode
    status: InterviewStatus
    interviewer_names: list[str]
    setup_checks: list[str] = Field(default_factory=list)
    consent: ConsentStateOut | None
    latest_device_check: DeviceCheckOut | None
    accommodations: list[AccommodationOut]
    data_requests: list[DataRequestOut]
    # Staff have opened the interview room; the candidate may join.
    live_session_open: bool = False
    # "exam": this invitation is for a written exam; see /api/candidate/exam.
    kind: AssessmentKind = AssessmentKind.INTERVIEW


class PrivacyOut(BaseModel):
    notice: NoticeOut
    consent_history: list[ConsentRecordOut]
    accommodations: list[AccommodationOut]
    data_requests: list[DataRequestOut]
    retention_days: int


InterviewSummaryOut.model_rebuild()
InterviewDetailOut.model_rebuild()
