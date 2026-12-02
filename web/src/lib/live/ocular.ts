/** Ocular measurement from MediaPipe face-mesh landmarks (478 points with iris refinement).
 *
 * What a webcam can and cannot give:
 * * Eyelid opening, blinks and their duration (limited by the frame rate).
 * * The iris outline and centre. The pupil sits at the iris centre, so the pupil *centre*
 *   is estimated from it. Pupil *size* is not measured: in visible light at webcam
 *   resolution the pupil/iris boundary is not reliably resolvable.
 * * An approximate gaze direction from head angle plus iris position, optionally
 *   calibrated to the candidate's screen.
 *
 * Conventions follow the rest of Candor, from the candidate's own point of view on the
 * unmirrored camera image: x + toward the candidate's left (image right), y + up.
 *
 * Pure and dependency-free (apart from sibling pure modules) so it can be unit-tested. */

import { OneEuro, RollingPercentile } from "./filters.ts";

export interface P {
  x: number;
  y: number;
  z?: number;
}

// Face-mesh indices. "R" is the candidate's right eye (image left on an unmirrored frame).
export const R_CONTOUR = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
export const L_CONTOUR = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
export const R_IRIS = [468, 469, 470, 471, 472];
export const L_IRIS = [473, 474, 475, 476, 477];
// Six points per eye for the eye aspect ratio: corner, upper, upper, corner, lower, lower.
const R_EAR = [33, 160, 158, 133, 153, 144];
const L_EAR = [362, 385, 387, 263, 373, 380];

export type EyeSide = "left" | "right";

export interface EyeGeometry {
  /** Eye aspect ratio: lid gap relative to eye width (pixel space). */
  ear: number;
  /** Iris centre within the eye opening, normalised: x + candidate's left, y + up. */
  irisX: number;
  irisY: number;
  /** Iris diameter in pixels. */
  irisPx: number;
  /** Eye width (corner to corner) in pixels. */
  widthPx: number;
  /** Bounding box of the eye contour, normalised image coordinates. */
  box: { x0: number; y0: number; x1: number; y1: number };
}

const dist = (a: P, b: P, w: number, h: number) => Math.hypot((a.x - b.x) * w, (a.y - b.y) * h);

/** Measure one eye. `w`/`h` are the frame size in pixels, so distances are isotropic. */
export function eyeGeometry(lm: P[], side: EyeSide, w: number, h: number): EyeGeometry {
  const ear = side === "right" ? R_EAR : L_EAR;
  const iris = side === "right" ? R_IRIS : L_IRIS;
  const contour = side === "right" ? R_CONTOUR : L_CONTOUR;
  const [p1, p2, p3, p4, p5, p6] = ear.map((i) => lm[i]);
  const width = dist(p1, p4, w, h) || 1e-6;
  const earValue = (dist(p2, p6, w, h) + dist(p3, p5, w, h)) / (2 * width);

  // Eye frame: x axis from the image-left corner to the image-right corner (toward the
  // candidate's left), origin at the midpoint, scaled so the corners sit at ±1.
  const a = p1.x < p4.x ? p1 : p4;
  const b = p1.x < p4.x ? p4 : p1;
  const ax = { x: (b.x - a.x) * w, y: (b.y - a.y) * h };
  const half = Math.hypot(ax.x, ax.y) / 2 || 1e-6;
  const ux = { x: ax.x / (2 * half), y: ax.y / (2 * half) };
  const uy = { x: ux.y, y: -ux.x }; // perpendicular pointing up in the image
  const mid = { x: ((a.x + b.x) / 2) * w, y: ((a.y + b.y) / 2) * h };
  const c = lm[iris[0]];
  const d = { x: c.x * w - mid.x, y: c.y * h - mid.y };
  const irisX = (d.x * ux.x + d.y * ux.y) / half;
  // Vertical travel of the iris is smaller than horizontal; scale to a similar range.
  const irisY = (d.x * uy.x + d.y * uy.y) / (half * 0.35);
  const irisPx = Math.max(dist(lm[iris[1]], lm[iris[3]], w, h), dist(lm[iris[2]], lm[iris[4]], w, h));

  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const i of contour) {
    const p = lm[i];
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return {
    ear: earValue,
    irisX: clamp(irisX),
    irisY: clamp(irisY),
    irisPx,
    widthPx: half * 2,
    box: { x0, y0, x1, y1 },
  };
}

