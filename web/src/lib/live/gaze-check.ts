/** Guided gaze-tracking check: does the eye measurement move with the eyes, separately
 * from the head, on this candidate's camera, face and lighting?
 *
 * The candidate follows on-screen prompts (a dot and one instruction at a time). Every face
 * frame during a step is recorded with the eyes' rotation within the head, the head's
 * angles, the combined gaze and whether a direction was available. Scoring compares each
 * step with the opening "look at the dot, head still" reference:
 *
 *   A  eyes only, head still     → the eye angle moves the right way; the head barely moves
 *   B  eyes on the dot, head turns/nods → the eye angle turns against the head
 *   C  head and eyes in opposite directions → both measured, with opposite signs
 *   D  slow blinks               → gaze is reported unavailable while the eyes are closed
 *
 * B also yields an eye-gain estimate: with the eyes held on one point, the eyes' rotation in
 * the head must cancel the head's (slope −1); a measured slope of −0.8 means the eye angle
 * reads 0.8× too small and is corrected by 1 / 0.8 for the rest of the session.
 *
 * This checks the measurement, not the person: nothing here is about attention or ability.
 * Pure and DOM-free (runs in the vision worker and in unit tests). */

export type CheckTest = "ref" | "A" | "B" | "C" | "D";

export interface CheckStep {
  id: string;
  test: CheckTest;
  /** The instruction shown to the candidate. */
  prompt: string;
  /** Where the dot is on the screen (0..1, as the candidate sees it). */
  target: [number, number];
  durationMs: number;
  /** Frames this long after the step starts are not scored (time to follow the prompt). */
  settleMs: number;
  /** For A and C: expected sign of the change from the reference (+ = their left / up). */
  expect?: { eyeYaw?: 1 | -1; eyePitch?: 1 | -1; headYaw?: 1 | -1 };
  /** For an on-screen arrow hint about the head. */
  headHint?: "turn-left" | "turn-right" | "turn-both" | "nod";
}

// The screen's left edge, as the candidate sees it, is toward their left (yaw +).
export const CHECK_STEPS: CheckStep[] = [
  { id: "ref", test: "ref", prompt: "Look at the dot. Keep your head still.", target: [0.5, 0.5], durationMs: 3000, settleMs: 1000 },
  { id: "eyes-left", test: "A", prompt: "Keep your head still. Move only your eyes to the dot.", target: [0.04, 0.5], durationMs: 2600, settleMs: 900, expect: { eyeYaw: 1 } },
  { id: "eyes-right", test: "A", prompt: "Keep your head still. Move only your eyes to the dot.", target: [0.96, 0.5], durationMs: 2600, settleMs: 900, expect: { eyeYaw: -1 } },
  { id: "eyes-up", test: "A", prompt: "Keep your head still. Move only your eyes to the dot.", target: [0.5, 0.05], durationMs: 2600, settleMs: 900, expect: { eyePitch: 1 } },
  { id: "eyes-down", test: "A", prompt: "Keep your head still. Move only your eyes to the dot.", target: [0.5, 0.95], durationMs: 2600, settleMs: 900, expect: { eyePitch: -1 } },
  { id: "head-turn", test: "B", prompt: "Keep your eyes on the dot. Slowly turn your head left and right.", target: [0.5, 0.5], durationMs: 7000, settleMs: 600, headHint: "turn-both" },
  { id: "head-nod", test: "B", prompt: "Keep your eyes on the dot. Slowly nod your head up and down.", target: [0.5, 0.5], durationMs: 6000, settleMs: 600, headHint: "nod" },
  { id: "opposite-1", test: "C", prompt: "Look at the dot and turn your head to your left (away from it).", target: [0.96, 0.5], durationMs: 3500, settleMs: 1400, expect: { headYaw: 1, eyeYaw: -1 }, headHint: "turn-left" },
  { id: "opposite-2", test: "C", prompt: "Look at the dot and turn your head to your right (away from it).", target: [0.04, 0.5], durationMs: 3500, settleMs: 1400, expect: { headYaw: -1, eyeYaw: 1 }, headHint: "turn-right" },
  { id: "blink", test: "D", prompt: "Look at the dot and blink slowly three times.", target: [0.5, 0.5], durationMs: 6000, settleMs: 300 },
];

