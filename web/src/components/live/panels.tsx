"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { cx } from "@/components/ui";
import type { AudioSample, HandSample, Scopes, TrackingEvent, TranscriptSegment, VisualSample } from "@/lib/live/protocol";
import { clock, latestAt, windowOf, type Timed } from "@/lib/live/series";
import { Confidence } from "./badges";

const STALE_MS = 3500;

export interface SignalView {
  scopes: Scopes;
  visual: Timed<VisualSample>[];
  audio: Timed<AudioSample>[];
  tracking: Timed<TrackingEvent>[];
  /** Reference time: "now" in the live room, the playhead in replay. */
  at: number;
  live: boolean;
}

type Availability = { ok: true } | { ok: false; why: string };

function cameraOff(v: SignalView): boolean {
  const last = [...windowOf(v.tracking, v.at, 24 * 3600_000)].reverse().find((e) => e.d.tracker === "camera");
  return last?.d.state === "stopped";
}

function micOff(v: SignalView): boolean {
  const last = [...windowOf(v.tracking, v.at, 24 * 3600_000)].reverse().find((e) => e.d.tracker === "microphone");
  return last?.d.state === "stopped";
}

function visualAvailability(v: SignalView, tracker: "face" | "hands" | "pose"): Availability & { s?: Timed<VisualSample> } {
  if (!v.scopes.visual_observation) return { ok: false, why: "Not covered by the candidate’s agreement for this interview." };
  if (cameraOff(v)) return { ok: false, why: "The candidate switched their camera off. Nothing is measured while it’s off." };
  const s = latestAt(v.visual, v.at);
  if (!s || v.at - s.t > STALE_MS)
    return { ok: false, why: v.live ? "No measurements received in the last few seconds." : "No measurements at this point." };
  const st = s.d.trackers[tracker];
  if (st !== "ok") return { ok: false, why: `Tracking unavailable${s.d.trackers.reason ? `: ${s.d.trackers.reason}` : ""}.` };
  return { ok: true, s };
}

function Panel({ title, kicker, children, footer }: { title: string; kicker?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="card flex flex-col p-3.5" aria-label={title}>
      <header className="flex items-center justify-between gap-2">
        <h3 className="text-[0.8125rem] font-semibold">{title}</h3>
        {kicker}
      </header>
      <div className="mt-2 flex-1">{children}</div>
      {footer && <footer className="mt-2 border-t border-line pt-2">{footer}</footer>}
    </section>
  );
}

