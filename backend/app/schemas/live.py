"""Live interview schemas: the measurements a candidate's browser may send, and what staff
see. Inbound measurement models forbid extra fields, so a client cannot smuggle in anything
the monitoring agreement doesn't describe (for example images or keystrokes)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import (
    EndReason,
    LiveSessionStatus,
    Provenance,
    RecordingStatus,
    ReviewStatus,
    SignalKind,
)

Unit = Annotated[float, Field(ge=0, le=1)]
Signed = Annotated[float, Field(ge=-1, le=1)]
Degrees = Annotated[float, Field(ge=-180, le=180)]
TrackerState = Literal["ok", "unavailable", "off"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ------------------------------------------------------------------ inbound measurements


class TrackerStatus(Strict):
    face: TrackerState
    hands: TrackerState
    pose: TrackerState
    # Why a tracker is unavailable, in plain words ("low light", "model failed to load").
    reason: str | None = Field(default=None, max_length=120)


class HeadPose(Strict):
    yaw: Degrees  # + = turned to the candidate's left (viewer's right)
    pitch: Degrees  # + = looking up
    roll: Degrees


GazeRegion = Literal["center", "left", "right", "up", "down", "unknown"]


class Gaze(Strict):
    region: GazeRegion
    # Estimated direction, normalised: x right(+)/left(-), y up(+)/down(-).
    x: Signed
    y: Signed
    confidence: Unit
    # Share of the window the estimate fell in the central (on-screen) region.
    on_screen: Unit
    transitions: int = Field(ge=0, le=60)
    blinks: int = Field(ge=0, le=20)


class Posture(Strict):
    shoulders_visible: Unit
    # Shoulder line angle from horizontal (degrees) and body centre offset from frame centre.
    shoulder_tilt: Degrees
    center_x: Signed
    # Shoulder width as a share of frame width: a rough proxy for distance to the camera.
    scale: Unit


class Hand(Strict):
    visible: Unit  # share of the window the hand was detected
    activity: Unit  # mean normalised speed, 0 = still
    gestures: int = Field(ge=0, le=30)  # movement bursts started in this window
    # Up to 8 sampled wrist positions in normalised frame coordinates [x, y].
    path: list[tuple[Unit, Unit]] = Field(default_factory=list, max_length=8)
    region: Literal["face", "torso", "low", "out"]


class VisualSample(Strict):
    """One-second summary computed in the candidate's browser."""

    fps: float = Field(ge=0, le=120)
    trackers: TrackerStatus
    face_visible: Unit
    faces: int = Field(ge=0, le=6)
    face_quality: Unit
    head: HeadPose | None = None
    gaze: Gaze | None = None
    body_visible: Unit
    posture: Posture | None = None
    left_hand: Hand | None = None
    right_hand: Hand | None = None


class AudioSample(Strict):
    level_db: float = Field(ge=-120, le=0)
    peak_db: float = Field(ge=-120, le=0)
    noise_floor_db: float = Field(ge=-120, le=0)
    speech: Unit  # share of the window with speech activity
    clipping: bool
    # Length of the current silence, if the candidate is not speaking.
    silence_ms: int = Field(ge=0, le=3_600_000)


class TrackingEvent(Strict):
    tracker: Literal["face", "hands", "pose", "audio", "camera", "microphone"]
    state: Literal["started", "unavailable", "resumed", "stopped"]
    reason: str | None = Field(default=None, max_length=120)


SIGNAL_MODELS: dict[SignalKind, type[Strict]] = {
    SignalKind.VISUAL: VisualSample,
    SignalKind.AUDIO: AudioSample,
    SignalKind.TRACKING: TrackingEvent,
}
# Which agreement category each kind of measurement needs.
SIGNAL_SCOPE: dict[SignalKind, str] = {
    SignalKind.VISUAL: "visual_observation",
    SignalKind.AUDIO: "audio_observation",
    SignalKind.TRACKING: "visual_observation",
}


# ------------------------------------------------------------------ REST


class ORM(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class LiveSessionOut(ORM):
    id: uuid.UUID
    interview_id: uuid.UUID
    status: LiveSessionStatus
    started_at: datetime
    candidate_joined_at: datetime | None
    ended_at: datetime | None
    end_reason: EndReason | None


class EndSessionIn(BaseModel):
    reason: Literal[EndReason.COMPLETED, EndReason.ABANDONED] = EndReason.COMPLETED


class ObservationOut(ORM):
    id: uuid.UUID
    session_id: uuid.UUID
    t_ms: int
    end_ms: int | None
    category_key: str
    provenance: Provenance
    title: str
    detail: str
    confidence: float | None
    evidence: dict[str, Any]
    source: str
    author_id: uuid.UUID | None
    review_status: ReviewStatus
    reviewed_at: datetime | None
    review_note: str | None
    created_at: datetime


class HumanObservationIn(BaseModel):
    t_ms: int = Field(ge=0)
    category_key: str = Field(min_length=1, max_length=60)
    title: str = Field(min_length=1, max_length=200)
    detail: str = Field(default="", max_length=4000)


class ReviewIn(BaseModel):
    status: Literal[ReviewStatus.NOTED, ReviewStatus.DISMISSED, ReviewStatus.UNREVIEWED]
    note: str | None = Field(default=None, max_length=2000)


class TranscriptOut(ORM):
    id: uuid.UUID
    speaker: str
    start_ms: int
    end_ms: int
    text: str
    confidence: float | None
    engine: str


class SignalOut(ORM):
    kind: SignalKind
    t_ms: int
    data: dict[str, Any]


class RecordingOut(ORM):
    id: uuid.UUID
    status: RecordingStatus
    mime_type: str
    offset_ms: int
    duration_ms: int | None
    size_bytes: int
    created_at: datetime


class CategoryOut(ORM):
    id: uuid.UUID
    key: str
    label: str
    description: str
    built_in: bool
    enabled: bool
    quick_tag: bool
    sort_order: int


class CategoryIn(BaseModel):
    label: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=400)
    quick_tag: bool = True


class CategoryUpdateIn(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=80)
    description: str | None = Field(default=None, max_length=400)
    enabled: bool | None = None
    quick_tag: bool | None = None
    sort_order: int | None = Field(default=None, ge=0, le=1000)


class CapabilitiesOut(BaseModel):
    """What this server can do, so the UI shows 'unavailable' honestly."""

    transcription: Literal["available", "disabled", "unavailable"]
    transcription_detail: str
    ai_descriptions: Literal["available", "disabled"]
    ai_detail: str
    recording: Literal["available", "unavailable"]
    recording_detail: str


class SessionReplayOut(BaseModel):
    session: LiveSessionOut
    candidate_name: str
    mode: str
    scopes: dict[str, bool]
    signals: list[SignalOut]
    transcript: list[TranscriptOut]
    observations: list[ObservationOut]
    recordings: list[RecordingOut]
    categories: list[CategoryOut]


class CandidateLiveOut(BaseModel):
    session_id: uuid.UUID | None
    open: bool
    # Effective permissions for this interview right now (mode + agreement).
    scopes: dict[str, bool]
    ice_servers: list[dict[str, Any]]


class RecordingStartIn(BaseModel):
    mime_type: str = Field(pattern=r"^(video|audio)/webm(;\s*codecs=[\w.,\s]+)?$", max_length=80)
    offset_ms: int = Field(ge=0)