export const clamp = (v: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
const deg = (r: number) => (r * 180) / Math.PI;

// ------------------------------------------------------------- eye-in-head

/** Eyeball radius in eye half-widths (≈12 mm eyeball radius over ≈15 mm half-width). An
 * offset of x half-widths from the eye's own neutral position is a rotation of asin(x / R). */
export const EYE_R = 0.8;
/** The two eyes' rotations differing by more than this cannot both be right (normal
 * convergence is a few degrees): use the more reliable eye and lower the confidence. */
export const DISAGREE_YAW_DEG = 12;
export const DISAGREE_PITCH_DEG = 10;

interface V3 {
  x: number;
  y: number;
  z: number;
}
const sub = (a: V3, b: V3): V3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a: V3, b: V3) => a.x * b.x + a.y * b.y + a.z * b.z;
const norm = (a: V3): V3 => {
  const l = Math.hypot(a.x, a.y, a.z) || 1e-9;
  return { x: a.x / l, y: a.y / l, z: a.z / l };
};
const cross = (a: V3, b: V3): V3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

const R_OUT = 33, L_OUT = 263, FOREHEAD = 10, CHIN = 152;

/** The head's own axes, from landmarks: x from the right eye's outer corner to the left's
 * (toward the candidate's left), y from chin to forehead (up), z out of the face. */
export interface HeadFrame {
  o: V3;
  ex: V3;
  ey: V3;
  ez: V3;
  aspect: number;
}

/** Landmarks in one isotropic space (width units), y up, z toward the camera. `aspect` is
 * frame height / width. */
const iso = (p: P, aspect: number): V3 => ({ x: p.x, y: -p.y * aspect, z: -(p.z ?? 0) });

export function headFrame(lm: P[], aspect: number): HeadFrame {
  const r = iso(lm[R_OUT], aspect), l = iso(lm[L_OUT], aspect);
  const ex = norm(sub(l, r));
  const up = sub(iso(lm[FOREHEAD], aspect), iso(lm[CHIN], aspect));
  const d = dot(up, ex);
  const ey = norm({ x: up.x - d * ex.x, y: up.y - d * ex.y, z: up.z - d * ex.z });
  return { o: { x: (l.x + r.x) / 2, y: (l.y + r.y) / 2, z: (l.z + r.z) / 2 }, ex, ey, ez: cross(ex, ey), aspect };
}

/** A landmark in the head's frame: the head's rotation is removed. */
export function toHead(f: HeadFrame, p: P): V3 {
  const v = sub(iso(p, f.aspect), f.o);
  return { x: dot(v, f.ex), y: dot(v, f.ey), z: dot(v, f.ez) };
}

/** Where the iris and upper lid sit within one eye, measured in the head's own frame (so a
 * head turn alone doesn't move them), in eye half-widths from the corners' midpoint:
 * x + toward the candidate's left, y and lid + up. The pupil centre is estimated as the
 * iris centre. */
export interface EyeOffsets {
  x: number;
  y: number;
  lid: number;
}

export function eyeOffsets(lm: P[], side: EyeSide, f: HeadFrame): EyeOffsets {
  const ear = side === "right" ? R_EAR : L_EAR;
  const iris = side === "right" ? R_IRIS : L_IRIS;
  const [c1, u1, u2, c2] = ear.map((i) => toHead(f, lm[i]));
  const mid = { x: (c1.x + c2.x) / 2, y: (c1.y + c2.y) / 2 };
  const half = Math.hypot(c2.x - c1.x, c2.y - c1.y) / 2 || 1e-6;
  const c = toHead(f, lm[iris[0]]);
  return {
    x: (c.x - mid.x) / half,
    y: (c.y - mid.y) / half,
    lid: ((u1.y + u2.y) / 2 - mid.y) / half,
  };
}

/** One eye's rotation within the head, from its offsets relative to its own neutral.
 * Vertical uses the iris and the upper lid together: the upper lid follows the eye up and
 * down (it rides on the eyeball), and it stays visible when looking down hides the iris
 * under the lid. */
export function eyeRotation(o: EyeOffsets, neutral: EyeOffsets): { yaw: number; pitch: number } {
  const v = (o.y - neutral.y + (o.lid - neutral.lid)) / 2;
  return {
    yaw: deg(Math.asin(clamp((o.x - neutral.x) / EYE_R))),
    pitch: deg(Math.asin(clamp(v / EYE_R))),
  };
}

