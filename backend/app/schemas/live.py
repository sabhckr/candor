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


class EyeMeasure(Strict):
    """One eye over a one-second window (the candidate's own left or right)."""

    tracked: Unit  # share of frames this eye's landmarks were usable
    # Eyelid opening relative to this candidate's own open-eye baseline (1 = usual opening).
    openness: Unit
    # Raw lid gap divided by eye width, before normalisation.
    aperture: Unit
    # Iris centre (the pupil-centre estimate) within the eye opening:
    # x + toward the candidate's left, y + up; 0 = centred.
    iris_x: Signed
    iris_y: Signed
    # Iris diameter in camera pixels: how much detail the measurement had to work with.
    iris_px: float = Field(ge=0, le=400)
    # Frame-to-frame variation of the iris estimate after smoothing (tracking noise).
    jitter: Unit
    # This eye's rotation within the head (eye-in-head), degrees: yaw + toward the
    # candidate's left, pitch + up. Measured in the head's own frame, so turning the head
    # alone does not change it. None while the eye was closed or unusable.
    yaw: Degrees | None = None
    pitch: Degrees | None = None


class Eyes(Strict):
    """Ocular measurements. Pupil size is not measured: a webcam cannot resolve it reliably."""

    state: Literal["ok", "lost", "unavailable"]
    # Why the eyes could not be measured for most of the window, in plain words.
    loss_reason: str | None = Field(default=None, max_length=120)
    fps: float = Field(ge=0, le=120)
    # Smallest blink-duration difference this frame rate can resolve.
    resolution_ms: int = Field(ge=0, le=1000)
    left: EyeMeasure | None = None
    right: EyeMeasure | None = None
    blinks: int = Field(ge=0, le=30)
    blink_ms: list[Annotated[int, Field(ge=0, le=2000)]] = Field(
        default_factory=list, max_length=30
    )
    # Longest continuous closure of 500 ms or more in the window.
    closed_ms: int = Field(ge=0, le=1000)
    # Estimated gaze direction relative to the camera (head + eyes), degrees: yaw + toward
    # the candidate's left, pitch + up.
    gaze_yaw: Degrees | None = None
    gaze_pitch: Degrees | None = None
    # Both eyes' rotation within the head, combined (eye-in-head, independent of head pose).
    eye_yaw: Degrees | None = None
    eye_pitch: Degrees | None = None
    # Time in the window with no gaze estimate because the eyes were closed (blinks).
    gaze_unavailable_ms: int = Field(default=0, ge=0, le=1000)
    gaze_confidence: Unit
    # How long the estimate has stayed in the current region, continuing across windows.
    dwell_ms: int = Field(ge=0, le=3_600_000)
    calibrated: bool
    # Calibrated gaze point on the candidate's screen (0..1 = on screen), when calibrated.
    screen_x: float | None = Field(default=None, ge=-1, le=2)
    screen_y: float | None = Field(default=None, ge=-1, le=2)
    calibration_error: Unit | None = None  # mean calibration residual, share of screen width
    glare: Unit  # share of eye pixels saturated by reflections (glasses, lights)
    eye_luma: float = Field(ge=0, le=255)


class VisionRates(Strict):
    """Measured processing rates for one second: counted, never targets or estimates."""

    camera: float = Field(ge=0, le=240)  # camera frames that reached the measurement worker
    face: float = Field(ge=0, le=240)  # frames the face and eye model finished
    hands: float = Field(ge=0, le=240)
    pose: float = Field(ge=0, le=240)
    # Mean time each model took per frame, in milliseconds (GPU work included).
    face_ms: float = Field(ge=0, le=5000)
    hands_ms: float = Field(ge=0, le=5000)
    pose_ms: float = Field(ge=0, le=5000)
    # Mean time from a frame reaching the worker to its face landmarks being ready.
    latency_ms: float = Field(ge=0, le=5000)
    # Camera frames skipped because the worker was still busy with an earlier one.
    skipped: int = Field(ge=0, le=240)


class VisualSample(Strict):
    """One-second summary computed in the candidate's browser."""

    fps: float = Field(ge=0, le=120)
    trackers: TrackerStatus
    face_visible: Unit
    faces: int = Field(ge=0, le=6)
    # Things in the picture besides the candidate that do not belong in front of someone
    # sitting an exam (a phone, a book). A count only: never what the browser thought it
    # saw. Defaults to none, so a page from before this existed still validates.
    objects: int = Field(default=0, ge=0, le=8)
    face_quality: Unit
    head: HeadPose | None = None
    gaze: Gaze | None = None
    body_visible: Unit
    posture: Posture | None = None
    left_hand: Hand | None = None
    right_hand: Hand | None = None
    eyes: Eyes | None = None
    rates: VisionRates | None = None


