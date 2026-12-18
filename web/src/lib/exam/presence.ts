/** The 10-second return rule, on the candidate's side: is the exam in front, and if not,
 * why. The server keeps the countdown; this only decides what to report and what to say. */

export type AwayReason = "fullscreen" | "hidden" | "focus" | "screen_share" | "camera" | "microphone";

export interface Presence {
  fullscreen: boolean;
  visible: boolean;
  focused: boolean;
  screen: boolean;
  camera: boolean;
  microphone: boolean;
}

/** What this exam needs to be in front. Focus and visibility are always needed. */
export interface Needs {
  fullscreen: boolean;
  screen: boolean;
  camera: boolean;
  microphone: boolean;
}

/** The first thing keeping the exam from being in front, or null when everything is. The
 * order is the order a candidate has to fix things in. */
export function awayReason(p: Presence, n: Needs): AwayReason | null {
  if (!p.visible) return "hidden";
  if (n.screen && !p.screen) return "screen_share";
  if (n.fullscreen && !p.fullscreen) return "fullscreen";
  if (n.camera && !p.camera) return "camera";
  if (n.microphone && !p.microphone) return "microphone";
  if (!p.focused) return "focus";
  return null;
}

export const AWAY_TEXT: Record<AwayReason, { what: string; fix: string }> = {
  fullscreen: { what: "You left full screen.", fix: "Return to full screen" },
  hidden: { what: "The exam was hidden or minimised.", fix: "Return to the exam" },
  focus: { what: "Another window came in front of the exam.", fix: "Return to the exam" },
  screen_share: { what: "Your screen is no longer shared.", fix: "Share my entire screen again" },
  camera: { what: "Your camera stopped.", fix: "Turn the camera on again" },
  microphone: { what: "Your microphone stopped.", fix: "Turn the microphone on again" },
};

/** Whole seconds left, rounded up, never below zero. */
export function secondsLeft(untilMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
}

/** Read the page's own state. Focus is `document.hasFocus()`, which is false while another
 * window or application is in front. */
export function readPresence(media: { screen: boolean; camera: boolean; microphone: boolean }): Presence {
  return {
    fullscreen: document.fullscreenElement !== null,
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    ...media,
  };
}