export function Unavailable({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-line-strong bg-sunken/60 px-3 py-2 text-xs text-ink-2">
      <span className="mr-1.5 font-semibold uppercase tracking-wide text-muted">Unavailable</span>
      {children}
    </p>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div>
      <dt className="text-[0.6875rem] uppercase tracking-wide text-muted">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
      {sub && <dd className="text-[0.6875rem] text-muted">{sub}</dd>}
    </div>
  );
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function VisibilityPanel({ v }: { v: SignalView }) {
  const face = visualAvailability(v, "face");
  const s = latestAt(v.visual, v.at);
  return (
    <Panel title="Face and body visibility" kicker={<Detected />}>
      {!face.ok ? (
        <Unavailable>{face.why}</Unavailable>
      ) : (
        <dl className="grid grid-cols-2 gap-2 text-sm">
          <Stat label="Face in view" value={pct(s!.d.face_visible)} sub="of the last second" />
          <Stat label="Faces detected" value={s!.d.faces} sub={s!.d.faces >= 2 ? "More than one: check the video" : undefined} />
          <Stat label="Body in view" value={s!.d.trackers.pose === "ok" ? pct(s!.d.body_visible) : "—"} sub={s!.d.trackers.pose === "ok" ? "shoulders" : "posture tracking unavailable"} />
          <Stat label="Tracking rate" value={`${s!.d.fps} fps`} />
        </dl>
      )}
      {face.ok && <div className="mt-2"><Confidence value={s!.d.face_quality} label="Image quality" /></div>}
    </Panel>
  );
}

const GAZE_WORD: Record<string, string> = {
  center: "Toward the screen",
  left: "Toward their left",
  right: "Toward their right",
  up: "Upward",
  down: "Downward",
  unknown: "Unknown",
};

export function GazePanel({ v }: { v: SignalView }) {
  const a = visualAvailability(v, "face");
  const recent = windowOf(v.visual, v.at, 60_000).filter((x) => x.d.gaze);
  const g = a.ok ? a.s!.d.gaze : null;
  // How long the current approximate direction has held.
  let held = 0;
  if (g) {
    for (let i = recent.length - 1; i >= 0; i--) {
      if (recent[i].d.gaze?.region !== g.region) break;
      held = v.at - recent[i].t + 1000;
    }
  }
  const transitions = recent.reduce((n, x) => n + (x.d.gaze?.transitions ?? 0), 0);
  const onScreen = recent.length ? recent.reduce((n, x) => n + (x.d.gaze?.on_screen ?? 0), 0) / recent.length : 0;
  return (
    <Panel
      title="Approximate gaze direction"
      kicker={<Detected />}
      footer={<p className="text-[0.6875rem] leading-snug text-muted">Webcam gaze is approximate. It varies with camera position, glasses and lighting, and looking away while thinking is normal.</p>}
    >
      {!a.ok || !g ? (
        <Unavailable>{!a.ok ? a.why : "No face found to estimate gaze from."}</Unavailable>
      ) : (
        <div className="flex gap-3">
          <GazeGrid trail={recent.slice(-8).map((x) => x.d.gaze!)} region={g.region} />
          <dl className="grid flex-1 grid-cols-1 gap-1.5 text-sm">
            <Stat label="Direction" value={GAZE_WORD[g.region]} sub={`for ${Math.round(held / 1000)} s`} />
            <Stat label="Toward screen, last min" value={pct(onScreen)} sub={`${transitions} direction changes`} />
            <Confidence value={g.confidence} />
          </dl>
        </div>
      )}
    </Panel>
  );
}

/** Drawn as if facing the candidate: their left appears on the viewer's right. */
function GazeGrid({ trail, region }: { trail: NonNullable<VisualSample["gaze"]>[]; region: string }) {
  const pos = (g: { x: number; y: number }) => ({ x: 50 + g.x * 45, y: 50 - g.y * 45 });
  const cells: [string, number, number][] = [["up", 1, 0], ["right", 0, 1], ["center", 1, 1], ["left", 2, 1], ["down", 1, 2]];
  return (
    <svg viewBox="0 0 100 100" className="size-24 shrink-0 rounded-lg bg-sunken" role="img" aria-label={`Gaze: ${GAZE_WORD[region]}`}>
      {cells.map(([r, cx, cy]) => (
        <rect key={r} x={cx * 33.3 + 1} y={cy * 33.3 + 1} width={31.3} height={31.3} rx={3} className={r === region ? "fill-measured-soft stroke-measured" : "fill-transparent stroke-line"} strokeWidth={0.8} />
      ))}
      <rect x={30} y={36} width={40} height={28} rx={2} className="fill-none stroke-ink-2" strokeWidth={1} strokeDasharray="2 2" />
      {trail.map((g, i) => {
        const p = pos(g);
        const last = i === trail.length - 1;
        return <circle key={i} cx={p.x} cy={p.y} r={last ? 4 : 2} className="fill-measured" opacity={last ? 0.4 + g.confidence * 0.6 : 0.15 + (i / trail.length) * 0.3} />;
      })}
      <text x={50} y={97} textAnchor="middle" className="fill-muted text-[7px]">screen</text>
    </svg>
  );
}

export function HeadPosturePanel({ v }: { v: SignalView }) {
  const a = visualAvailability(v, "face");
  const p = visualAvailability(v, "pose");
  const head = a.ok ? a.s!.d.head : null;
  const posture = p.ok ? p.s!.d.posture : null;
  const yawWord = (y: number) => (Math.abs(y) < 8 ? "facing the camera" : y > 0 ? "toward their left" : "toward their right");
  return (
    <Panel title="Head orientation and posture" kicker={<Detected />}>
      {!a.ok || !head ? (
        <Unavailable>{!a.ok ? a.why : "No face found."}</Unavailable>
      ) : (
        <div className="flex gap-3">
          <HeadGlyph yaw={head.yaw} pitch={head.pitch} roll={head.roll} />
          <dl className="grid flex-1 grid-cols-3 gap-1.5 text-sm">
            <Stat label="Turn" value={`${Math.round(Math.abs(head.yaw))}°`} sub={yawWord(head.yaw)} />
            <Stat label="Tilt up/down" value={`${Math.round(head.pitch)}°`} />
            <Stat label="Lean" value={`${Math.round(head.roll)}°`} />
          </dl>
        </div>
      )}
      <div className="mt-2 border-t border-line pt-2">
        {!posture ? (
          <p className="text-xs text-muted">Posture: {p.ok ? "shoulders not in view" : p.why}</p>
        ) : (
          <dl className="grid grid-cols-3 gap-1.5 text-sm">
            <Stat label="Shoulders in view" value={pct(posture.shoulders_visible)} />
            <Stat label="Shoulder tilt" value={`${Math.round(posture.shoulder_tilt)}°`} />
            <Stat label="Distance" value={posture.scale > 0.45 ? "close" : posture.scale > 0.25 ? "normal" : "far"} sub="from shoulder width" />
          </dl>
        )}
      </div>
    </Panel>
  );
}

function HeadGlyph({ yaw, pitch, roll }: { yaw: number; pitch: number; roll: number }) {
  // Viewer-facing: the candidate turning to their left moves the nose to the viewer's right.
  const nx = 50 + Math.max(-1, Math.min(1, yaw / 50)) * 22;
  const ny = 52 - Math.max(-1, Math.min(1, pitch / 40)) * 18;
  return (
    <svg viewBox="0 0 100 100" className="size-20 shrink-0" role="img" aria-label={`Head turned ${Math.round(yaw)} degrees`}>
      <g transform={`rotate(${-roll} 50 50)`}>
        <ellipse cx={50} cy={50} rx={30} ry={38} className="fill-sunken stroke-ink-2" strokeWidth={1.5} />
        <line x1={50} y1={14} x2={50} y2={86} className="stroke-line-strong" strokeDasharray="2 3" />
        <circle cx={nx} cy={ny} r={5} className="fill-measured" />
      </g>
    </svg>
  );
}

export function HandsPanel({ v }: { v: SignalView }) {
  const a = visualAvailability(v, "hands");
  const recent = windowOf(v.visual, v.at, 60_000);
  const gestures = (side: "left_hand" | "right_hand") => recent.reduce((n, x) => n + (x.d[side]?.gestures ?? 0), 0);
  const trail = windowOf(v.visual, v.at, 8000);
  return (
    <Panel
      title="Hands"
      kicker={<Detected />}
      footer={<p className="text-[0.6875rem] leading-snug text-muted">Left and right are the candidate’s own. Gestures are movement bursts, not meanings.</p>}
    >
      {!a.ok ? (
        <Unavailable>{a.why}</Unavailable>
      ) : (
        <div className="flex gap-3">
          <Trajectories trail={trail} />
          <div className="grid flex-1 grid-cols-2 gap-2 text-sm">
            {(["left_hand", "right_hand"] as const).map((side) => {
              const h: HandSample | null = a.s!.d[side];
              return (
                <dl key={side} className="space-y-1">
                  <dt className="text-xs font-semibold">{side === "left_hand" ? "Left" : "Right"}</dt>
                  <dd className="text-xs">{h && h.visible > 0 ? `In view ${pct(h.visible)}` : "Not in view"}</dd>
                  <dd className="flex items-center gap-1.5 text-xs">
                    Activity
                    <span className="relative h-1.5 w-12 overflow-hidden rounded-full bg-line" aria-hidden="true">
                      <span className="absolute inset-y-0 left-0 bg-measured" style={{ width: pct(h?.activity ?? 0) }} />
                    </span>
                    <span className="tabular-nums">{pct(h?.activity ?? 0)}</span>
                  </dd>
                  <dd className="text-xs">{gestures(side)} gestures / min</dd>
                  {h && h.visible > 0 && <dd className="text-xs text-muted">Near: {h.region === "face" ? "face" : h.region === "torso" ? "torso" : h.region === "low" ? "lower frame" : "edge"}</dd>}
                </dl>
              );
            })}
          </div>
        </div>
      )}
    </Panel>
  );
}

/** Hand paths over the last few seconds, in the camera's frame (as the interviewer sees the
 * candidate). */
function Trajectories({ trail }: { trail: Timed<VisualSample>[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    const w = c.width;
    const h = c.height;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "#cbc5b8";
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
    const colors = { left_hand: "#33587a", right_hand: "#8c5f12" } as const;
    for (const side of ["left_hand", "right_hand"] as const) {
      const pts = trail.flatMap((x, i) => (x.d[side]?.path ?? []).map((p) => ({ p, age: i / Math.max(1, trail.length - 1) })));
      ctx.lineWidth = 2;
      for (let i = 1; i < pts.length; i++) {
        ctx.globalAlpha = 0.15 + pts[i].age * 0.85;
        ctx.strokeStyle = colors[side];
        ctx.beginPath();
        ctx.moveTo(pts[i - 1].p[0] * w, pts[i - 1].p[1] * h);
        ctx.lineTo(pts[i].p[0] * w, pts[i].p[1] * h);
        ctx.stroke();
      }
      const last = pts.at(-1);
      if (last) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = colors[side];
        ctx.beginPath();
        ctx.arc(last.p[0] * w, last.p[1] * h, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }, [trail]);
  return (
    <div className="shrink-0">
      <canvas ref={ref} width={128} height={96} className="rounded-lg bg-sunken" aria-label="Hand paths over the last 8 seconds" role="img" />
      <p className="mt-0.5 flex gap-2 text-[0.625rem] text-muted">
        <span><span className="text-measured">■</span> left</span>
        <span><span className="text-human">■</span> right</span>
        <span>last 8 s</span>
      </p>
    </div>
  );
}

export function AudioPanel({ v }: { v: SignalView }) {
  let why: string | null = null;
  const s = latestAt(v.audio, v.at);
  if (!v.scopes.audio_observation) why = "Not covered by the candidate’s agreement for this interview.";
  else if (micOff(v)) why = "The candidate muted their microphone. Nothing is measured while it’s muted.";
  else if (!s || v.at - s.t > STALE_MS) why = v.live ? "No audio measurements in the last few seconds." : "No audio measurements at this point.";
  const recent = windowOf(v.audio, v.at, 60_000);
  const speaking = recent.length ? recent.reduce((n, x) => n + x.d.speech, 0) / recent.length : 0;
  const level = s ? Math.max(0, Math.min(1, (s.d.level_db + 70) / 70)) : 0;
  const floor = s ? Math.max(0, Math.min(1, (s.d.noise_floor_db + 70) / 70)) : 0;
  return (
    <Panel title="Audio" kicker={<Detected />}>
      {why || !s ? (
        <Unavailable>{why}</Unavailable>
      ) : (
        <div className="space-y-2 text-sm">
          <div>
            <div className="relative h-2.5 overflow-hidden rounded-full bg-line" role="meter" aria-valuemin={-70} aria-valuemax={0} aria-valuenow={s.d.level_db} aria-label="Microphone level">
              <span className={cx("absolute inset-y-0 left-0 rounded-full transition-[width]", s.d.clipping ? "bg-danger" : "bg-ok")} style={{ width: pct(level) }} />
              <span className="absolute inset-y-0 w-0.5 bg-ink-2" style={{ left: pct(floor) }} title="Background level" />
            </div>
            <p className="mt-0.5 text-[0.6875rem] text-muted">Level {Math.round(s.d.level_db)} dB · background {Math.round(s.d.noise_floor_db)} dB{s.d.clipping ? " · clipping" : ""}</p>
          </div>
          <dl className="grid grid-cols-3 gap-1.5">
            <Stat label="Speaking now" value={s.d.speech > 0.3 ? "Yes" : "No"} />
            <Stat label="Current pause" value={s.d.silence_ms > 0 ? `${(s.d.silence_ms / 1000).toFixed(1)} s` : "—"} />
            <Stat label="Speaking, last min" value={pct(speaking)} />
          </dl>
        </div>
      )}
    </Panel>
  );
}

export function TranscriptPanel({
  segments,
  scopes,
  capability,
  at,
  live,
  onSeek,
}: {
  segments: TranscriptSegment[];
  scopes: Scopes;
  capability?: { status: string; detail: string } | null;
  at: number;
  live: boolean;
  onSeek?: (t: number) => void;
}) {
  const ref = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (live && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [segments.length, live]);
  let why: string | null = null;
  if (!scopes.transcription) why = "Not covered by the candidate’s agreement for this interview.";
  else if (capability && capability.status !== "available") why = capability.detail;
  return (
    <Panel
      title="Transcript"
      kicker={<span className="text-[0.6875rem] text-muted">Candidate’s microphone · automatic</span>}
      footer={<p className="text-[0.6875rem] text-muted">Automatic transcription makes mistakes, especially with accents, names and technical terms. Check against the audio.</p>}
    >
      {why ? (
        <Unavailable>{why}</Unavailable>
      ) : segments.length === 0 ? (
        <p className="text-xs text-muted">{live ? "Waiting for the candidate to speak…" : "No transcript."}</p>
      ) : (
        <ol ref={ref} className="max-h-60 space-y-1.5 overflow-y-auto pr-1 text-sm">
          {segments.map((s) => {
            const current = !live && at >= s.start_ms && at <= s.end_ms;
            return (
              <li key={s.id} className={cx("rounded px-1.5 py-0.5", current && "bg-accent-soft")}>
                <button
                  type="button"
                  disabled={!onSeek}
                  onClick={() => onSeek?.(s.start_ms)}
                  className="mr-2 font-mono text-[0.6875rem] text-muted tabular-nums enabled:hover:text-accent"
                >
                  {clock(s.start_ms)}
                </button>
                <span className={cx(s.confidence !== null && s.confidence < 0.5 && "text-ink-2 italic")}>{s.text}</span>
                {s.confidence !== null && s.confidence < 0.5 && <span className="ml-1 text-[0.6875rem] text-warn">(low confidence)</span>}
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}

function Detected() {
  return <span className="rounded bg-measured-soft px-1.5 py-px text-[0.625rem] font-semibold uppercase tracking-wide text-measured" title="Measured from the camera or microphone. Approximate.">◆ Detected</span>;
}
