/** Someone else, or something that does not belong, in the picture during an exam.
 *
 * Fed the same once-a-second measurements as the looking-away watcher. When a second face
 * appears, or an object the exam watches for (a phone, a book), the exam screen is covered
 * at once and the candidate is asked to remove it. The questions come back when it is gone.
 *
 * What it can and cannot do: it counts faces and recognises a short list of everyday
 * objects from the camera picture, on the candidate's own computer. It does not know who
 * the other person is, whose the object is, or why either is there, and it cannot see
 * anything outside the camera's view. A reflection, a poster, a photograph or someone
 * walking past behind can all read as a person. So this covers the screen and asks, and
 * never concludes anything; an examiner sees what was counted and when, not a verdict.
 *
 * Pure and DOM-free.
 */

import type { VisualSample } from "../live/protocol.ts";

/** In the picture this long before the screen is covered. One second of measurements can
 * catch someone walking past behind, so this waits for a second reading. */
export const SEEN_MS = 1500;
/** Gone this long before the questions come back, so a flicker in the tracking does not
 * uncover and cover the screen again. */
export const GONE_MS = 2000;

export type OthersReport = (
  type: "others_seen" | "others_gone",
  details: Record<string, number>,
) => void;

/** What is in the picture besides the candidate, if anything. */
export type OthersView = { people: number; objects: number } | null;

export class OthersWatcher {
  private seenSince: number | null = null;
  private goneSince: number | null = null;
  private showing = false;
  /** When the screen was covered, so how long it stayed covered can be reported. */
  private showingSince = 0;

  private report: OthersReport;
  private show: (v: OthersView) => void;

  constructor(report: OthersReport, show: (v: OthersView) => void) {
    // Written out rather than declared in the parameters: the test runner strips types
    // without compiling them, and parameter properties need a compiler.
    this.report = report;
    this.show = show;
  }

  update(s: VisualSample, atMs: number): void {
    // Nothing is claimed from a camera that is not giving usable frames.
    if (s.fps === 0 || s.trackers.face !== "ok") return;
    // The candidate's own face is one of them; anything above that is someone else.
    const people = Math.max(0, (s.faces ?? 0) - 1);
    const objects = s.objects ?? 0;
    const present = people > 0 || objects > 0;

    if (present) {
      this.goneSince = null;
      this.seenSince ??= atMs;
      if (!this.showing && atMs - this.seenSince >= SEEN_MS) {
        this.showing = true;
        this.showingSince = this.seenSince;
        this.report("others_seen", { people, objects });
        this.show({ people, objects });
      } else if (this.showing) {
        this.show({ people, objects });
      }
      return;
    }

    this.seenSince = null;
    if (!this.showing) return;
    this.goneSince ??= atMs;
    if (atMs - this.goneSince >= GONE_MS) {
      // How long something was there, counted to when it went, not to now.
      const duration_ms = Math.max(0, Math.round(this.goneSince - this.showingSince));
      this.showing = false;
      this.goneSince = null;
      this.report("others_gone", { duration_ms });
      this.show(null);
    }
  }

  /** The exam ended or the camera stopped: uncover the screen and close what was open. */
  end(): void {
    if (this.showing) this.report("others_gone", {});
    this.showing = false;
    this.seenSince = null;
    this.goneSince = null;
    this.show(null);
  }
}
