/** Wire types for the live interview socket. The server validates every inbound
 * measurement against strict schemas (backend/app/schemas/live.py); keep in step. */

import type { Schemas } from "@/lib/api";
import type { DirectionSummary } from "./dsp.ts";

export type Role = "candidate" | "staff";
export type TrackerState = "ok" | "unavailable" | "off";
export type GazeRegion = "center" | "left" | "right" | "up" | "down" | "unknown";
export type HandRegion = "face" | "torso" | "low" | "out";

export interface HandSample {
  visible: number;
  activity: number;
  gestures: number;
  path: [number, number][];
  region: HandRegion;
}

export interface VisualSample {
  fps: number;
  trackers: { face: TrackerState; hands: TrackerState; pose: TrackerState; reason?: string | null };
  face_visible: number;
  faces: number;
  /** Things in the picture besides the candidate that do not belong in front of someone
   * sitting an exam (a phone, a book). A count, never what it thought it saw. */
  objects: number;
  face_quality: number;
  head: { yaw: number; pitch: number; roll: number } | null;
  gaze: {
    region: GazeRegion;
    x: number;
    y: number;
    confidence: number;
    on_screen: number;
    transitions: number;
    blinks: number;
  } | null;
  body_visible: number;
  posture: { shoulders_visible: number; shoulder_tilt: number; center_x: number; scale: number } | null;
  left_hand: HandSample | null;
  right_hand: HandSample | null;
  eyes?: Eyes | null;
  rates?: VisionRates | null;
}

export interface EyeMeasure {
  tracked: number;
  openness: number;
  aperture: number;
  iris_x: number;
  iris_y: number;
  iris_px: number;
  jitter: number;
  /** This eye's rotation within the head (eye-in-head), degrees. */
  yaw?: number | null;
  pitch?: number | null;
}

export interface Eyes {
  state: "ok" | "lost" | "unavailable";
  loss_reason: string | null;
  fps: number;
  resolution_ms: number;
  left: EyeMeasure | null;
  right: EyeMeasure | null;
  blinks: number;
  blink_ms: number[];
  closed_ms: number;
  /** Gaze relative to the camera (head + eyes). */
  gaze_yaw: number | null;
  gaze_pitch: number | null;
  /** Both eyes' rotation within the head (independent of head pose). */
  eye_yaw?: number | null;
  eye_pitch?: number | null;
  /** Time with no gaze estimate because the eyes were closed. */
  gaze_unavailable_ms?: number;
  gaze_confidence: number;
  dwell_ms: number;
  calibrated: boolean;
  screen_x: number | null;
  screen_y: number | null;
  calibration_error: number | null;
  glare: number;
  eye_luma: number;
}

export type Direction = DirectionSummary;

export interface PipelineInfo {
  name: "camera" | "face" | "eyes" | "hands" | "pose" | "audio" | "direction" | "transcription";
  state: TrackerState;
  runs_on: "gpu" | "cpu" | "audio-thread" | "worker" | "server" | "none";
  target_fps: number;
  /** Counted over the last seconds; null = not measured. */
  measured_fps?: number | null;
  ms_per_frame?: number | null;
}

/** Measured processing rates for one second (counted, never targets). */
export interface VisionRates {
  camera: number;
  face: number;
  hands: number;
  pose: number;
  face_ms: number;
  hands_ms: number;
  pose_ms: number;
  latency_ms: number;
  skipped: number;
}

export interface DeviceReport {
  camera_width: number;
  camera_height: number;
  camera_fps: number;
  mic_channels: number;
  mic_sample_rate: number;
  mic_array: string | null;
  gpu: "webgl2" | "webgl" | "none";
  pipelines: PipelineInfo[];
  limits: string[];
}

export interface TurnEvent {
  speaker: "candidate" | "staff";
  speaking: boolean;
}

export type Point = [number, number];
export interface EyeOverlay {
  contour: Point[];
  iris: Point[];
  gaze: Point | null;
  open: boolean;
}
export interface Overlay {
  eyes_state: "ok" | "lost" | "unavailable" | "off";
  left_eye: EyeOverlay | null;
  right_eye: EyeOverlay | null;
  face_box: [number, number, number, number] | null;
  hands: Point[][];
  pose: [number, number, number][];
  gaze_confidence: number;
  /** Current approximate gaze (live display only; relayed, never stored). */
  gaze?: OverlayGaze | null;
  /** Head direction for drawing: origin at the nose tip, direction in image space. */
  head_origin?: Point | null;
  head_vec?: Point | null;
  /** Why the eyes can't be measured right now, in plain words. */
  eyes_reason?: string | null;
}

export interface OverlayGaze {
  direction: GazeRegion;
  since_ms: number;
  yaw: number | null;
  pitch: number | null;
  confidence: number;
  /** Calibrated point on the candidate's screen (0..1 = on screen), only when calibrated. */
  screen: [number, number] | null;
  calibration_error: number | null;
  /** False while no direction can be given (eyes closed for a blink, not measurable). */
  available?: boolean;
  unavailable_reason?: string | null;
  /** Eye-in-head (both eyes combined) and head pose, measured separately. */
  eye_yaw?: number | null;
  eye_pitch?: number | null;
  head_yaw?: number | null;
  head_pitch?: number | null;
  head_roll?: number | null;
  eyes_used?: "both" | "left" | "right" | null;
  disagreement?: boolean;
}