export interface CheckSample {
  step: string;
  /** Milliseconds since the step started. */
  t: number;
  available: boolean;
  /** Eyes within the head, before any gain correction. */
  eyeYaw: number | null;
  eyePitch: number | null;
  headYaw: number;
  headPitch: number;
}

/** Results: numbers and pass flags only (no free text leaves the device). */
export interface GazeCheckResult {
  a: { pass: boolean | null; left: number | null; right: number | null; up: number | null; down: number | null; head_max: number | null };
  b: {
    pass: boolean | null;
    yaw_slope: number | null;
    yaw_r: number | null;
    head_yaw_range: number | null;
    pitch_slope: number | null;
    pitch_r: number | null;
    head_pitch_range: number | null;
  };
  c: { pass: boolean | null; c1_head_yaw: number | null; c1_eye_yaw: number | null; c2_head_yaw: number | null; c2_eye_yaw: number | null };
  d: { pass: boolean | null; episodes: number; unavailable_share: number; frames: number };
  /** Correction applied to the eyes' rotation for the rest of the session (null = none). */
  gain_yaw: number | null;
  gain_pitch: number | null;
  samples: number;
}

/** Smallest eye or head change counted as a movement, degrees. */
export const MIN_MOVE_DEG = 3;
/** Minimum head range in B for its slope to mean anything, degrees. */
export const MIN_HEAD_RANGE_DEG = 8;
export const GAIN_MIN = 0.7, GAIN_MAX = 2.5;

const r1 = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r2 = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

function median(a: number[]): number | null {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function quantile(a: number[], q: number): number {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
}

/** Least-squares slope of y on x and the correlation. */
export function fitLine(xs: number[], ys: number[]): { slope: number; r: number } | null {
  const n = xs.length;
  if (n < 5) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx < 1e-9 || syy < 1e-9) return null;
  return { slope: sxy / sxx, r: sxy / Math.sqrt(sxx * syy) };
}

const stepOf = (id: string) => CHECK_STEPS.find((s) => s.id === id);

/** Measured, settled frames of one step. */
function settled(samples: CheckSample[], id: string): CheckSample[] {
  const st = stepOf(id);
  return samples.filter((s) => s.step === id && s.t >= (st?.settleMs ?? 0));
}

const eyeMeasured = (xs: CheckSample[]) => xs.filter((s) => s.available && s.eyeYaw !== null && s.eyePitch !== null);

