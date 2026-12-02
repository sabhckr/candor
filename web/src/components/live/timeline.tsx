"use client";

import { useMemo, type MouseEvent } from "react";
import { gazeSegments } from "@/lib/live/gaze";
import type { AudioSample, GazeEvent, Observation, TranscriptSegment, TurnEvent, VisualSample } from "@/lib/live/protocol";
import { clock, type Timed } from "@/lib/live/series";
import { answerLatencies } from "@/lib/live/turns";
import { PROVENANCE } from "./badges";

/** At most 300 columns, and never narrower than the one-second sample interval. */
const MAX_BUCKETS = 300;

const GAZE_COLOR: Record<string, string> = {
  center: "#2c6e48",
  left: "#66499b",
  right: "#8c5f12",
  up: "#33587a",
  down: "#5f6b6a",
  unknown: "#cbc5b8",
};
const GAZE_WORDS: Record<string, string> = { center: "CENTER", left: "LEFT", right: "RIGHT", up: "UP", down: "DOWN", unknown: "UNKNOWN" };

const PROV_COLOR: Record<string, string> = {
  detected: "#33587a",
  ai_description: "#66499b",
  needs_verification: "#8f5a00",
  human: "#8c5f12",
};

interface Bucket {
  n: number;
  face: number;
  faces: number;
  body: number;
  bodyN: number;
  yaw: number;
  yawN: number;
  gaze: Record<string, number>;
  gazeConf: number;
  left: number;
  right: number;
  speech: number;
  speechN: number;
  eyesN: number;
  eyesOk: number;
  blinks: number;
  side: Record<string, number>;
  sideConf: number;
}

function emptyBucket(): Bucket {
  return { n: 0, face: 0, faces: 0, body: 0, bodyN: 0, yaw: 0, yawN: 0, gaze: {}, gazeConf: 0, left: 0, right: 0, speech: 0, speechN: 0, eyesN: 0, eyesOk: 0, blinks: 0, side: {}, sideConf: 0 };
}

export interface TimelineProps {
  visual: Timed<VisualSample>[];
  audio: Timed<AudioSample>[];
  transcript: TranscriptSegment[];
  observations: Observation[];
  turns?: Timed<TurnEvent>[];
  start: number;
  end: number;
  cursor?: number | null;
  /** Gaze-direction change events: drawn as exact periods when present. */
  gaze?: Timed<GazeEvent>[];
  onSeek?: (t: number) => void;
}

/** Every lane shares one clock, so a moment can be read straight down the page. Blank
 * means nothing was measured then (not "nothing happened"). */
const SIDE_COLOR: Record<string, string> = { left: "#66499b", center: "#5f6b6a", right: "#8c5f12" };