/** Result of the candidate's optional guided gaze check: how well the eye angle followed the
 * eyes, separately from the head, on this camera. Numbers and pass flags only. */
export type GazeCheck = import("./gaze-check").GazeCheckResult;

/** The approximate gaze direction changed (timed by the first frame in the new direction). */
export interface GazeEvent {
  direction: GazeRegion;
  previous?: GazeRegion | null;
  confidence: number;
  calibrated: boolean;
  yaw?: number | null;
  pitch?: number | null;
  eye_yaw?: number | null;
  eye_pitch?: number | null;
  head_yaw?: number | null;
  head_pitch?: number | null;
  reason?: string | null;
}

export interface AudioSample {
  level_db: number;
  peak_db: number;
  noise_floor_db: number;
  speech: number;
  clipping: boolean;
  silence_ms: number;
  direction?: Direction | null;
}

export interface TrackingEvent {
  tracker: "face" | "hands" | "pose" | "eyes" | "audio" | "direction" | "camera" | "microphone";
  state: "started" | "unavailable" | "resumed" | "stopped" | "calibrated";
  reason?: string | null;
}

/** Setup checks (see backend schemas/live.py). Facts about the interview window and paired
 * devices, never about what the candidate did or meant. */
export interface FocusEvent {
  fullscreen: boolean | null;
  visible: boolean;
  focused: boolean;
  cause: "fullscreen_exit" | "fullscreen_enter" | "hidden" | "visible" | "blur" | "focus" | "state";
}

export interface ScreenEvent {
  state: "sharing" | "stopped" | "declined" | "unsupported";
  surface?: "monitor" | "window" | "browser" | "unknown" | null;
  displays?: "one" | "several" | "unknown";
}

export interface AppMatch {
  id: string;
  name: string;
  category: "remote_control" | "virtual_camera" | "streaming" | "ai_assistant";
}

export interface AppsEvent {
  state: "connected" | "report" | "stopped" | "lost";
  os?: "macOS" | "Windows" | "Linux" | "other" | null;
  running: AppMatch[];
  started: string[];
  closed: string[];
  silent_s?: number | null;
}

export interface PhoneEvent {
  state: "connected" | "hidden" | "visible" | "moved" | "lost" | "closed";
  motion?: number | null;
  silent_s?: number | null;
}

export type Scopes = Record<string, boolean>;
export interface PeerInfo {
  id: string;
  role: Role;
  name: string;
}

export type Observation = Schemas["ObservationOut"];
export type TranscriptSegment = Schemas["TranscriptOut"];
export type Category = Pick<Schemas["CategoryOut"], "key" | "label" | "built_in" | "quick_tag">;

export interface Capabilities {
  transcription: string;
  transcription_detail: string;
  ai_descriptions: string;
  ai_detail: string;
}

export type ServerMessage =
  | {
      type: "welcome";
      peer: PeerInfo;
      peers: PeerInfo[];
      clock_ms: number;
      scopes: Scopes;
      ice_servers: RTCIceServer[];
      capabilities?: Capabilities;
      categories?: Category[];
    }
  | { type: "peer_joined"; peer: PeerInfo }
  | { type: "peer_left"; peer: PeerInfo }
  | { type: "rtc"; from: string; data: RtcPayload }
  | { type: "signal"; kind: "visual"; t_ms: number; data: VisualSample }
  | { type: "signal"; kind: "audio"; t_ms: number; data: AudioSample }
  | { type: "signal"; kind: "tracking"; t_ms: number; data: TrackingEvent }
  | { type: "signal"; kind: "device"; t_ms: number; data: DeviceReport }
  | { type: "signal"; kind: "turn"; t_ms: number; data: TurnEvent }
  | { type: "signal"; kind: "gaze"; t_ms: number; data: GazeEvent }
  | { type: "signal"; kind: "gaze_check"; t_ms: number; data: GazeCheck }
  | { type: "signal"; kind: "focus"; t_ms: number; data: FocusEvent }
  | { type: "signal"; kind: "screen"; t_ms: number; data: ScreenEvent }
  | { type: "signal"; kind: "apps"; t_ms: number; data: AppsEvent }
  | { type: "signal"; kind: "phone"; t_ms: number; data: PhoneEvent }
  | { type: "overlay"; t_ms: number; data: Overlay }
  | { type: "observation"; observation: Observation }
  | { type: "observation_updated"; observation: Observation }
  | { type: "transcript"; segment: TranscriptSegment }
  | { type: "scopes"; scopes: Scopes }
  | { type: "rejected"; scope: string; reason: string }
  | { type: "capability"; transcription: string; detail: string }
  | { type: "session_ended"; reason: string | null }
  | { type: "pong"; t: number; clock_ms: number }
  | { type: "error"; error: string };

export type RtcPayload =
  | { kind: "description"; description: RTCSessionDescriptionInit }
  | { kind: "candidate"; candidate: RTCIceCandidateInit };

/** Categories the agreement covers, as the candidate saw them. */
export const SCOPE_LABEL: Record<string, string> = {
  live_video: "Camera",
  live_audio: "Microphone",
  transcription: "Transcript",
  visual_observation: "Visual observation",
  audio_observation: "Audio observation",
  ai_descriptions: "AI summaries",
  session_recording: "Recording",
  fullscreen: "Full screen",
  screen_share: "Screen sharing",
  app_check: "App check",
  phone_companion: "Phone companion",
};