export function scoreCheck(samples: CheckSample[]): GazeCheckResult {
  const ref = eyeMeasured(settled(samples, "ref"));
  const refEyeYaw = median(ref.map((s) => s.eyeYaw!)), refEyePitch = median(ref.map((s) => s.eyePitch!));
  const refHeadYaw = median(ref.map((s) => s.headYaw)), refHeadPitch = median(ref.map((s) => s.headPitch));
  const haveRef = ref.length >= 5 && refEyeYaw !== null && refEyePitch !== null && refHeadYaw !== null && refHeadPitch !== null;

  // ---- A: eyes only
  const moveA = (id: string, axis: "yaw" | "pitch") => {
    const xs = eyeMeasured(settled(samples, id));
    if (!haveRef || xs.length < 5) return null;
    const eye = axis === "yaw" ? median(xs.map((s) => s.eyeYaw!))! - refEyeYaw! : median(xs.map((s) => s.eyePitch!))! - refEyePitch!;
    const head = Math.max(Math.abs(median(xs.map((s) => s.headYaw))! - refHeadYaw!), Math.abs(median(xs.map((s) => s.headPitch))! - refHeadPitch!));
    return { eye, head };
  };
  const aL = moveA("eyes-left", "yaw"), aR = moveA("eyes-right", "yaw"), aU = moveA("eyes-up", "pitch"), aD = moveA("eyes-down", "pitch");
  const okA = (m: { eye: number; head: number } | null, sign: 1 | -1) =>
    m !== null && Math.sign(m.eye) === sign && Math.abs(m.eye) >= MIN_MOVE_DEG && m.head <= Math.max(MIN_MOVE_DEG, Math.abs(m.eye) / 2);
  const allA = [aL, aR, aU, aD];
  const a: GazeCheckResult["a"] = {
    pass: allA.every((m) => m === null) ? null : okA(aL, 1) && okA(aR, -1) && okA(aU, 1) && okA(aD, -1),
    left: r1(aL?.eye ?? null),
    right: r1(aR?.eye ?? null),
    up: r1(aU?.eye ?? null),
    down: r1(aD?.eye ?? null),
    head_max: allA.some((m) => m) ? r1(Math.max(...allA.filter((m) => m).map((m) => m!.head))) : null,
  };

  // ---- B: eyes held on the dot while the head moves → eyes counter-rotate (slope −1)
  const fitB = (id: string, axis: "yaw" | "pitch") => {
    const xs = eyeMeasured(settled(samples, id));
    if (xs.length < 15) return { fit: null, range: null };
    const head = xs.map((s) => (axis === "yaw" ? s.headYaw : s.headPitch));
    const eye = xs.map((s) => (axis === "yaw" ? s.eyeYaw! : s.eyePitch!));
    return { fit: fitLine(head, eye), range: quantile(head, 0.95) - quantile(head, 0.05) };
  };
  const by = fitB("head-turn", "yaw"), bp = fitB("head-nod", "pitch");
  const okB = (f: { fit: { slope: number; r: number } | null; range: number | null }) =>
    f.fit !== null && f.range !== null && f.range >= MIN_HEAD_RANGE_DEG && f.fit.slope <= -0.5 && f.fit.r <= -0.5;
  const b: GazeCheckResult["b"] = {
    pass: by.fit === null && bp.fit === null ? null : okB(by) && okB(bp),
    yaw_slope: r2(by.fit?.slope ?? null),
    yaw_r: r2(by.fit?.r ?? null),
    head_yaw_range: r1(by.range),
    pitch_slope: r2(bp.fit?.slope ?? null),
    pitch_r: r2(bp.fit?.r ?? null),
    head_pitch_range: r1(bp.range),
  };
  // Gain from a clean B fit only.
  const gain = (f: { fit: { slope: number; r: number } | null; range: number | null }) =>
    f.fit && f.range !== null && f.range >= MIN_HEAD_RANGE_DEG && f.fit.r <= -0.6 && f.fit.slope < -0.2
      ? Math.min(GAIN_MAX, Math.max(GAIN_MIN, -1 / f.fit.slope))
      : null;

  // ---- C: head one way, eyes the other
  const moveC = (id: string) => {
    const xs = eyeMeasured(settled(samples, id));
    if (!haveRef || xs.length < 5) return null;
    return { head: median(xs.map((s) => s.headYaw))! - refHeadYaw!, eye: median(xs.map((s) => s.eyeYaw!))! - refEyeYaw! };
  };
  const c1 = moveC("opposite-1"), c2 = moveC("opposite-2");
  const okC = (m: { head: number; eye: number } | null, head: 1 | -1) =>
    m !== null && Math.sign(m.head) === head && Math.sign(m.eye) === -head && Math.abs(m.head) >= MIN_MOVE_DEG && Math.abs(m.eye) >= MIN_MOVE_DEG;
  const c: GazeCheckResult["c"] = {
    pass: c1 === null && c2 === null ? null : okC(c1, 1) && okC(c2, -1),
    c1_head_yaw: r1(c1?.head ?? null),
    c1_eye_yaw: r1(c1?.eye ?? null),
    c2_head_yaw: r1(c2?.head ?? null),
    c2_eye_yaw: r1(c2?.eye ?? null),
  };

  // ---- D: blinks → unavailable, never a direction
  const blink = settled(samples, "blink");
  let episodes = 0;
  let prev = true;
  let invented = false;
  for (const s of blink) {
    if (!s.available && prev) episodes += 1;
    if (!s.available && (s.eyeYaw !== null || s.eyePitch !== null)) invented = true;
    prev = s.available;
  }
  const unavailable = blink.filter((s) => !s.available).length;
  const d: GazeCheckResult["d"] = {
    pass: blink.length < 10 ? null : episodes >= 2 && !invented,
    episodes,
    unavailable_share: blink.length ? r2(unavailable / blink.length)! : 0,
    frames: blink.length,
  };

  return { a, b, c, d, gain_yaw: r2(gain(by)), gain_pitch: r2(gain(bp)), samples: samples.length };
}
