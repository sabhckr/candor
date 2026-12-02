/** Landmark overlay frames on the interviewer's side, aligned with the video.
 *
 * Overlay frames come through the server socket, video comes peer to peer and sits in a
 * jitter buffer, so they arrive at different delays. Each frame carries the session time
 * it was measured; the frame drawn is the one measured when the video frame now on screen
 * was captured (now minus the estimated video delay). Held outside React state so a
 * 12 Hz stream doesn't re-render the page. */

import type { EyeOverlay, Overlay, Point } from "./protocol";

const KEEP_MS = 4000;
const STALE_MS = 700;

export class OverlayBuffer {
  private frames: { t: number; d: Overlay }[] = [];
  /** Estimated delay of the video now on screen behind its capture (ms), from WebRTC stats. */
  videoDelayMs: number | null = null;
  received = 0;

  push(t: number, d: Overlay) {
    this.received += 1;
    // Frames normally arrive in order; keep the buffer sorted if one doesn't.
    let i = this.frames.length;
    while (i > 0 && this.frames[i - 1].t > t) i--;
    this.frames.splice(i, 0, { t, d });
    const cutoff = this.frames[this.frames.length - 1].t - KEEP_MS;
    while (this.frames.length && this.frames[0].t < cutoff) this.frames.shift();
  }

  /** The frame matching the video shown at session time `now`, or null if none is current. */
  at(now: number): { frame: Overlay; t: number; offsetMs: number } | null {
    if (!this.frames.length) return null;
    const target = now - (this.videoDelayMs ?? 0);
    let best = this.frames[0];
    for (const f of this.frames) {
      if (f.t <= target) best = f;
      else break;
    }
    const offset = target - best.t;
    if (Math.abs(offset) > STALE_MS) return null;
    return { frame: best.d, t: best.t, offsetMs: Math.round(offset) };
  }

  /** Like at(), but blends the two frames either side of the video's capture time, so
   * landmarks glide at the display's frame rate instead of jumping 12 times a second.
   * Never extrapolates: past the newest frame it holds that frame. */
  atSmooth(now: number): { frame: Overlay; t: number; offsetMs: number } | null {
    const hit = this.at(now);
    if (!hit) return null;
    const target = now - (this.videoDelayMs ?? 0);
    const i = this.frames.findIndex((f) => f.t === hit.t);
    const next = this.frames[i + 1];
    if (!next || next.t <= hit.t || target <= hit.t) return hit;
    const k = Math.min(1, (target - hit.t) / (next.t - hit.t));
    // Only blend across gaps a frame or two long; longer gaps hold the earlier frame.
    if (next.t - hit.t > 250) return hit;
    return { ...hit, frame: blend(hit.frame, next.d, k), offsetMs: 0 };
  }

  clear() {
    this.frames = [];
  }
}

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const lerpPoints = (a: Point[], b: Point[], k: number): Point[] =>
  a.length === b.length ? a.map((p, i) => [lerp(p[0], b[i][0], k), lerp(p[1], b[i][1], k)] as Point) : k < 0.5 ? a : b;

function blendEye(a: EyeOverlay | null, b: EyeOverlay | null, k: number): EyeOverlay | null {
  if (!a || !b) return k < 0.5 ? a : b;
  return {
    contour: lerpPoints(a.contour, b.contour, k),
    iris: lerpPoints(a.iris, b.iris, k),
    gaze: a.gaze && b.gaze ? [lerp(a.gaze[0], b.gaze[0], k), lerp(a.gaze[1], b.gaze[1], k)] : k < 0.5 ? a.gaze : b.gaze,
    open: k < 0.5 ? a.open : b.open,
  };
}

/** Positions are interpolated; states and categories (direction, open/closed, reasons) are
 * taken from whichever frame is nearer, never mixed. */
export function blend(a: Overlay, b: Overlay, k: number): Overlay {
  const near = k < 0.5 ? a : b;
  const box =
    a.face_box && b.face_box
      ? (a.face_box.map((v, i) => lerp(v, (b.face_box as number[])[i], k)) as [number, number, number, number])
      : near.face_box;
  const ga = a.gaze, gb = b.gaze;
  const gaze =
    ga && gb && ga.direction === gb.direction
      ? {
          ...gb,
          since_ms: Math.round(lerp(ga.since_ms, gb.since_ms, k)),
          yaw: ga.yaw !== null && gb.yaw !== null ? lerp(ga.yaw, gb.yaw, k) : gb.yaw,
          pitch: ga.pitch !== null && gb.pitch !== null ? lerp(ga.pitch, gb.pitch, k) : gb.pitch,
          confidence: lerp(ga.confidence, gb.confidence, k),
          screen: ga.screen && gb.screen ? ([lerp(ga.screen[0], gb.screen[0], k), lerp(ga.screen[1], gb.screen[1], k)] as [number, number]) : gb.screen,
        }
      : (near.gaze ?? null);
  return {
    ...near,
    left_eye: blendEye(a.left_eye, b.left_eye, k),
    right_eye: blendEye(a.right_eye, b.right_eye, k),
    face_box: box,
    hands: a.hands.length === b.hands.length ? a.hands.map((h, i) => lerpPoints(h, b.hands[i], k)) : near.hands,
    pose:
      a.pose.length === b.pose.length
        ? a.pose.map((p, i) => [lerp(p[0], b.pose[i][0], k), lerp(p[1], b.pose[i][1], k), lerp(p[2], b.pose[i][2], k)] as [number, number, number])
        : near.pose,
    gaze_confidence: lerp(a.gaze_confidence, b.gaze_confidence, k),
    gaze,
  };
}
