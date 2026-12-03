import type { SetupCheck } from "@/lib/api";

/** Setup checks HR can enable per interview. Each one is listed in the candidate's agreement
 * only when enabled, and produces factual events, never a judgement. */
export const SETUP_CHECKS: { key: SetupCheck; label: string; help: string }[] = [
  {
    key: "fullscreen",
    label: "Full-screen interview",
    help: "The interview opens in full screen. You see when it leaves full screen, when its tab is hidden and when it loses focus, with durations. The candidate gets a button to return.",
  },
  {
    key: "screen_share",
    label: "Screen sharing",
    help: "The candidate shares their entire screen, live and not recorded. You see whether a whole screen or one window was shared, and whether more than one display is connected.",
  },
  {
    key: "app_check",
    label: "App check (desktop helper)",
    help: "The candidate runs a small helper that reports only which apps on the published list are running (remote control, virtual camera, streaming, AI assistants).",
  },
  {
    key: "phone_companion",
    label: "Phone companion",
    help: "The candidate opens a page on their phone. You see when the page was left and when the phone moved. No phone camera, microphone or location.",
  },
];

export const SETUP_CHECK_LABEL: Record<SetupCheck, string> = Object.fromEntries(
  SETUP_CHECKS.map((c) => [c.key, c.label]),
) as Record<SetupCheck, string>;

/** Server order, whatever order they were picked in. */
export function orderedChecks(keys: Iterable<string>): SetupCheck[] {
  const on = new Set(keys);
  return SETUP_CHECKS.map((c) => c.key).filter((k) => on.has(k));
}
