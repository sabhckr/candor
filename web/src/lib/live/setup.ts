/** Summaries of setup-check events for the interviewer panels: how often and how long the
 * interview window was out of full screen, hidden or out of focus, and the latest screen
 * share, app check and phone state at a point in time. Facts only; the panels add the
 * ordinary explanations. */

import type { AppsEvent, FocusEvent, PhoneEvent, ScreenEvent } from "./protocol";
import type { Timed } from "./series";

// Kept free of runtime imports so it runs under the unit-test runner as-is.
function latestAt<T>(arr: Timed<T>[], at: number): Timed<T> | null {
  let found: Timed<T> | null = null;
  for (const e of arr) {
    if (e.t > at) break;
    found = e;
  }
  return found;
}

export type AwayKind = "fullscreen" | "hidden" | "blur";

export interface AwayTally {
  /** Episodes that started at or before `at`. */
  count: number;
  /** Total time away up to `at`, including an episode still going on. */
  ms: number;
  /** When the current episode started, if one is going on at `at`. */
  since: number | null;
}

function away(kind: AwayKind, d: FocusEvent): boolean {
  if (kind === "fullscreen") return d.fullscreen === false;
  if (kind === "hidden") return !d.visible;
  return d.visible && !d.focused;
}

/** Count and total duration of each kind of "away" episode up to `at`. */
export function awayTallies(events: Timed<FocusEvent>[], at: number): Record<AwayKind, AwayTally> {
  const out: Record<AwayKind, AwayTally> = {
    fullscreen: { count: 0, ms: 0, since: null },
    hidden: { count: 0, ms: 0, since: null },
    blur: { count: 0, ms: 0, since: null },
  };
  for (const e of events) {
    if (e.t > at) break;
    for (const kind of ["fullscreen", "hidden", "blur"] as const) {
      const tally = out[kind];
      const now = away(kind, e.d);
      if (now && tally.since === null) {
        tally.since = e.t;
        tally.count += 1;
      } else if (!now && tally.since !== null) {
        tally.ms += e.t - tally.since;
        tally.since = null;
      }
    }
  }
  for (const tally of Object.values(out)) if (tally.since !== null) tally.ms += at - tally.since;
  return out;
}

export interface ScreenState {
  sharing: boolean;
  surface: ScreenEvent["surface"] | null;
  /** The latest event, for "declined" or "unsupported". */
  last: ScreenEvent["state"] | null;
  displays: ScreenEvent["displays"] | null;
  since: number | null;
}

export function screenAt(events: Timed<ScreenEvent>[], at: number): ScreenState {
  const last = latestAt(events, at);
  let displays: ScreenEvent["displays"] | null = null;
  for (const e of events) {
    if (e.t > at) break;
    if (e.d.displays && e.d.displays !== "unknown") displays = e.d.displays;
  }
  if (!last) return { sharing: false, surface: null, last: null, displays, since: null };
  const sharing = last.d.state === "sharing";
  return { sharing, surface: sharing ? (last.d.surface ?? "unknown") : null, last: last.d.state, displays, since: sharing ? last.t : null };
}

export interface AppsState {
  connected: boolean;
  /** "stopped" by the candidate or "lost" (no reports), when not connected. */
  ended: "stopped" | "lost" | null;
  os: AppsEvent["os"] | null;
  running: AppsEvent["running"];
}

/** App check state from stored events (used in replay; the live room asks the server). */
export function appsAt(events: Timed<AppsEvent>[], at: number): AppsState | null {
  let state = null as AppsState | null;
  for (const e of events) {
    if (e.t > at) break;
    const d = e.d;
    if (d.state === "connected") state = { connected: true, ended: null, os: d.os ?? state?.os ?? null, running: state?.running ?? [] };
    else if (d.state === "report") state = { connected: true, ended: null, os: state?.os ?? null, running: d.running };
    else state = { connected: false, ended: d.state, os: state?.os ?? null, running: [] };
  }
  return state;
}

export interface PhoneState {
  connected: boolean;
  visible: boolean;
  ended: "lost" | "closed" | null;
  lastMoved: number | null;
}

export function phoneAt(events: Timed<PhoneEvent>[], at: number): PhoneState | null {
  let state = null as PhoneState | null;
  for (const e of events) {
    if (e.t > at) break;
    const s = e.d.state;
    const base: PhoneState = state ?? { connected: true, visible: true, ended: null, lastMoved: null };
    if (s === "connected") state = { ...base, connected: true, visible: true, ended: null };
    else if (s === "hidden") state = { ...base, visible: false };
    else if (s === "visible") state = { ...base, visible: true };
    else if (s === "moved") state = { ...base, lastMoved: e.t };
    else state = { ...base, connected: false, ended: s };
  }
  return state;
}

/** "45 s", "3 min 05 s". */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}