export function Timeline({ visual, audio, transcript, observations, turns = [], gaze = [], start, end, cursor, onSeek }: TimelineProps) {
  const span = Math.max(1000, end - start);
  const BUCKETS = Math.max(1, Math.min(MAX_BUCKETS, Math.floor(span / 1000)));
  const buckets = useMemo(() => {
    const b = Array.from({ length: BUCKETS }, emptyBucket);
    const at = (t: number) => Math.floor(((t - start) / span) * BUCKETS);
    for (const { t, d } of visual) {
      const i = at(t);
      if (i < 0 || i >= BUCKETS) continue;
      const k = b[i];
      if (d.trackers.face !== "ok") continue;
      k.n += 1;
      k.face += d.face_visible;
      k.faces = Math.max(k.faces, d.faces);
      if (d.trackers.pose === "ok") {
        k.body += d.body_visible;
        k.bodyN += 1;
      }
      if (d.head) {
        k.yaw += d.head.yaw;
        k.yawN += 1;
      }
      if (d.gaze && d.gaze.region !== "unknown") {
        k.gaze[d.gaze.region] = (k.gaze[d.gaze.region] ?? 0) + 1;
        k.gazeConf += d.gaze.confidence;
      }
      k.left += d.left_hand?.activity ?? 0;
      k.right += d.right_hand?.activity ?? 0;
      if (d.eyes) {
        k.eyesN += 1;
        if (d.eyes.state === "ok") {
          k.eyesOk += 1;
          k.blinks += d.eyes.blinks;
        }
      }
    }
    for (const { t, d } of audio) {
      const i = at(t);
      if (i < 0 || i >= BUCKETS) continue;
      b[i].speech += d.speech;
      b[i].speechN += 1;
      const dir = d.direction;
      if (dir && dir.state !== "unavailable" && dir.side && dir.active > 0) {
        b[i].side[dir.side] = (b[i].side[dir.side] ?? 0) + 1;
        b[i].sideConf += dir.confidence;
      }
    }
    return b;
  }, [visual, audio, start, span, BUCKETS]);
  const latencies = useMemo(() => answerLatencies(turns), [turns]);
  const gazeSegs = useMemo(() => gazeSegments(gaze, start, Math.min(end, cursor ?? end)), [gaze, start, end, cursor]);

  const x = (t: number) => ((t - start) / span) * 1000;
  const w = 1000 / BUCKETS;

  function seek(e: MouseEvent<HTMLDivElement>) {
    if (!onSeek) return;
    const r = e.currentTarget.getBoundingClientRect();
    onSeek(Math.round(start + ((e.clientX - r.left) / r.width) * span));
  }

  const lane = (label: string, body: React.ReactNode, hint?: string) => (
    <div className="contents">
      <div className="truncate pr-2 text-right text-[0.6875rem] leading-[18px] text-ink-2" title={hint}>{label}</div>
      <svg viewBox="0 0 1000 18" preserveAspectRatio="none" className="h-[18px] w-full bg-sunken/70" aria-hidden="true">
        {body}
      </svg>
    </div>
  );

  const bar = (key: "face" | "left" | "right", color: string) =>
    buckets.map((k, i) => (k.n ? <rect key={i} x={i * w} y={18 - (k[key] / k.n) * 16 - 1} width={w + 0.2} height={(k[key] / k.n) * 16 + 1} fill={color} /> : null));

  const ticks = useMemo(() => {
    const steps = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000];
    const step = steps.find((s) => span / s <= 8) ?? 3_600_000;
    const out: number[] = [];
    for (let t = Math.ceil(start / step) * step; t <= end; t += step) out.push(t);
    return out;
  }, [start, end, span]);

  return (
    <div>
      <div className="relative grid grid-cols-[7.5rem_1fr] gap-y-[3px]">
        {lane("Face in view", <>
          {bar("face", "#33587a")}
          {buckets.map((k, i) => (k.faces >= 2 ? <rect key={`m${i}`} x={i * w} y={0} width={Math.max(w, 3)} height={4} fill="#8f5a00" /> : null))}
        </>, "Share of each moment the face was in view. Amber tick: more than one face.")}
        {lane("Body in view", buckets.map((k, i) => (k.bodyN ? <rect key={i} x={i * w} y={18 - (k.body / k.bodyN) * 16 - 1} width={w + 0.2} height={(k.body / k.bodyN) * 16 + 1} fill="#4f7a96" /> : null)))}
        {gazeSegs.length > 0 ? lane("Gaze (approx.)", gazeSegs.map((g) => (
          <rect key={g.t} x={x(g.t)} y={2} width={Math.max(0.6, x(g.end) - x(g.t))} height={14} fill={GAZE_COLOR[g.direction]} opacity={g.direction === "unknown" ? 0.8 : 0.35 + g.confidence * 0.65}>
            <title>{`${clock(g.t)} – ${GAZE_WORDS[g.direction]} for ${((g.end - g.t) / 1000).toFixed(1)} s${g.calibrated ? " (calibrated)" : ""}`}</title>
          </rect>
        )), "Approximate gaze direction, each change at the moment it was measured. Grey: unknown (eyes not measurable). Fainter = lower confidence.")
        : lane("Gaze (approx.)", buckets.map((k, i) => {
          const entries = Object.entries(k.gaze);
          if (!entries.length) return null;
          const [region, count] = entries.sort((a, b) => b[1] - a[1])[0];
          const conf = k.gazeConf / entries.reduce((n, [, c]) => n + c, 0);
          return <rect key={i} x={i * w} y={2} width={w + 0.2} height={14} fill={GAZE_COLOR[region]} opacity={0.25 + conf * 0.75} data-count={count} />;
        }), "Most common approximate direction. Fainter = lower confidence.")}
        {lane("Head turn", <>
          <line x1={0} x2={1000} y1={9} y2={9} stroke="#cbc5b8" strokeWidth={0.5} />
          <polyline
            fill="none"
            stroke="#33587a"
            strokeWidth={1.2}
            vectorEffect="non-scaling-stroke"
            points={buckets.map((k, i) => (k.yawN ? `${i * w + w / 2},${9 - Math.max(-1, Math.min(1, k.yaw / k.yawN / 45)) * 8}` : "")).filter(Boolean).join(" ")}
          />
        </>, "Up: toward their left. Down: toward their right.")}
        {lane("Left hand", bar("left", "#33587a"), "Movement of the candidate's left hand")}
        {lane("Right hand", bar("right", "#8c5f12"), "Movement of the candidate's right hand")}
        {lane("Eyes", buckets.map((k, i) => {
          if (!k.eyesN) return null;
          const ok = k.eyesOk / k.eyesN;
          return (
            <g key={i}>
              <rect x={i * w} y={7} width={w + 0.2} height={4} fill={ok > 0.5 ? "#7fa6c2" : "#cbc5b8"} />
              {k.blinks > 0 && <rect x={i * w + w / 2 - 1} y={1} width={2} height={16} fill="#33587a" />}
            </g>
          );
        }), "Band: eyes measurable (grey = not measurable). Ticks: blinks.")}
        {lane("Sound direction", buckets.map((k, i) => {
          const entries = Object.entries(k.side);
          if (!entries.length) return null;
          const total = entries.reduce((n, [, c]) => n + c, 0);
          const [side] = entries.sort((a, b) => b[1] - a[1])[0];
          return <rect key={i} x={i * w} y={2} width={w + 0.2} height={14} fill={SIDE_COLOR[side]} opacity={0.25 + (k.sideConf / total) * 0.75} />;
        }), "Side sound mostly arrived from (multichannel microphones only). Fainter = lower confidence.")}
        {lane("Answer timing", latencies.map((l) => (
          <g key={l.responseStart}>
            {!l.overlap && <rect x={x(l.promptEnd)} y={6} width={Math.max(1, x(l.responseStart) - x(l.promptEnd))} height={6} fill="#33587a" opacity={0.45}><title>{`Answer began ${(l.ms / 1000).toFixed(1)} s after the interviewer stopped`}</title></rect>}
            <rect x={x(l.responseStart) - 1} y={2} width={2} height={14} fill={l.overlap ? "#8f5a00" : "#33587a"} />
          </g>
        )), "Gap from an interviewer finishing to the candidate starting. Amber: started before the interviewer finished.")}
        {lane("Speech", buckets.map((k, i) => (k.speechN ? <rect key={i} x={i * w} y={18 - (k.speech / k.speechN) * 16 - 1} width={w + 0.2} height={(k.speech / k.speechN) * 16 + 1} fill="#2c6e48" /> : null)))}
        {lane("Transcript", transcript.map((s) => <rect key={s.id} x={x(s.start_ms)} y={4} width={Math.max(1.5, x(s.end_ms) - x(s.start_ms))} height={10} rx={1} fill="#1f5e5b" opacity={0.7}><title>{s.text}</title></rect>))}
        {lane("Observations", observations.map((o) => (
          <g key={o.id} opacity={o.review_status === "dismissed" ? 0.3 : 1}>
            {o.end_ms !== null && <rect x={x(o.t_ms)} y={7} width={Math.max(1, x(o.end_ms) - x(o.t_ms))} height={4} fill={PROV_COLOR[o.provenance]} opacity={0.35} />}
            <rect x={x(o.t_ms) - 1.5} y={2} width={3} height={14} fill={PROV_COLOR[o.provenance]}><title>{`${PROVENANCE[o.provenance].label}: ${o.title}`}</title></rect>
          </g>
        )))}
        <div
          className="absolute inset-y-0 right-0 left-[7.5rem] cursor-crosshair"
          onClick={seek}
          role={onSeek ? "slider" : undefined}
          aria-label={onSeek ? "Timeline: click to jump to a moment" : undefined}
          aria-valuemin={onSeek ? start : undefined}
          aria-valuemax={onSeek ? end : undefined}
          aria-valuenow={onSeek && cursor != null ? cursor : undefined}
          tabIndex={onSeek ? 0 : undefined}
          onKeyDown={(e) => {
            if (!onSeek || cursor == null) return;
            if (e.key === "ArrowLeft") onSeek(Math.max(start, cursor - 5000));
            if (e.key === "ArrowRight") onSeek(Math.min(end, cursor + 5000));
          }}
        >
          {cursor != null && cursor >= start && cursor <= end && (
            <span className="pointer-events-none absolute inset-y-0 w-px bg-danger" style={{ left: `${((cursor - start) / span) * 100}%` }} />
          )}
        </div>
      </div>
      <div className="relative ml-[7.5rem] mt-1 h-4 text-[0.625rem] text-muted tabular-nums">
        {ticks.map((t) => (
          <span key={t} className="absolute -translate-x-1/2" style={{ left: `${((t - start) / span) * 100}%` }}>{clock(t)}</span>
        ))}
      </div>
      <p className="ml-[7.5rem] mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[0.625rem] text-muted">
        <span>Gaze:</span>
        {Object.entries(GAZE_COLOR).map(([r, c]) => (
          <span key={r}><span style={{ color: c }}>■</span> {r === "center" ? "center" : r === "left" ? "their left" : r === "right" ? "their right" : r}</span>
        ))}
        <span className="ml-2">Sound:</span>
        {Object.entries(SIDE_COLOR).map(([r, c]) => (
          <span key={r}><span style={{ color: c }}>■</span> {r === "center" ? "centre" : `their ${r}`}</span>
        ))}
        <span className="ml-2">Blank = nothing measured.</span>
      </p>
    </div>
  );
}
