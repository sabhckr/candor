/** The warnings a candidate sees during an exam. No network, no DOM.
 *
 * Strict: a warning over the page when the candidate is out of the camera's view or has left
 * the exam, within five seconds. It stays until they press the button.
 * Focus: a reminder at the top while they look away for long or talk.
 *
 * Each episode warns once, and the examiner is told each time. With the 10-second return rule
 * on, leaving the exam has that rule's own countdown, so only the camera is watched here.
 */

import type { AudioSample } from "../live/protocol.ts";
import type { AwayReason } from "./presence.ts";

/** Sent as a number: event details are numbers only (backend exam_labels.WARNING_WORDS). */
export const WARNING = {
  not_visible: 1,
  left: 2,
  camera: 3,
  looking: 4,
  talking: 5,
  looking_away: 4,
} as const;
/** What the watcher below can raise, and report as a number. */
export type WatchedStrictReason = "not_visible" | "left" | "camera" | "looking_away";
/** Everything the strict warning can show. "fullscreen" is raised by the server, not here:
 * leaving full screen holds the exam until the candidate confirms the warning, and the
 * server records it, so the page never reports it as a number. */
export type StrictReason = WatchedStrictReason | "fullscreen";
export type FocusReason = "looking" | "talking";
export type WarningView = { strict: StrictReason | null; focus: FocusReason | null };

/** Away from the exam this long before the strict warning: short of five seconds, with the
 * once-a-second check of a page in the background. */
export const LEFT_MS = 3000;
/** The reminder stays at least this long, so it can be read. */
const FOCUS_MIN_MS = 6000;
/** Looks away before it stops being a reminder at the top and becomes a strict warning the
 * candidate has to stop and confirm. Raise it to be more forgiving. */
export const LOOKS_BEFORE_STRICT = 3;

type Report = (type: "warning_strict" | "warning_focus" | "warning_over", details: Record<string, number>) => void;

export class WarningDesk {
  private view: WarningView = { strict: null, focus: null };
  private away: { reason: WatchedStrictReason; since: number; reported: boolean } | null = null;
  private focusOn = new Set<FocusReason>();
  private focusSince = 0;
  private looks = 0;
  private report: Report;
  private show: (v: WarningView) => void;

  constructor(report: Report, show: (v: WarningView) => void) {
    this.report = report;
    this.show = show;
  }

  /** The looking-away watcher's reports. */
  look(type: string, atMs: number): void {
    if (type === "face_not_seen") this.strict("not_visible");
    else if (type === "looked_away") {
      this.looks += 1;
      // Every look away is warned about. Once they keep happening it stops being a line at
      // the top and becomes a warning that holds the exam until the candidate confirms it.
      if (this.looks >= LOOKS_BEFORE_STRICT) this.strict("looking_away");
      else this.focus("looking", true, atMs);
    } else if (type === "looked_back") this.focus("looking", false, atMs);
  }

  talk(on: boolean, atMs: number): void {
    this.focus("talking", on, atMs);
  }

  /** Called about twice a second with what keeps the exam from being in front, if anything.
   * A stopped screen share has its own message on the page and its own event. */
  tick(reason: AwayReason | null, atMs: number): void {
    const kind = reason === null || reason === "screen_share" ? null : reason === "camera" || reason === "microphone" ? "camera" : "left";
    if (kind === null) this.back(atMs);
    else {
      if (this.away && this.away.reason !== kind) this.back(atMs);
      this.away ??= { reason: kind, since: atMs, reported: false };
      if (!this.away.reported && atMs - this.away.since >= LEFT_MS) {
        this.away.reported = true;
        this.strict(kind);
      }
    }
    if (this.view.focus && this.focusOn.size === 0 && atMs - this.focusSince >= FOCUS_MIN_MS) this.set({ focus: null });
  }

  /** The candidate pressed the button on the strict warning. */
  acknowledge(): void {
    this.set({ strict: null });
  }

  /** The exam ended: finish what was open. */
  end(atMs: number): void {
    this.back(atMs);
  }

  private back(atMs: number): void {
    const a = this.away;
    this.away = null;
    if (a?.reported) this.report("warning_over", { reason: WARNING[a.reason], duration_ms: Math.max(0, Math.round(atMs - a.since)) });
  }

  private strict(reason: WatchedStrictReason): void {
    this.report("warning_strict", { reason: WARNING[reason] });
    this.set({ strict: reason });
  }

  private focus(reason: FocusReason, on: boolean, atMs: number): void {
    if (!on) {
      this.focusOn.delete(reason);
      return; // `tick` takes it down once it has been up long enough to read
    }
    if (this.focusOn.has(reason)) return;
    this.focusOn.add(reason);
    this.focusSince = atMs;
    this.report("warning_focus", { reason: WARNING[reason] });
    this.set({ focus: reason });
  }

  private set(change: Partial<WarningView>): void {
    this.view = { ...this.view, ...change };
    this.show(this.view);
  }
}

const WINDOW_S = 6;
/** Seconds of voice-like sound within the window that count as talking: a cough, a click or a
 * single word does not. */
const TALK_S = 3;
const QUIET_S = 3;

/** Talking near the microphone, from its loudness once a second. It does not know who speaks
 * or what is said, and a television or people nearby can set it off. */
export class TalkWatcher {
  private recent: number[] = [];
  private quiet = 0;
  private since: number | null = null;
  private report: (type: "talking_started" | "talking_stopped", details: Record<string, number>) => void;

  constructor(report: TalkWatcher["report"]) {
    this.report = report;
  }

  update(s: Pick<AudioSample, "speech">, atMs: number): void {
    this.recent = [...this.recent, s.speech].slice(-WINDOW_S);
    this.quiet = s.speech < 0.15 ? this.quiet + 1 : 0;
    if (this.since === null) {
      if (this.recent.reduce((a, b) => a + b, 0) < TALK_S) return;
      this.since = atMs - this.recent.length * 1000;
      this.report("talking_started", {});
    } else if (this.quiet >= QUIET_S) this.close(atMs - this.quiet * 1000);
  }

  end(atMs: number): void {
    this.close(atMs);
  }

  private close(atMs: number): void {
    if (this.since !== null) this.report("talking_stopped", { duration_ms: Math.max(0, Math.round(atMs - this.since)) });
    this.since = null;
    this.recent = [];
    this.quiet = 0;
  }
}
