/** Wire types for the live interview socket. The server validates every inbound
 * measurement against strict schemas (backend/app/schemas/live.py); keep in step. */

import type { Schemas } from "@/lib/api";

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
}

export interface AudioSample {
  level_db: number;
  peak_db: number;
  noise_floor_db: number;
  speech: number;
  clipping: boolean;
  silence_ms: number;
}

export interface TrackingEvent {
  tracker: "face" | "hands" | "pose" | "audio" | "camera" | "microphone";
  state: "started" | "unavailable" | "resumed" | "stopped";
  reason?: string | null;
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
};