class Direction(Strict):
    """Horizontal direction sound arrives from, estimated from a multichannel microphone.

    Needs two or more channels; an angle also needs the array's geometry. Without it only the
    side is given (`lateral`), and with one channel nothing (`unavailable`, with the reason)."""

    state: Literal["ok", "lateral", "unavailable"]
    reason: str | None = Field(default=None, max_length=160)
    method: Literal["srp-phat", "gcc-phat", "level", "none"]
    channels: int = Field(ge=0, le=32)
    sample_rate: int = Field(ge=0, le=192_000)
    array: str | None = Field(default=None, max_length=60)  # geometry profile used
    # Degrees, 0 = straight ahead of the microphone, + toward the candidate's left.
    bearing: Degrees | None = None
    spread: float | None = Field(default=None, ge=0, le=180)
    confidence: Unit
    active: Unit  # share of the window with sound loud enough to locate
    side: Literal["left", "center", "right"] | None = None
    tdoa_us: float | None = Field(default=None, ge=-5000, le=5000)
    level_diff_db: float | None = Field(default=None, ge=-60, le=60)
    # Energy per direction bin for the radar (evenly spaced over the array's field of view).
    bins: list[Unit] = Field(default_factory=list, max_length=36)
    field_deg: Literal[180, 360] = 180


class AudioSample(Strict):
    level_db: float = Field(ge=-120, le=0)
    peak_db: float = Field(ge=-120, le=0)
    noise_floor_db: float = Field(ge=-120, le=0)
    speech: Unit  # share of the window with speech activity
    clipping: bool
    # Length of the current silence, if the candidate is not speaking.
    silence_ms: int = Field(ge=0, le=3_600_000)
    direction: Direction | None = None


class TrackingEvent(Strict):
    tracker: Literal["face", "hands", "pose", "eyes", "audio", "direction", "camera", "microphone"]
    state: Literal["started", "unavailable", "resumed", "stopped", "calibrated"]
    reason: str | None = Field(default=None, max_length=120)


Pipeline = Literal["camera", "face", "eyes", "hands", "pose", "audio", "direction", "transcription"]


class PipelineInfo(Strict):
    name: Pipeline
    state: TrackerState
    # Where it runs: GPU (WebGL) or CPU (WASM) for vision, audio thread or worker for sound.
    runs_on: Literal["gpu", "cpu", "audio-thread", "worker", "server", "none"]
    target_fps: float = Field(ge=0, le=120)
    # What was actually achieved, counted over the last few seconds. None = not measured.
    measured_fps: float | None = Field(default=None, ge=0, le=240)
    ms_per_frame: float | None = Field(default=None, ge=0, le=5000)


class DeviceReport(Strict):
    """What the candidate's device can measure, sent when measurement starts."""

    camera_width: int = Field(ge=0, le=8192)
    camera_height: int = Field(ge=0, le=8192)
    camera_fps: float = Field(ge=0, le=240)
    mic_channels: int = Field(ge=0, le=32)
    mic_sample_rate: int = Field(ge=0, le=192_000)
    mic_array: str | None = Field(default=None, max_length=60)
    gpu: Literal["webgl2", "webgl", "none"]
    pipelines: list[PipelineInfo] = Field(default_factory=list, max_length=10)
    # Plain statements of what this hardware cannot measure.
    limits: list[Annotated[str, Field(max_length=200)]] = Field(default_factory=list, max_length=8)


class TurnEvent(Strict):
    """Someone started or stopped speaking (voice activity, not words)."""

    speaker: Literal["candidate", "staff"]
    speaking: bool


GazeDirection = Literal["center", "left", "right", "up", "down", "unknown"]


GazeDeg = Annotated[float, Field(ge=-90, le=90)]


class _CheckPart(Strict):
    # "pass" is a Python keyword: the field is pass_ in code and "pass" on the wire.
    model_config = ConfigDict(extra="forbid", serialize_by_alias=True)


class GazeCheckA(_CheckPart):
    """Eyes only, head still: eye-angle change per target (degrees) and the largest head
    change during those steps."""

    pass_: bool | None = Field(alias="pass")
    left: GazeDeg | None = None
    right: GazeDeg | None = None
    up: GazeDeg | None = None
    down: GazeDeg | None = None
    head_max: GazeDeg | None = None


