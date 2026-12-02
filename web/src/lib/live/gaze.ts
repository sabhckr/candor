/** Approximate gaze direction: classification and change events.
 *
 * Six directions: center, left, right, up, down, unknown. Left and right are the
 * candidate's own. Without calibration the direction comes from eye-in-head plus head angles
 * relative to the camera (approximate). With a calibration it comes from the estimated
 * point on the candidate's screen, and "center" means on the screen.
 *
 * A change needs 150 ms of agreement (single noisy frames don't count); becoming "unknown"
 * needs 300 ms of tracking loss or low confidence, so a blink or one bad frame doesn't
 * flicker the display. While the eyes are closed (a blink) no direction is measured: the
 * live display shows gaze as unavailable at once, and a closure that lasts 300 ms or more
 * is recorded as unknown. Nothing is filled in for the closed frames.
 *
 * These are directions the eyes pointed, nothing more: never attention, honesty or intent.
 * Pure and DOM-free (runs in the vision worker and in unit tests).
 */

import type { GazeRegion } from "./protocol";

export const CHANGE_MS = 150;
export const UNKNOWN_MS = 300;
export const MIN_CONFIDENCE = 0.3;
/** Half-widths of the uncalibrated "center" zone, in degrees from the camera axis. */
export const CENTER_YAW_DEG = 18;
export const CENTER_PITCH_DEG = 15;

/** Once outside the center zone, the direction returns to center only inside 80% of the
 * threshold, so a gaze resting near the boundary doesn't flicker between the two. */
export const EXIT_FRACTION = 0.8;

export function directionFromAngles(yaw: number, pitch: number, current: GazeRegion = "center"): GazeRegion {
  const nx = yaw / CENTER_YAW_DEG, ny = pitch / CENTER_PITCH_DEG;
  const r = current === "center" || current === "unknown" ? 1 : EXIT_FRACTION;
  if (Math.abs(nx) < r && Math.abs(ny) < r) return "center";
  if (Math.abs(nx) >= Math.abs(ny)) return yaw > 0 ? "left" : "right";
  return pitch > 0 ? "up" : "down";
}

/** From a calibrated screen point (0..1 on screen; x grows toward the candidate's right). */
export function directionFromScreen(x: number, y: number): GazeRegion {
  const m = 0.05;
  if (x >= -m && x <= 1 + m && y >= -m && y <= 1 + m) return "center";
  const dx = x < 0 ? -x : x > 1 ? x - 1 : 0;
  const dy = y < 0 ? -y : y > 1 ? y - 1 : 0;
  // The screen's left edge is the candidate's left.
  if (dx >= dy) return x < 0 ? "left" : "right";
  return y < 0 ? "up" : "down";
}

export type GazeInput =
  | {
      kind: "measured";
      /** Gaze relative to the camera (head + eyes). */
      yaw: number;
      pitch: number;
      confidence: number;
      screen: [number, number] | null;
      /** The two parts, measured separately: eyes within the head, and the head. */
      eyeYaw?: number;
      eyePitch?: number;
      headYaw?: number;
      headPitch?: number;
    }
  | { kind: "lost"; reason: string };

export interface GazeChange {
  direction: GazeRegion;
  previous: GazeRegion | null;
  /** When the new direction started (first frame that showed it). */
  atMs: number;
  confidence: number;
  calibrated: boolean;
  yaw: number | null;
  pitch: number | null;
  eyeYaw: number | null;
  eyePitch: number | null;
  headYaw: number | null;
  headPitch: number | null;
  reason: string | null;
}

const parts = (i: { eyeYaw?: number; eyePitch?: number; headYaw?: number; headPitch?: number }) => ({
  eyeYaw: i.eyeYaw ?? null,
  eyePitch: i.eyePitch ?? null,
  headYaw: i.headYaw ?? null,
  headPitch: i.headPitch ?? null,
});

export class GazeClassifier {
  direction: GazeRegion = "unknown";
  since: number | null = null;
  /** Changes between two known directions (unknown periods are not counted as changes). */
  changes = 0;
  private pending: { d: GazeRegion; since: number } | null = null;
  private lastKnown: GazeRegion | null = null;
  private latest: Omit<GazeChange, "direction" | "previous" | "atMs"> = {
    confidence: 0, calibrated: false, yaw: null, pitch: null, eyeYaw: null, eyePitch: null, headYaw: null, headPitch: null, reason: null,
  };

  /** Classify one frame. Returns the change, if this frame completed one. */
  update(input: GazeInput, tMs: number): GazeChange | null {
    let d: GazeRegion;
    if (input.kind === "lost") {
      d = "unknown";
      this.latest = { confidence: 0, calibrated: false, yaw: null, pitch: null, eyeYaw: null, eyePitch: null, headYaw: null, headPitch: null, reason: input.reason };
    } else if (input.confidence < MIN_CONFIDENCE) {
      d = "unknown";
      this.latest = { confidence: input.confidence, calibrated: false, yaw: input.yaw, pitch: input.pitch, ...parts(input), reason: "eye detail too uncertain for a direction" };
    } else {
      d = input.screen ? directionFromScreen(input.screen[0], input.screen[1]) : directionFromAngles(input.yaw, input.pitch, this.direction);
      this.latest = { confidence: input.confidence, calibrated: input.screen !== null, yaw: input.yaw, pitch: input.pitch, ...parts(input), reason: null };
    }
    if (this.since === null && d !== "unknown") {
      // First measurement: no 150 ms wait needed to leave the initial unknown state.
      return this.commit(d, tMs);
    }
    if (d === this.direction) {
      this.pending = null;
      return null;
    }
    if (!this.pending || this.pending.d !== d) {
      this.pending = { d, since: tMs };
      return null;
    }
    if (tMs - this.pending.since >= (d === "unknown" ? UNKNOWN_MS : CHANGE_MS)) {
      return this.commit(d, this.pending.since);
    }
    return null;
  }

  private commit(d: GazeRegion, at: number): GazeChange {
    const previous = this.since === null ? null : this.direction;
    if (d !== "unknown" && this.lastKnown !== null && d !== this.lastKnown) this.changes += 1;
    if (d !== "unknown") this.lastKnown = d;
    this.direction = d;
    this.since = at;
    this.pending = null;
    const l = this.latest;
    return { direction: d, previous, atMs: at, ...l, reason: d === "unknown" ? l.reason : null };
  }

  /** How long the current direction has held at time tMs. */
  heldMs(tMs: number): number {
    return this.since === null ? 0 : Math.max(0, tMs - this.since);
  }
}

/** Contiguous periods of one direction, from the change events (sorted by t), clipped to
 * [from, to]. The last period runs to `to`. Used by the change log and the timeline. */
export interface GazeSegment {
  t: number;
  end: number;
  direction: GazeRegion;
  calibrated: boolean;
  confidence: number;
}

export function gazeSegments(events: { t: number; d: { direction: GazeRegion; calibrated: boolean; confidence: number } }[], from: number, to: number): GazeSegment[] {
  const out: GazeSegment[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.t > to) break;
    const end = Math.min(to, i + 1 < events.length ? events[i + 1].t : to);
    if (end <= from) continue;
    const prev = out.at(-1);
    // Repeated events for the same direction (e.g. after a reconnect) extend one period.
    if (prev && prev.direction === e.d.direction && prev.end >= Math.max(from, e.t)) {
      prev.end = end;
      continue;
    }
    out.push({ t: Math.max(from, e.t), end, direction: e.d.direction, calibrated: e.d.calibrated, confidence: e.d.confidence });
  }
  return out;
}
