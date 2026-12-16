"use client";

import { Badge } from "@/components/ui";
import type { Companions } from "@/lib/api";
import type { AppMatch, AppsEvent, FocusEvent, PhoneEvent, Scopes, ScreenEvent } from "@/lib/live/protocol";
import { clock, type Timed } from "@/lib/live/series";
import { appsAt, awayTallies, duration, phoneAt, screenAt, type AwayTally } from "@/lib/live/setup";
import { Panel } from "./panels";

const CATEGORY: Record<AppMatch["category"], string> = {
  remote_control: "remote control",
  virtual_camera: "virtual camera",
  streaming: "screen streaming",
  ai_assistant: "AI assistant",
};

const SURFACE: Record<string, string> = {
  monitor: "the entire screen",
  window: "a single window, not the entire screen",
  browser: "a browser tab, not the entire screen",
  unknown: "a screen (type not reported)",
};

export interface SetupView {
  scopes: Scopes;
  focus: Timed<FocusEvent>[];
  screen: Timed<ScreenEvent>[];
  apps: Timed<AppsEvent>[];
  phone: Timed<PhoneEvent>[];
  /** Live: what the paired devices report now. Null in replay (stored events are used). */
  companions: Companions | null;
  at: number;
  live: boolean;
}

export function usesSetupChecks(scopes: Scopes): boolean {
  return !!(scopes.fullscreen || scopes.screen_share || scopes.app_check || scopes.phone_companion);
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_1fr] gap-2 py-1.5">
      <dt className="text-[0.6875rem] uppercase tracking-wide text-muted">{label}</dt>
      <dd className="text-xs text-ink-2">{children}</dd>
    </div>
  );
}

function tallyText(t: AwayTally, what: string, at: number): string {
  if (t.count === 0) return `Not ${what}`;
  const now = t.since !== null ? ` · now, for ${duration(at - t.since)}` : "";
  return `${what[0].toUpperCase()}${what.slice(1)} ${t.count} time${t.count === 1 ? "" : "s"}, ${duration(t.ms)} in total${now}`;
}

export function SetupChecksPanel({ v }: { v: SetupView }) {
  if (!usesSetupChecks(v.scopes)) return null;
  const tallies = awayTallies(v.focus, v.at);
  const lastFocus = v.focus.filter((e) => e.t <= v.at).at(-1);
  const screen = screenAt(v.screen, v.at);
  const stored = appsAt(v.apps, v.at);
  const phoneStored = phoneAt(v.phone, v.at);
  const app = v.companions?.app_check;
  const phone = v.companions?.phone;

  return (
    <Panel title="Setup checks" kicker={<Badge tone="neutral">detected</Badge>} footer={
      <p className="text-[0.6875rem] text-muted">
        Facts about the interview window and paired devices, with durations. Each one has
        ordinary explanations, listed in its observation.
      </p>
    }>
      <dl className="divide-y divide-line">
        {v.scopes.fullscreen && (
          <>
            <Row label="Full screen">
              {lastFocus?.d.fullscreen === null
                ? "Not available in this browser"
                : tallies.fullscreen.since !== null
                  ? `Out of full screen for ${duration(v.at - tallies.fullscreen.since)}`
                  : lastFocus
                    ? "In full screen"
                    : "No report yet"}
              <span className="block text-muted">{tallyText(tallies.fullscreen, "left full screen", v.at)}</span>
            </Row>
            <Row label="Tab">{tallyText(tallies.hidden, "hidden", v.at)}</Row>
            <Row label="Focus">{tallyText(tallies.blur, "out of focus", v.at)}</Row>
          </>
        )}
        {v.scopes.screen_share && (
          <Row label="Screen">
            {screen.sharing
              ? `Sharing ${SURFACE[screen.surface ?? "unknown"]}${screen.since !== null ? ` since ${clock(screen.since)}` : ""}`
              : screen.last === "declined"
                ? "Not sharing: the share dialog was cancelled or permission refused"
                : screen.last === "unsupported"
                  ? "Not sharing: this browser can’t share a screen"
                  : "Not sharing"}
            <span className="block text-muted">
              {screen.displays === "several"
                ? "More than one display connected"
                : screen.displays === "one"
                  ? "One display"
                  : "Number of displays not reported"}
            </span>
          </Row>
        )}
        {v.scopes.app_check && (
          <Row label="App check">
            {v.live ? <LiveApps status={app ?? null} /> : <StoredApps state={stored} />}
          </Row>
        )}
        {v.scopes.phone_companion && (
          <Row label="Phone">
            {v.live
              ? !phone
                ? "Not linked yet"
                : !phone.connected
                  ? phone.closed ? "Companion page closed" : "Not responding"
                  : phone.visible === false
                    ? "Companion page left (another app opened or the screen locked)"
                    : `Companion page open${phone.platform ? ` (${phone.platform})` : ""}`
              : !phoneStored
                ? "Not linked"
                : !phoneStored.connected
                  ? phoneStored.ended === "closed" ? "Closed" : "Not responding"
                  : phoneStored.visible ? "Companion page open" : "Companion page left"}
            {(() => {
              const moved = [...v.phone].reverse().find((e) => e.t <= v.at && e.d.state === "moved");
              return moved ? <span className="block text-muted">Last moved at {clock(moved.t)}</span> : null;
            })()}
          </Row>
        )}
      </dl>
    </Panel>
  );
}

function AppList({ running }: { running: AppMatch[] }) {
  if (running.length === 0) return <span className="block text-muted">No listed apps running</span>;
  return (
    <ul className="mt-1 flex flex-wrap gap-1">
      {running.map((a) => (
        <li key={a.id}>
          <Badge tone="neutral">
            {a.name} · {CATEGORY[a.category]}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

function LiveApps({ status }: { status: NonNullable<Companions["app_check"]> | null }) {
  if (!status) return <>Not started by the candidate yet</>;
  if (!status.paired) return <>Waiting for the candidate to pair the helper</>;
  return (
    <>
      {status.connected
        ? `Reporting${status.platform ? ` from ${status.platform}` : ""}${status.seconds_since_report != null ? ` · last report ${status.seconds_since_report} s ago` : ""}`
        : "Not reporting (helper closed, computer asleep or connection lost)"}
      {status.connected && <AppList running={(status.running ?? []) as AppMatch[]} />}
    </>
  );
}

function StoredApps({ state }: { state: ReturnType<typeof appsAt> }) {
  if (!state) return <>Not started</>;
  if (!state.connected) return <>{state.ended === "stopped" ? "Stopped by the candidate" : "Not reporting"}</>;
  return (
    <>
      Reporting{state.os ? ` from ${state.os}` : ""}
      <AppList running={state.running} />
    </>
  );
}