class GazeCheckB(_CheckPart):
    """Eyes held on a dot while the head turns and nods: slope and correlation of the eye
    angle against the head angle (ideal slope -1), and how far the head moved."""

    pass_: bool | None = Field(alias="pass")
    yaw_slope: float | None = Field(default=None, ge=-10, le=10)
    yaw_r: float | None = Field(default=None, ge=-1, le=1)
    head_yaw_range: GazeDeg | None = Field(default=None, ge=0)
    pitch_slope: float | None = Field(default=None, ge=-10, le=10)
    pitch_r: float | None = Field(default=None, ge=-1, le=1)
    head_pitch_range: GazeDeg | None = Field(default=None, ge=0)


class GazeCheckC(_CheckPart):
    """Head and eyes turned in opposite directions: head and eye change (degrees)."""

    pass_: bool | None = Field(alias="pass")
    c1_head_yaw: GazeDeg | None = None
    c1_eye_yaw: GazeDeg | None = None
    c2_head_yaw: GazeDeg | None = None
    c2_eye_yaw: GazeDeg | None = None


class GazeCheckD(_CheckPart):
    """Slow blinks: closures reported as gaze unavailable, never as a direction."""

    pass_: bool | None = Field(alias="pass")
    episodes: int = Field(ge=0, le=100)
    unavailable_share: Unit
    frames: int = Field(ge=0, le=10_000)


class GazeCheck(Strict):
    """Result of the guided gaze-tracking check the candidate chose to run. It checks the
    measurement (does the eye angle follow the eyes, separately from the head, on this
    camera?), never the person. Numbers and pass flags only: no free text."""

    a: GazeCheckA
    b: GazeCheckB
    c: GazeCheckC
    d: GazeCheckD
    # Correction applied to the eye angle for the rest of the session (None = none).
    gain_yaw: float | None = Field(default=None, ge=0.5, le=3)
    gain_pitch: float | None = Field(default=None, ge=0.5, le=3)
    samples: int = Field(ge=0, le=20_000)


class GazeEvent(Strict):
    """The approximate gaze direction changed (after 150 ms of agreement; 300 ms to become
    unknown). Timed by the capture time of the first frame in the new direction. A direction
    of where the eyes pointed, never a statement about attention."""

    direction: GazeDirection
    previous: GazeDirection | None = None
    confidence: Unit
    # True when the direction comes from a calibrated screen point rather than eye angles.
    calibrated: bool
    yaw: Degrees | None = None
    pitch: Degrees | None = None
    # The two parts of that estimate, measured separately.
    eye_yaw: Degrees | None = None
    eye_pitch: Degrees | None = None
    head_yaw: Degrees | None = None
    head_pitch: Degrees | None = None
    # Why it became unknown (tracking loss), in plain words.
    reason: str | None = Field(default=None, max_length=120)


Coord = Annotated[float, Field(ge=-0.5, le=1.5)]
Point = tuple[Coord, Coord]


class EyeOverlay(Strict):
    contour: list[Point] = Field(default_factory=list, max_length=16)
    iris: list[Point] = Field(default_factory=list, max_length=5)  # centre first
    # This eye's rotation within the head, as a drawing direction in image space.
    gaze: tuple[Signed, Signed] | None = None
    open: bool


class OverlayGaze(Strict):
    """The current approximate gaze estimate, for the live display. Relayed, never stored."""

    direction: GazeDirection
    since_ms: int = Field(ge=0, le=3_600_000)  # how long the current direction has held
    yaw: Degrees | None = None
    pitch: Degrees | None = None
    confidence: Unit
    # Calibrated point on the candidate's screen (0..1 = on screen), only when calibrated.
    screen: (
        tuple[Annotated[float, Field(ge=-1, le=2)], Annotated[float, Field(ge=-1, le=2)]] | None
    ) = None
    calibration_error: Unit | None = None
    # False while no direction can be given (eyes closed for a blink, eyes not measurable).
    available: bool = True
    unavailable_reason: str | None = Field(default=None, max_length=120)
    # Eye-in-head (both eyes combined) and head pose, measured separately.
    eye_yaw: Degrees | None = None
    eye_pitch: Degrees | None = None
    head_yaw: Degrees | None = None
    head_pitch: Degrees | None = None
    head_roll: Degrees | None = None
    eyes_used: Literal["both", "left", "right"] | None = None
    # The two eyes pointed too differently to combine; the more reliable one was used.
    disagreement: bool = False