export interface EyeEstimate {
  yaw: number;
  pitch: number;
  /** How much to trust this eye: lid opening × how square-on it is to the camera. */
  weight: number;
}

export interface Binocular {
  yaw: number;
  pitch: number;
  used: "both" | "left" | "right";
  disagreement: boolean;
  /** Multiplier for the gaze confidence (1 = both eyes agree). */
  factor: number;
}

/** Both eyes combined, weighted by reliability. One eye alone is used, with lower
 * confidence, when the other is closed or hidden; eyes that disagree beyond normal
 * convergence are not averaged. */
export function binocular(left: EyeEstimate | null, right: EyeEstimate | null): Binocular | null {
  if (!left && !right) return null;
  if (!left || !right) {
    const e = (left ?? right)!;
    return { yaw: e.yaw, pitch: e.pitch, used: left ? "left" : "right", disagreement: false, factor: 0.7 };
  }
  if (Math.abs(left.yaw - right.yaw) > DISAGREE_YAW_DEG || Math.abs(left.pitch - right.pitch) > DISAGREE_PITCH_DEG) {
    const e = left.weight >= right.weight ? left : right;
    return { yaw: e.yaw, pitch: e.pitch, used: e === left ? "left" : "right", disagreement: true, factor: 0.5 };
  }
  const w = left.weight + right.weight || 1;
  return {
    yaw: (left.yaw * left.weight + right.yaw * right.weight) / w,
    pitch: (left.pitch * left.weight + right.pitch * right.weight) / w,
    used: "both",
    disagreement: false,
    factor: 1,
  };
}

/** Gaze relative to the camera: where the head points plus where the eyes point within it. */
export function combineGaze(head: { yaw: number; pitch: number }, eye: { yaw: number; pitch: number }) {
  return { yaw: clamp(head.yaw + eye.yaw, -180, 180), pitch: clamp(head.pitch + eye.pitch, -180, 180) };
}

/** Each eye's own resting position (where it sits when looking straight ahead) differs
 * between people and with landmark asymmetry (on a real camera the left and right irises
 * rested at +0.10 and -0.07, and ~0.28 above the corner line). The median position while
 * the head roughly faces the camera stands in for it: most of an interview is spent
 * looking at or near the screen. Frozen during and after a calibration, so a fitted
 * calibration keeps meaning the same thing. */
export class NeutralBaseline {
  private rows: { t: number; v: EyeOffsets }[] = [];
  private lastT = -Infinity;
  private cached: EyeOffsets | null = null;
  frozen = false;
  readonly windowMs: number;
  readonly sampleEveryMs: number;
  readonly minSamples: number;

  constructor(windowMs = 120_000, sampleEveryMs = 200, minSamples = 15) {
    this.windowMs = windowMs;
    this.sampleEveryMs = sampleEveryMs;
    this.minSamples = minSamples;
  }

  /** Offer an open eye's offsets from a measured frame. */
  push(v: EyeOffsets, tMs: number, headYaw: number, headPitch: number) {
    if (this.frozen || tMs - this.lastT < this.sampleEveryMs) return;
    // Landmarks are most reliable with the head roughly toward the camera.
    if (Math.abs(headYaw) > 25 || Math.abs(headPitch) > 25) return;
    this.lastT = tMs;
    this.rows.push({ t: tMs, v });
    while (this.rows.length && this.rows[0].t < tMs - this.windowMs) this.rows.shift();
    this.cached = null;
  }

  /** Enough of this person's data for the neutral to be their own. */
  get ready() {
    return this.rows.length >= this.minSamples;
  }

  /** The neutral so far (null before any data). */
  get value(): EyeOffsets | null {
    if (!this.rows.length) return null;
    this.cached ??= {
      x: median(this.rows.map((r) => r.v.x)),
      y: median(this.rows.map((r) => r.v.y)),
      lid: median(this.rows.map((r) => r.v.lid)),
    };
    return this.cached;
  }
}

