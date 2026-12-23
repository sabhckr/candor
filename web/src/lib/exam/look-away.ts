/** Long looks away from the screen during an exam (for example down at a phone or notes).
 *
 * Fed once a second with the face measurements made on the candidate's own computer. It
 * learns where this candidate normally looks, then reports a look that stays well away from
 * there, or a face that stays out of view. Short glances are ignored. The camera picture and
 * the measurements stay on this page; only "looked down for 9 s" is sent.
 *
 * It cannot see a phone and does not know why someone looked away. Pure and DOM-free.
 */

import type { VisualSample } from "../live/protocol.ts";

/** Sent as a number: event details are numbers only. */
export const DIRECTION = { left: 1, right: 2, down: 3, up: 4 } as const;
type Direction = keyof typeof DIRECTION;

/** Seconds of face measurements used to learn the candidate's normal position. */
export const LEARN_SECONDS = 15;
export const DOWN_MS = 4000;
export const SIDE_MS = 6000;
/** Warned within five seconds of leaving the picture: measurements come once a second, and
 * the second in which someone leaves can still count as in view. */
export const NO_FACE_MS = 2500;
/** Seconds back at the screen before a look away counts as over (tracking flickers). */
const BACK_MS = 1500;
/** Degrees from the candidate's normal position. Webcams measure a downward look as smaller
 * than it is (the lids cover the eyes), so the limit for down is lower. */
const DOWN_DEG = 12;
/** Looking right down, the lids hide the eyes: then a smaller tilt of the head is enough. */
const DOWN_EYES_HIDDEN_DEG = 8;
const UP_DEG = 25;
const SIDE_DEG = 28;

export type LookReport = (type: "looked_away" | "looked_back" | "face_not_seen" | "face_seen_again", details: Record<string, number>) => void;
type Angles = { yaw: number; pitch: number };

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Where a set of angles points, compared with normal. Down is checked first: a phone is
 * usually low and a little to one side. */
function away(a: Angles, normal: Angles, downDeg = DOWN_DEG): Direction | null {
  const yaw = a.yaw - normal.yaw, pitch = a.pitch - normal.pitch;
  if (pitch <= -downDeg) return "down";
  if (Math.abs(yaw) >= SIDE_DEG) return yaw > 0 ? "left" : "right";
  return pitch >= UP_DEG ? "up" : null;
}

export class LookAwayWatcher {
  private learned: { head: Angles[]; gaze: Angles[] } = { head: [], gaze: [] };
  private normal: { head: Angles; gaze: Angles | null } | null = null;
  private current: { kind: Direction | "no_face"; since: number; reported: boolean } | null = null;
  private backSince: number | null = null;
  private goneSince: number | null = null;
  private report: LookReport;

  constructor(report: LookReport) {
    this.report = report;
  }

  update(s: VisualSample, atMs: number): void {
    const kind = this.classify(s);
    if (kind === null) {
      this.goneSince = null;
      if (!this.current) return;
      this.backSince ??= atMs;
      if (atMs - this.backSince >= BACK_MS) this.close(this.backSince);
      return;
    }
    this.backSince = null;
    if (kind !== "no_face") this.goneSince = null;
    else this.goneSince ??= atMs;
    // Bending over a phone often hides the face for a moment: down and "no face" are one look
    // away, until the face has been gone long enough to count as out of view.
    if (this.current?.kind === "down" && this.goneSince !== null && atMs - this.goneSince >= NO_FACE_MS) {
      const since = this.goneSince;
      this.close(since);
      this.current = { kind: "no_face", since, reported: false };
    }
    const same = this.current && (this.current.kind === kind || (this.current.kind === "down" && kind === "no_face"));
    if (!same) {
      this.close(atMs);
      this.current = { kind, since: atMs, reported: false };
    }
    const c = this.current as NonNullable<typeof this.current>;
    const limit = c.kind === "no_face" ? NO_FACE_MS : c.kind === "down" ? DOWN_MS : SIDE_MS;
    if (!c.reported && atMs - c.since >= limit) {
      c.reported = true;
      if (c.kind === "no_face") this.report("face_not_seen", {});
      else this.report("looked_away", { direction: DIRECTION[c.kind] });
    }
  }

  /** The exam ended or the camera stopped: finish what was open. */
  end(atMs: number): void {
    this.close(atMs);
  }

  private close(atMs: number): void {
    const c = this.current;
    this.current = null;
    this.backSince = null;
    this.goneSince = null;
    if (!c?.reported) return;
    const duration_ms = Math.max(0, Math.round(atMs - c.since));
    if (c.kind === "no_face") this.report("face_seen_again", { duration_ms });
    else this.report("looked_back", { duration_ms, direction: DIRECTION[c.kind] });
  }

  private classify(s: VisualSample): Direction | "no_face" | null {
    // Too dark to see anyone, or the camera covered: out of view.
    if (s.fps > 0 && s.trackers.reason === "low light" && s.face_visible === 0) return "no_face";
    // No frames or no measurement: say nothing.
    if (s.trackers.face !== "ok" || s.fps === 0) return null;
    if (s.face_visible < 0.3 || !s.head) return "no_face";
    const head = { yaw: s.head.yaw, pitch: s.head.pitch };
    const e = s.eyes;
    const gaze = e && e.gaze_yaw != null && e.gaze_pitch != null ? { yaw: e.gaze_yaw, pitch: e.gaze_pitch } : null;
    if (!this.normal) {
      this.learned.head.push(head);
      if (gaze) this.learned.gaze.push(gaze);
      if (this.learned.head.length < LEARN_SECONDS) return null;
      const mid = (xs: Angles[]) => ({ yaw: median(xs.map((x) => x.yaw)), pitch: median(xs.map((x) => x.pitch)) });
      this.normal = { head: mid(this.learned.head), gaze: this.learned.gaze.length >= LEARN_SECONDS / 2 ? mid(this.learned.gaze) : null };
      return null;
    }
    // The eyes when they can be measured; the head too, as lowered lids hide the eyes.
    if (!this.normal.gaze) return away(head, this.normal.head);
    if (!gaze) return away(head, this.normal.head, DOWN_EYES_HIDDEN_DEG);
    return away(gaze, this.normal.gaze) ?? away(head, this.normal.head);
  }
}