class Overlay(Strict):
    """Landmark positions for drawing over the live video. Relayed, never stored."""

    eyes_state: Literal["ok", "lost", "unavailable", "off"]
    left_eye: EyeOverlay | None = None
    right_eye: EyeOverlay | None = None
    face_box: tuple[Coord, Coord, Coord, Coord] | None = None
    hands: list[Annotated[list[Point], Field(max_length=21)]] = Field(
        default_factory=list, max_length=2
    )
    # Upper-body points (nose, shoulders, elbows, wrists, hips) as [x, y, visibility].
    pose: list[tuple[Coord, Coord, Unit]] = Field(default_factory=list, max_length=13)
    gaze_confidence: Unit = 0.0
    gaze: OverlayGaze | None = None
    # Head direction for drawing: from the nose tip, as a direction in image space.
    head_origin: Point | None = None
    head_vec: tuple[Signed, Signed] | None = None
    # Why the eyes can't be measured right now (glare, too dark, turned away...).
    eyes_reason: str | None = Field(default=None, max_length=120)


# ------------------------------------------------------------------ setup checks


class FocusEvent(Strict):
    """The interview window's state, sent when it changes and every few seconds while it is
    not normal. Says nothing about what else was on screen."""

    # None when the interview does not use full screen or the browser can't do it.
    fullscreen: bool | None
    visible: bool  # the interview tab is the one shown (document.visibilityState)
    focused: bool  # the interview window has keyboard focus
    cause: Literal[
        "fullscreen_exit", "fullscreen_enter", "hidden", "visible", "blur", "focus", "state"
    ]


class ScreenEvent(Strict):
    """Screen sharing state. The shared video goes to interviewers live and is not stored."""

    state: Literal["sharing", "stopped", "declined", "unsupported"]
    # What the candidate picked in the browser's share dialog.
    surface: Literal["monitor", "window", "browser", "unknown"] | None = None
    # Whether the computer reports more than one display (Window Management API).
    displays: Literal["one", "several", "unknown"] = "unknown"


class AppMatch(Strict):
    id: str = Field(max_length=40)
    name: str = Field(max_length=80)
    category: Literal["remote_control", "virtual_camera", "streaming", "ai_assistant"]


class AppsEvent(Strict):
    """Created by the server from the paired app-check helper's reports. Only apps on the
    published list are ever named."""

    state: Literal["connected", "report", "stopped", "lost"]
    os: Literal["macOS", "Windows", "Linux", "other"] | None = None
    running: list[AppMatch] = Field(default_factory=list, max_length=40)
    started: list[str] = Field(default_factory=list, max_length=40)
    closed: list[str] = Field(default_factory=list, max_length=40)
    # Seconds since the previous report, when reports stopped ("lost").
    silent_s: int | None = Field(default=None, ge=0, le=86_400)


class PhoneEvent(Strict):
    """Created by the server from the phone companion page's reports."""

    state: Literal["connected", "hidden", "visible", "moved", "lost", "closed"]
    # Peak acceleration without gravity, m/s², for "moved".
    motion: float | None = Field(default=None, ge=0, le=200)
    silent_s: int | None = Field(default=None, ge=0, le=86_400)


SIGNAL_MODELS: dict[SignalKind, type[Strict]] = {
    SignalKind.VISUAL: VisualSample,
    SignalKind.AUDIO: AudioSample,
    SignalKind.TRACKING: TrackingEvent,
    SignalKind.DEVICE: DeviceReport,
    SignalKind.TURN: TurnEvent,
    SignalKind.GAZE: GazeEvent,
    SignalKind.GAZE_CHECK: GazeCheck,
    SignalKind.FOCUS: FocusEvent,
    SignalKind.SCREEN: ScreenEvent,
    SignalKind.APPS: AppsEvent,
    SignalKind.PHONE: PhoneEvent,
}
# Which agreement category each kind of measurement needs.
SIGNAL_SCOPE: dict[SignalKind, str] = {
    SignalKind.VISUAL: "visual_observation",
    SignalKind.AUDIO: "audio_observation",
    SignalKind.TRACKING: "visual_observation",
    SignalKind.DEVICE: "visual_observation",
    SignalKind.TURN: "audio_observation",
    SignalKind.GAZE: "visual_observation",
    SignalKind.GAZE_CHECK: "visual_observation",
    SignalKind.FOCUS: "fullscreen",
    SignalKind.SCREEN: "screen_share",
    SignalKind.APPS: "app_check",
    SignalKind.PHONE: "phone_companion",
}
# Created only by the server from a paired device's reports, never accepted from a browser.
SERVER_ONLY: frozenset[SignalKind] = frozenset({SignalKind.APPS, SignalKind.PHONE})
# Status reports describe whichever observation category they concern: either is enough.
EITHER_SCOPE: frozenset[SignalKind] = frozenset({SignalKind.TRACKING, SignalKind.DEVICE})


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