function median(a: number[]): number {
  const s = [...a].sort((p, q) => p - q);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ------------------------------------------------------------------ blinks

export const BLINK_CLOSE = 0.45; // openness below this (relative to baseline) = closing
export const BLINK_OPEN = 0.6; // above this = open again (hysteresis)
export const BLINK_MAX_MS = 500; // longer closures are reported separately, not as blinks
/** A gap between measured frames longer than this ends any unfinished blink untimed: the
 * eyes were not observed, so neither a blink nor a closure can be claimed. */
export const BLINK_GAP_MS = 1000;

export interface BlinkEvent {
  kind: "blink" | "closure";
  startMs: number;
  durationMs: number;
  /** ± how far the true start and end may lie from the reported ones, from the gaps between
   * the frames either side of each lid change (dropped frames widen it). */
  uncertaintyMs: number;
}

/** Relative eyelid openness and blink events from per-frame aspect ratios.
 *
 * Openness is relative to this person's own recent open-eye level (85th percentile), so
 * naturally narrower or wider eyes are not mistaken for closure.
 *
 * Timing uses the frames' capture times, so frames that were skipped or processed late do
 * not shift a blink: each lid change is placed halfway between the last frame before it and
 * the first frame after it, and the half-gaps are reported as the event's uncertainty. */
export class BlinkDetector {
  private baseline = new RollingPercentile(600);
  private closedAt: number | null = null;
  private closeUncertainty = 0;
  private lastOpenT: number | null = null;
  private lastClosedT: number | null = null;
  private lastT: number | null = null;

  /** Feed one frame. Returns relative openness (0..1) and any completed event. */
  update(ear: number, tMs: number): { openness: number; event: BlinkEvent | null; warm: boolean } {
    if (this.lastT !== null && tMs - this.lastT > BLINK_GAP_MS) this.forget();
    this.lastT = tMs;
    const base = this.baseline.percentile(85);
    const warm = this.baseline.count >= 20 && base !== null && base > 0.05;
    const openness = warm ? clamp(ear / (base as number), 0, 1) : 1;
    // Keep the baseline on open-looking frames only.
    if (!warm || openness > BLINK_OPEN) this.baseline.push(ear);
    let event: BlinkEvent | null = null;
    if (warm) {
      if (this.closedAt === null && openness < BLINK_CLOSE) {
        // The lid closed somewhere between the last open frame and this one.
        const before = this.lastOpenT ?? tMs;
        this.closedAt = (before + tMs) / 2;
        this.closeUncertainty = (tMs - before) / 2;
        this.lastClosedT = tMs;
      } else if (this.closedAt !== null && openness <= BLINK_OPEN) {
        this.lastClosedT = tMs;
      } else if (this.closedAt !== null && openness > BLINK_OPEN) {
        const lastClosed = this.lastClosedT ?? tMs;
        const end = (lastClosed + tMs) / 2;
        const duration = Math.max(0, Math.round(end - this.closedAt));
        event = {
          kind: duration <= BLINK_MAX_MS ? "blink" : "closure",
          startMs: this.closedAt,
          durationMs: duration,
          uncertaintyMs: Math.round(this.closeUncertainty + (tMs - lastClosed) / 2),
        };
        this.closedAt = this.lastClosedT = null;
      }
    }
    if (openness > BLINK_OPEN) this.lastOpenT = tMs;
    return { openness, event, warm };
  }

  /** The eyes were not observed (no face, tracking lost): drop any unfinished blink. */
  forget() {
    this.closedAt = this.lastClosedT = this.lastOpenT = null;
    this.closeUncertainty = 0;
  }

  /** How long the eyes have been closed so far, if they are closed now. */
  closedFor(tMs: number): number {
    return this.closedAt === null ? 0 : tMs - this.closedAt;
  }

  get closed(): boolean {
    return this.closedAt !== null;
  }
}

// ------------------------------------------------------------------ tracking loss

export interface FrameQuality {
  faceFound: boolean;
  headYaw: number;
  irisPx: number;
  eyeWidthPx: number;
  eyeLuma: number | null;
  glare: number | null;
}

/** Why the eyes can't be measured in this frame, or null if they can. */
export function lossReason(q: FrameQuality): string | null {
  if (!q.faceFound) return "no face in view";
  if (Math.abs(q.headYaw) > 40) return "face turned too far from the camera";
  if (q.eyeWidthPx < 14 || q.irisPx < 4) return "eyes too small in the image (distance or camera resolution)";
  if (q.eyeLuma !== null && q.eyeLuma < 40) return "too dark around the eyes";
  if (q.glare !== null && q.glare > 0.15) return "reflections on glasses or eyes";
  return null;
}

/** Confidence (0..1) in a frame's iris-based gaze estimate. */
export function gazeConfidence(q: FrameQuality, openness: number, jitter: number): number {
  if (lossReason(q) !== null) return 0;
  const frontal = clamp(1 - Math.abs(q.headYaw) / 45, 0, 1);
  const detail = clamp((q.irisPx - 4) / 10, 0, 1);
  const light = q.eyeLuma === null ? 1 : clamp((q.eyeLuma - 40) / 50, 0, 1);
  const glare = q.glare === null ? 1 : clamp(1 - q.glare / 0.15, 0, 1);
  const open = clamp((openness - 0.4) / 0.4, 0, 1);
  const steady = clamp(1 - jitter * 2, 0, 1);
  return clamp(frontal * (0.4 + 0.6 * detail) * (0.5 + 0.5 * light) * (0.6 + 0.4 * glare) * open * (0.5 + 0.5 * steady), 0, 1);
}

/** Smoothed iris position for one eye, with a jitter measure (mean |raw - smoothed|). */
export class IrisSmoother {
  private fx = new OneEuro(1.5, 0.05);
  private fy = new OneEuro(1.5, 0.05);
  private lastT = -Infinity;
  jitterSum = 0;
  n = 0;

  update(x: number, y: number, tMs: number) {
    if (tMs - this.lastT > 300) {
      // Tracking was lost: start again rather than gliding from a stale position.
      this.fx.reset();
      this.fy.reset();
    }
    this.lastT = tMs;
    const sx = this.fx.filter(x, tMs);
    const sy = this.fy.filter(y, tMs);
    this.jitterSum += Math.hypot(x - sx, y - sy);
    this.n += 1;
    return { x: sx, y: sy };
  }

  takeJitter(): number {
    const j = this.n ? this.jitterSum / this.n : 0;
    this.jitterSum = 0;
    this.n = 0;
    return clamp(j * 4, 0, 1);
  }
}

// ------------------------------------------------------------------ calibration

export interface CalibrationSample {
  yaw: number;
  pitch: number;
  /** Target on screen, 0..1 from the candidate's top-left. */
  sx: number;
  sy: number;
}

export interface Calibration {
  /** screen_x = ax[0] + ax[1]*yaw + ax[2]*pitch (same for y). */
  ax: [number, number, number];
  ay: [number, number, number];
  /** Mean residual distance, as a share of screen width. */
  error: number;
  points: number;
}

/** Solve a 3x3 linear system (Cramer's rule); null if singular. */
function solve3(m: number[][], v: number[]): [number, number, number] | null {
  const det = (a: number[][]) =>
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
    a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
    a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m);
  if (Math.abs(d) < 1e-9) return null;
  const out = [0, 1, 2].map((c) => det(m.map((row, r) => row.map((x, j) => (j === c ? v[r] : x)))) / d);
  return [out[0], out[1], out[2]];
}

/** Least-squares affine map from gaze angles to screen position. `aspect` = height/width
 * of the screen, so vertical error is measured in the same units as horizontal. */
export function fitCalibration(samples: CalibrationSample[], aspect = 9 / 16): Calibration | null {
  const targets = new Set(samples.map((s) => `${s.sx},${s.sy}`));
  if (samples.length < 10 || targets.size < 4) return null;
  const ata = [0, 1, 2].map(() => [0, 0, 0]);
  const atx = [0, 0, 0], aty = [0, 0, 0];
  for (const s of samples) {
    const f = [1, s.yaw, s.pitch];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) ata[i][j] += f[i] * f[j];
      atx[i] += f[i] * s.sx;
      aty[i] += f[i] * s.sy;
    }
  }
  const ax = solve3(ata, atx), ay = solve3(ata, aty);
  if (!ax || !ay) return null;
  const cal = { ax, ay, error: 0, points: targets.size };
  let err = 0;
  for (const s of samples) {
    const p = applyCalibration(cal, s.yaw, s.pitch);
    err += Math.hypot(p.x - s.sx, (p.y - s.sy) * aspect);
  }
  cal.error = clamp(err / samples.length, 0, 1);
  return cal;
}

export function applyCalibration(c: Pick<Calibration, "ax" | "ay">, yaw: number, pitch: number) {
  return {
    x: c.ax[0] + c.ax[1] * yaw + c.ax[2] * pitch,
    y: c.ay[0] + c.ay[1] * yaw + c.ay[2] * pitch,
  };
}

/** Five targets: centre and four corners, inset from the edges. */
export const CALIBRATION_TARGETS: [number, number][] = [
  [0.5, 0.5],
  [0.1, 0.1],
  [0.9, 0.1],
  [0.9, 0.9],
  [0.1, 0.9],
];
