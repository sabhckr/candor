"use client";

/** Ocular, acoustic, turn-taking and device views for the interviewer.
 *
 * Every number here is an observable measurement with its uncertainty. None of it says
 * anything about attention, stress, honesty or outside help, and the footers say so. */

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { cx } from "@/components/ui";
import type { OverlayBuffer } from "@/lib/live/overlay-buffer";
import { gazeSegments } from "@/lib/live/gaze";
import type { AudioSample, DeviceReport, EyeMeasure, Eyes, GazeCheck, GazeEvent, Overlay, OverlayGaze, PipelineInfo, Point, TurnEvent, VisionRates, VisualSample } from "@/lib/live/protocol";
import { clock, latestAt, windowOf, type Timed } from "@/lib/live/series";
import { answerLatencies, median } from "@/lib/live/turns";
import { Confidence } from "./badges";
import { Detected, Panel, Stat, Unavailable, type SignalView } from "./panels";

const STALE_MS = 3500;
const pct = (x: number) => `${Math.round(x * 100)}%`;

const HAND_LINKS: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
];
// Indices into Overlay.pose: nose, shoulders, elbows, wrists, hips (candidate's L then R).
const POSE_LINKS: [number, number][] = [[1, 2], [1, 3], [3, 5], [2, 4], [4, 6], [1, 7], [2, 8], [7, 8]];
const COLORS = { eye: "#7fd3c7", iris: "#ffd166", gaze: "#ff8a5b", lhand: "#8fb8de", rhand: "#e3b26b", body: "#c9c3f0" };

export interface Layers {
  eyes: boolean;
  gaze: boolean;
  hands: boolean;
  body: boolean;
}

/** Where the video image actually sits inside an object-contain element. */
function contentRect(el: HTMLVideoElement) {
  const cw = el.clientWidth, ch = el.clientHeight;
  const vw = el.videoWidth || 4, vh = el.videoHeight || 3;
  const s = Math.min(cw / vw, ch / vh);
  const w = vw * s, h = vh * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

function drawEye(ctx: CanvasRenderingContext2D, eye: Overlay["left_eye"], map: (p: Point) => [number, number], scale: number) {
  if (!eye) return;
  if (eye.contour.length) {
    ctx.strokeStyle = COLORS.eye;
    ctx.lineWidth = 1.2 * scale;
    ctx.beginPath();
    eye.contour.forEach((p, i) => {
      const [x, y] = map(p);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.stroke();
  }
  if (eye.iris.length >= 5) {
    const [cx, cy] = map(eye.iris[0]);
    const r = Math.max(...eye.iris.slice(1).map((p) => Math.hypot(map(p)[0] - cx, map(p)[1] - cy)));
    ctx.strokeStyle = COLORS.iris;
    ctx.lineWidth = 1.2 * scale;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    // Pupil-centre estimate (the iris centre): a small cross, not a pupil outline.
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.35, cy);
    ctx.lineTo(cx + r * 0.35, cy);
    ctx.moveTo(cx, cy - r * 0.35);
    ctx.lineTo(cx, cy + r * 0.35);
    ctx.stroke();
  }
}

export const DIRECTION_LABEL: Record<string, string> = {
  center: "CENTER", left: "LEFT", right: "RIGHT", up: "UP", down: "DOWN", unknown: "UNKNOWN",
};

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function pill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string, fg: string) {
  ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif";
  const w = ctx.measureText(text).width + 12;
  roundRect(ctx, x, y, w, 18, 5);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 6, y + 9.5);
  return w;
}

const HEAD_COLOR = "#6cb8ff";

/** One arrow with a dark outline so it reads on light and dark video. */
function arrow(ctx: CanvasRenderingContext2D, x: number, y: number, ux: number, uy: number, len: number, color: string, width: number, dashed: boolean) {
  const tx = x + ux * len, ty = y + uy * len;
  ctx.lineCap = "round";
  ctx.setLineDash(dashed ? [5, 4] : []);
  for (const [c, w] of [["rgba(0,0,0,0.55)", width + 2.5], [color, width]] as const) {
    ctx.strokeStyle = c;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(tx, ty);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  const a = Math.atan2(uy, ux), head = Math.max(6, width * 3);
  ctx.beginPath();
  ctx.moveTo(tx + ux * 2, ty + uy * 2);
  ctx.lineTo(tx - head * Math.cos(a - 0.45), ty - head * Math.sin(a - 0.45));
  ctx.lineTo(tx - head * Math.cos(a + 0.45), ty - head * Math.sin(a + 0.45));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.strokeStyle = "rgba(0,0,0,0.55)";
  ctx.lineWidth = 1.2;
  ctx.fill();
  ctx.stroke();
}

function ring(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  ctx.setLineDash([]);
  for (const [c, w] of [["rgba(0,0,0,0.55)", 3.5], [color, 1.8]] as const) {
    ctx.strokeStyle = c;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
}

/** Two separate measurements, drawn separately:
 *   HEAD vector (blue): from the nose tip, where the head points.
 *   EYE vectors (orange): from each iris, that eye's rotation within the head. They move
 *   when only the eyes move, and turn against the head when the eyes stay on the camera
 *   while the head turns.
 * Lengths scale with the distance between the eyes, so they stay attached as the head
 * moves. A ring means "pointing at the camera". Dashed when confidence is low. Nothing is
 * drawn for the eyes while they are closed: no direction is invented for a blink. */
function drawGaze(ctx: CanvasRenderingContext2D, f: Overlay, map: (p: Point) => [number, number]) {
  const L = f.left_eye, R = f.right_eye;
  const anyIris = L?.iris.length ? L : R?.iris.length ? R : null;
  const [ax, ay] = L?.contour.length ? map(L.contour[0]) : [0, 0];
  const [bx, by] = R?.contour.length ? map(R.contour[0]) : [0, 0]; // outer corners 263 and 33
  const d = L?.contour.length && R?.contour.length ? Math.max(12, Math.hypot(ax - bx, ay - by) * 0.75) : 40;
  const conf = f.gaze?.confidence ?? f.gaze_confidence;
  ctx.save();
  if (f.head_origin && f.head_vec) {
    const [hx, hy] = map(f.head_origin);
    const v = f.head_vec, mag = Math.hypot(v[0], v[1]);
    if (mag < 0.06) ring(ctx, hx, hy, d * 0.18, HEAD_COLOR);
    else arrow(ctx, hx, hy, v[0] / mag, v[1] / mag, Math.min(d * 3, (d * 2.2 * mag) / 0.34), HEAD_COLOR, 3, false);
  }
  if (anyIris) {
    ctx.globalAlpha = 0.45 + 0.55 * conf;
    for (const eye of [L, R]) {
      if (!eye?.iris.length || !eye.gaze) continue;
      const [ix, iy] = map(eye.iris[0]);
      const v = eye.gaze, mag = Math.hypot(v[0], v[1]);
      // Within about 3° of straight ahead in the head: a small ring, not an arrow.
      if (mag < 0.05) ring(ctx, ix, iy, d * 0.16, COLORS.gaze);
      else arrow(ctx, ix, iy, v[0] / mag, v[1] / mag, Math.min(d * 2.4, (d * 1.8 * mag) / 0.26), COLORS.gaze, 2.5, conf < 0.5);
    }
  }
  ctx.restore();
}

/** Direction label near the face, a legend for the two vectors, and warnings. */
function drawGazeLabel(ctx: CanvasRenderingContext2D, f: Overlay, map: (p: Point) => [number, number], r: { x: number; y: number; w: number; h: number }) {
  if (f.eyes_state === "lost") {
    const text = `Eyes not measurable${f.eyes_reason ? `: ${f.eyes_reason}` : ""}`;
    ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif";
    const w = ctx.measureText(text).width + 12;
    pill(ctx, text, r.x + (r.w - w) / 2, r.y + 10, "rgba(143,90,0,0.92)", "#fff");
  }
  // Legend, bottom left: the two vectors are different measurements.
  let lx = r.x + 8;
  const ly = r.y + r.h - 26;
  lx += pill(ctx, "▬ HEAD", lx, ly, "rgba(0,0,0,0.6)", HEAD_COLOR) + 4;
  pill(ctx, "▬ EYES (in head)", lx, ly, "rgba(0,0,0,0.6)", COLORS.gaze);
  const g = f.gaze;
  if (!g) return;
  const box = f.face_box;
  // Keep clear of the vectors: below the face when they point up, above it otherwise.
  const up = (g.pitch ?? g.head_pitch ?? 0) > 0;
  const [x, y0] = box ? map([box[0], box[1]]) : [r.x + 10, r.y + 34];
  const [, y1] = box ? map([box[0], box[3]]) : [0, y0];
  const y = up && box ? Math.min(r.y + r.h - 50, y1 + 30) : Math.max(r.y + 34, y0 - 24);
  const px = Math.max(r.x + 4, x);
  if (g.available === false) {
    pill(ctx, `GAZE UNAVAILABLE · ${g.unavailable_reason ?? "eyes not measurable"}`, px, y, "rgba(60,60,60,0.9)", "#fff");
    return;
  }
  const held = g.since_ms >= 1000 ? `${(g.since_ms / 1000).toFixed(1)} s` : `${g.since_ms} ms`;
  const kind = g.screen ? "calibrated" : "approx.";
  const text = `GAZE ${DIRECTION_LABEL[g.direction]} · ${held} · ${kind}${g.disagreement ? " · eyes disagree" : g.eyes_used && g.eyes_used !== "both" ? ` · ${g.eyes_used} eye only` : ""}`;
  pill(ctx, text, px, y, g.direction === "unknown" ? "rgba(60,60,60,0.85)" : "rgba(255,138,91,0.92)", g.direction === "unknown" ? "#fff" : "#1d1d1b");
}

/** Eye landmarks, gaze vectors and hand/body skeletons drawn over the candidate's video,
 * matched to the video's delay. */
export function VideoOverlay({ buffer, videoRef, now, layers }: { buffer: OverlayBuffer; videoRef: RefObject<HTMLVideoElement | null>; now: () => number; layers: Layers }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const nowRef = useRef(now);
  const [status, setStatus] = useState("Waiting for landmarks…");
  useEffect(() => {
    nowRef.current = now;
  }, [now]);

  useEffect(() => {
    let raf = 0;
    let lastStatus = 0;
    const draw = (ts: number) => {
      raf = requestAnimationFrame(draw);
      const c = canvasRef.current, v = videoRef.current;
      const ctx = c?.getContext("2d");
      if (!c || !v || !ctx) return;
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== Math.round(c.clientWidth * dpr) || c.height !== Math.round(c.clientHeight * dpr)) {
        c.width = Math.round(c.clientWidth * dpr);
        c.height = Math.round(c.clientHeight * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, c.clientWidth, c.clientHeight);
      const hit = buffer.atSmooth(nowRef.current());
      if (ts - lastStatus > 500) {
        lastStatus = ts;
        setStatus(
          !hit
            ? buffer.received
              ? "Landmarks not current"
              : "No landmarks yet"
            : `Synced to video · delay ${buffer.videoDelayMs ?? "?"} ms · offset ${hit.offsetMs >= 0 ? "+" : ""}${hit.offsetMs} ms${hit.frame.eyes_state === "lost" ? " · eyes not measurable" : ""}`,
        );
      }
      if (!hit) return;
      const f = hit.frame;
      const r = contentRect(v);
      const map = (p: Point): [number, number] => [r.x + p[0] * r.w, r.y + p[1] * r.h];
      if (layers.body && f.pose.length) {
        ctx.strokeStyle = COLORS.body;
        ctx.lineWidth = 2;
        for (const [a, b] of POSE_LINKS) {
          const pa = f.pose[a], pb = f.pose[b];
          if (!pa || !pb || pa[2] < 0.5 || pb[2] < 0.5) continue;
          ctx.beginPath();
          ctx.moveTo(...map([pa[0], pa[1]]));
          ctx.lineTo(...map([pb[0], pb[1]]));
          ctx.stroke();
        }
        ctx.fillStyle = COLORS.body;
        for (const p of f.pose) {
          if (p[2] < 0.5) continue;
          const [x, y] = map([p[0], p[1]]);
          ctx.beginPath();
          ctx.arc(x, y, 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (layers.hands) {
        f.hands.forEach((hand, hi) => {
          const color = hi === 0 ? COLORS.lhand : COLORS.rhand;
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 1.5;
          for (const [a, b] of HAND_LINKS) {
            if (!hand[a] || !hand[b]) continue;
            ctx.beginPath();
            ctx.moveTo(...map(hand[a]));
            ctx.lineTo(...map(hand[b]));
            ctx.stroke();
          }
          for (const p of hand) {
            const [x, y] = map(p);
            ctx.beginPath();
            ctx.arc(x, y, 2, 0, Math.PI * 2);
            ctx.fill();
          }
        });
      }
      if (layers.eyes) {
        drawEye(ctx, f.left_eye, map, 1);
        drawEye(ctx, f.right_eye, map, 1);
      }
      if (layers.gaze) {
        drawGaze(ctx, f, map);
        drawGazeLabel(ctx, f, map, r);
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [buffer, videoRef, layers.eyes, layers.gaze, layers.hands, layers.body]);

  return (
    <>
      <canvas ref={canvasRef} aria-hidden="true" className="pointer-events-none absolute inset-0 size-full" />
      <span className="pointer-events-none absolute right-3 top-3 rounded bg-ink/70 px-2 py-0.5 font-mono text-[0.625rem] text-paper/90" role="status">
        {status}
      </span>
    </>
  );
}

/** Enlarged crops of each eye from the video the interviewer already receives, with the
 * measured landmarks drawn on top. Nothing extra is sent by the candidate for this. */
export function EyeCloseups({ buffer, videoRef, now }: { buffer: OverlayBuffer; videoRef: RefObject<HTMLVideoElement | null>; now: () => number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const nowRef = useRef(now);
  const [hasEyes, setHasEyes] = useState(false);
  useEffect(() => {
    nowRef.current = now;
  }, [now]);
  useEffect(() => {
    let raf = 0, last = 0, lastHas = false;
    const W = 150, H = 76;
    const draw = (ts: number) => {
      raf = requestAnimationFrame(draw);
      if (ts - last < 66) return; // ~15 fps is plenty for a close-up
      last = ts;
      const c = ref.current, v = videoRef.current;
      const ctx = c?.getContext("2d");
      if (!c || !v || !ctx || !v.videoWidth) return;
      const hit = buffer.at(nowRef.current());
      const eyes = hit ? [hit.frame.right_eye, hit.frame.left_eye] : [null, null]; // viewer's left = their right
      const has = eyes.some((e) => e && e.contour.length);
      if (has !== lastHas) setHasEyes((lastHas = has));
      ctx.fillStyle = "#1d1b17";
      ctx.fillRect(0, 0, c.width, c.height);
      eyes.forEach((eye, i) => {
        const dx = i * (W + 6);
        if (!eye || !eye.contour.length) return;
        const xs = eye.contour.map((p) => p[0]), ys = eye.contour.map((p) => p[1]);
        const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
        const wN = (Math.max(...xs) - Math.min(...xs)) * 1.8;
        const sw = wN * v.videoWidth, sh = sw * (H / W);
        const sx = cx * v.videoWidth - sw / 2, sy = cy * v.videoHeight - sh / 2;
        ctx.drawImage(v, sx, sy, sw, sh, dx, 0, W, H);
        const scale = W / sw;
        const map = (p: Point): [number, number] => [dx + (p[0] * v.videoWidth - sx) * scale, (p[1] * v.videoHeight - sy) * scale];
        drawEye(ctx, eye, map, 1);
      });
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [buffer, videoRef]);
  return (
    <figure className="space-y-1">
      <canvas ref={ref} width={306} height={76} className="w-full max-w-[306px] rounded-md bg-ink" role="img" aria-label="Close-ups of the candidate's eyes with measured landmarks" />
      <figcaption className="flex justify-between text-[0.625rem] text-muted">
        <span>Their right eye</span>
        <span>{hasEyes ? "live, landmarks drawn" : "eyes not in view or not measurable"}</span>
        <span>Their left eye</span>
      </figcaption>
    </figure>
  );
}

function IrisGlyph({ e, label }: { e: EyeMeasure | null; label: string }) {
  // Drawn as the viewer sees the candidate: their left (+x) appears on the viewer's right.
  const x = 40 + (e ? e.iris_x : 0) * 22, y = 20 - (e ? e.iris_y : 0) * 8;
  const open = e ? 4 + e.openness * 12 : 10;
  return (
    <svg viewBox="0 0 80 40" className="h-9 w-[4.5rem]" role="img" aria-label={e ? `${label}: iris ${Math.round(e.iris_x * 100)}% across, eyelids ${Math.round(e.openness * 100)}% open` : `${label}: not measured`}>
      <path d={`M6 20 Q40 ${20 - open * 1.4} 74 20 Q40 ${20 + open * 1.4} 6 20Z`} className={cx("stroke-ink-2", e ? "fill-sunken" : "fill-transparent")} strokeWidth={1.2} strokeDasharray={e ? undefined : "3 3"} />
      {e && <circle cx={x} cy={y} r={6} className="fill-measured" opacity={0.85} />}
      {e && <path d={`M${x - 2} ${y}h4M${x} ${y - 2}v4`} stroke="white" strokeWidth={1} />}
    </svg>
  );
}

function eyeStats(v: SignalView) {
  const win = windowOf(v.visual, v.at, 60_000).filter((x) => x.d.eyes);
  const ok = win.filter((x) => x.d.eyes!.state === "ok");
  const blinks = ok.reduce((n, x) => n + x.d.eyes!.blinks, 0);
  const durations = ok.flatMap((x) => x.d.eyes!.blink_ms);
  const closures = ok.filter((x) => x.d.eyes!.closed_ms >= 500).length;
  const res = median(ok.map((x) => x.d.eyes!.resolution_ms));
  return { measuredS: ok.length, blinks, durations, closures, res, ticks: ok.filter((x) => x.d.eyes!.blinks > 0).map((x) => x.t) };
}

export function EyesPanel({ v, closeups }: { v: SignalView; closeups?: React.ReactNode }) {
  const s = latestAt(v.visual, v.at);
  const e: Eyes | null | undefined = s?.d.eyes;
  let why: string | null = null;
  if (!v.scopes.visual_observation) why = "Not covered by the candidate’s agreement for this interview.";
  else if (!s || v.at - s.t > STALE_MS) why = v.live ? "No measurements received in the last few seconds." : "No measurements at this point.";
  else if (!e) why = "This session has no eye measurements (an earlier version of Candor, or tracking couldn’t start).";
  const st = useMemo(() => eyeStats(v), [v]);
  const medDur = median(st.durations);
  return (
    <Panel
      title="Eyes"
      kicker={<Detected />}
      footer={
        <p className="text-[0.6875rem] leading-snug text-muted">
          The pupil centre is estimated from the iris; pupil size is not measured by a webcam.
          Blink rate, eyelid opening and gaze vary widely between people, and with screens,
          lighting, contact lenses and dry air. They say nothing about attention, stress or honesty.
        </p>
      }
    >
      {why || !e ? (
        <div className="space-y-2">
          {closeups}
          <Unavailable>{why}</Unavailable>
        </div>
      ) : (
        <div className="space-y-2.5 text-sm">
          {closeups}
          {e.state !== "ok" && <Unavailable>Eyes not measurable this second{e.loss_reason ? `: ${e.loss_reason}` : ""}.</Unavailable>}
          <div className="flex items-start justify-between gap-2">
            {(["right", "left"] as const).map((side) => {
              const m = e[side];
              return (
                <div key={side} className="flex-1">
                  <IrisGlyph e={m} label={`Their ${side} eye`} />
                  <p className="text-[0.6875rem] text-ink-2">Their {side} eye</p>
                  {m ? (
                    <p className="text-[0.6875rem] text-muted tabular-nums">
                      lids {pct(m.openness)} · iris {m.iris_px.toFixed(0)} px{m.jitter > 0.3 ? " · unsteady" : ""}
                    </p>
                  ) : (
                    <p className="text-[0.6875rem] text-muted">not measured</p>
                  )}
                </div>
              );
            })}
          </div>
          <dl className="grid grid-cols-2 gap-2">
            <Stat
              label="Blinks, last min"
              value={st.measuredS ? `${st.blinks}` : "—"}
              sub={st.measuredS ? `over ${st.measuredS} s measured${st.closures ? ` · ${st.closures} closure${st.closures > 1 ? "s" : ""} ≥ 0.5 s` : ""}` : "no measured seconds"}
            />
            <Stat label="Blink duration" value={medDur !== null ? `${Math.round(medDur)} ms` : "—"} sub={`median · ±${Math.round(st.res ?? e.resolution_ms)} ms at ${Math.round(e.fps)} fps`} />
            <Stat
              label="Gaze estimate"
              value={e.gaze_yaw !== null && e.gaze_pitch !== null ? `${Math.abs(Math.round(e.gaze_yaw))}° ${e.gaze_yaw >= 0 ? "their left" : "their right"}, ${Math.abs(Math.round(e.gaze_pitch))}° ${e.gaze_pitch >= 0 ? "up" : "down"}` : "—"}
              sub={e.gaze_yaw !== null ? `same direction for ${(e.dwell_ms / 1000).toFixed(1)} s` : "not measured this second"}
            />
            <Stat
              label="Calibration"
              value={e.calibrated ? "Calibrated" : "Not calibrated"}
              sub={e.calibrated ? `error ≈ ${pct(e.calibration_error ?? 0)} of screen width${e.screen_x !== null && e.screen_y !== null ? ` · on screen at ${pct(Math.min(1, Math.max(0, e.screen_x)))}, ${pct(Math.min(1, Math.max(0, e.screen_y)))}` : ""}` : "optional; done by the candidate"}
            />
          </dl>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Confidence value={e.gaze_confidence} label="Gaze confidence" />
            {e.eye_luma > 0 && (
              <span className="text-[0.6875rem] text-muted">
                Eye light {Math.round(e.eye_luma)}/255{e.glare > 0.03 ? ` · reflections ${pct(e.glare)}` : ""}
              </span>
            )}
          </div>
          <BlinkStrip ticks={st.ticks} at={v.at} />
        </div>
      )}
    </Panel>
  );
}

function BlinkStrip({ ticks, at }: { ticks: number[]; at: number }) {
  return (
    <div>
      <svg viewBox="0 0 600 14" preserveAspectRatio="none" className="h-3.5 w-full rounded bg-sunken" aria-hidden="true">
        {ticks.map((t) => (
          <rect key={t} x={((t - (at - 60_000)) / 60_000) * 600 - 1} y={2} width={2.5} height={10} className="fill-measured" />
        ))}
      </svg>
      <p className="mt-0.5 flex justify-between text-[0.625rem] text-muted"><span>blinks, 60 s ago</span><span>now</span></p>
    </div>
  );
}

// ------------------------------------------------------------------ sound direction

function wedge(cx: number, cy: number, r: number, a0: number, a1: number) {
  const p = (a: number) => [cx + r * Math.sin((a * Math.PI) / 180), cy - r * Math.cos((a * Math.PI) / 180)];
  const [x0, y0] = p(a0), [x1, y1] = p(a1);
  return `M${cx} ${cy}L${x0} ${y0}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}Z`;
}

/** Top-down radar around the microphone. The candidate is at the top; their left is on
 * the viewer's right, as if facing them. */
function Radar({ d }: { d: NonNullable<AudioSample["direction"]> }) {
  const cx = 60, cy = 60, R = 50;
  const field = d.field_deg;
  const n = d.bins.length;
  const max = Math.max(0.01, ...d.bins);
  return (
    <svg viewBox="0 0 120 120" className="size-28 shrink-0" role="img" aria-label={d.bearing !== null ? `Sound from about ${Math.abs(Math.round(d.bearing))} degrees toward their ${d.bearing >= 0 ? "left" : "right"}` : "No direction"}>
      {[R, R * 0.66, R * 0.33].map((r) => (
        <circle key={r} cx={cx} cy={cy} r={r} className="fill-none stroke-line" strokeWidth={0.6} />
      ))}
      {field === 180 && <rect x={0} y={cy} width={120} height={60} className="fill-sunken" opacity={0.7} />}
      {d.bins.map((b, i) => {
        const a0 = -field / 2 + (i * field) / n, a1 = a0 + field / n;
        return b > 0 ? <path key={i} d={wedge(cx, cy, R * (0.15 + 0.85 * (b / max)), a0, a1)} className="fill-measured" opacity={0.15 + 0.6 * (b / max)} /> : null;
      })}
      {d.bearing !== null && (
        <>
          {d.spread !== null && d.spread < 170 && <path d={wedge(cx, cy, R, d.bearing - d.spread / 2, d.bearing + d.spread / 2)} className="fill-human" opacity={0.12} />}
          <line
            x1={cx}
            y1={cy}
            x2={cx + R * Math.sin((d.bearing * Math.PI) / 180)}
            y2={cy - R * Math.cos((d.bearing * Math.PI) / 180)}
            className="stroke-human"
            strokeWidth={2}
            opacity={0.4 + d.confidence * 0.6}
          />
        </>
      )}
      <circle cx={cx} cy={cy} r={3} className="fill-ink-2" />
      <text x={cx} y={8} textAnchor="middle" className="fill-muted text-[7px]">candidate</text>
      <text x={116} y={cy + 3} textAnchor="end" className="fill-muted text-[7px]">their L</text>
      <text x={4} y={cy + 3} className="fill-muted text-[7px]">their R</text>
      {field === 180 && <text x={cx} y={112} textAnchor="middle" className="fill-muted text-[6px]">front/back not distinguishable</text>}
    </svg>
  );
}

export function SoundDirectionPanel({ v }: { v: SignalView }) {
  const s = latestAt(v.audio, v.at);
  const d = s?.d.direction;
  let why: string | null = null;
  if (!v.scopes.audio_observation) why = "Not covered by the candidate’s agreement for this interview.";
  else if (!s || v.at - s.t > STALE_MS) why = v.live ? "No audio measurements in the last few seconds." : "No audio measurements at this point.";
  else if (!d) why = "No sound-direction data in this session.";
  else if (d.state === "unavailable") why = d.reason ?? "Not measurable with this microphone.";
  return (
    <Panel
      title="Sound direction"
      kicker={<Detected />}
      footer={
        <p className="text-[0.6875rem] leading-snug text-muted">
          Estimated at the candidate’s microphone. Walls and desks reflect sound, so it can point
          the wrong way. It is a measurement of where sound arrived from, never evidence that
          anyone else is present or helping.
        </p>
      }
    >
      {why || !d ? (
        <div className="space-y-2">
          <Unavailable>{why}</Unavailable>
          {d && <p className="text-[0.6875rem] text-muted">Hardware: {d.channels} channel{d.channels === 1 ? "" : "s"}{d.sample_rate ? ` at ${(d.sample_rate / 1000).toFixed(1)} kHz` : ""}. Direction needs a microphone array with two or more channels.</p>}
        </div>
      ) : d.state === "lateral" ? (
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-1" role="img" aria-label={`Side: ${d.side ?? "unknown"}`}>
            {(["right", "center", "left"] as const).map((side) => (
              <span key={side} className={cx("flex-1 rounded py-1.5 text-center text-xs", d.side === side ? "bg-human-soft font-semibold text-human" : "bg-sunken text-muted")}>
                {side === "center" ? "centre" : `their ${side}`}
              </span>
            ))}
          </div>
          <dl className="grid grid-cols-3 gap-1.5">
            <Stat label="Time difference" value={d.tdoa_us !== null ? `${Math.round(d.tdoa_us)} µs` : "—"} sub="GCC-PHAT" />
            <Stat label="Level difference" value={d.level_diff_db !== null ? `${d.level_diff_db.toFixed(1)} dB` : "—"} />
            <Stat label="Locatable sound" value={pct(d.active)} sub="of the last second" />
          </dl>
          <Confidence value={d.confidence} />
          <p className="text-[0.6875rem] text-muted">{d.reason}</p>
        </div>
      ) : (
        <div className="flex gap-3">
          <Radar d={d} />
          <dl className="grid flex-1 grid-cols-1 gap-1.5 text-sm">
            <Stat label="Bearing" value={d.bearing !== null ? `${Math.abs(Math.round(d.bearing))}° ${d.bearing >= 0 ? "their left" : "their right"}` : "—"} sub={d.spread !== null ? `spread ±${Math.round(d.spread / 2)}°` : "no sound loud enough"} />
            <Stat label="Array" value={d.array ?? `${d.channels} channels`} sub={`${d.method.toUpperCase()} · ${(d.sample_rate / 1000).toFixed(1)} kHz`} />
            <Confidence value={d.confidence} />
          </dl>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ answer timing

export function TurnTakingPanel({ turns, at, ownTurns, scopes, live }: { turns: Timed<TurnEvent>[]; at: number; ownTurns?: "measuring" | "no-mic" | "not-agreed"; scopes: Record<string, boolean>; live: boolean }) {
  const upTo = useMemo(() => turns.filter((x) => x.t <= at), [turns, at]);
  const lat = useMemo(() => answerLatencies(upTo), [upTo]);
  const timed = lat.filter((l) => !l.overlap);
  const med = median(timed.map((l) => l.ms));
  const hasStaff = upTo.some((x) => x.d.speaker === "staff");
  let why: string | null = null;
  if (!scopes.audio_observation) why = "Not covered by the candidate’s agreement for this interview.";
  else if (!hasStaff && live && ownTurns === "no-mic") why = "Needs an interviewer’s microphone: join with a microphone to time answers.";
  else if (!hasStaff) why = live ? "Waiting for an interviewer to speak." : "No interviewer speech timing was recorded in this session.";
  const max = Math.max(1, ...timed.map((l) => l.ms));
  return (
    <Panel
      title="Question → answer timing"
      kicker={<Detected />}
      footer={
        <p className="text-[0.6875rem] leading-snug text-muted">
          Time from an interviewer finishing speaking to the candidate starting, from voice
          activity only. It includes connection delay and thinking time, and says nothing about
          the answer or the person.
        </p>
      }
    >
      {why ? (
        <Unavailable>{why}</Unavailable>
      ) : lat.length === 0 ? (
        <p className="text-xs text-muted">No answers timed yet.</p>
      ) : (
        <div className="space-y-2 text-sm">
          <dl className="grid grid-cols-3 gap-1.5">
            <Stat label="Median" value={med !== null ? `${(med / 1000).toFixed(1)} s` : "—"} />
            <Stat label="Answers timed" value={timed.length} />
            <Stat label="Overlaps" value={lat.length - timed.length} sub="started before the interviewer finished" />
          </dl>
          <ol className="space-y-1">
            {lat.slice(-5).reverse().map((l) => (
              <li key={l.responseStart} className="flex items-center gap-2 text-xs">
                <span className="w-12 font-mono text-muted tabular-nums">{clock(l.responseStart)}</span>
                {l.overlap ? (
                  <span className="text-ink-2">overlap</span>
                ) : (
                  <>
                    <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-line" aria-hidden="true">
                      <span className="absolute inset-y-0 left-0 bg-measured" style={{ width: pct(l.ms / max) }} />
                    </span>
                    <span className="w-12 text-right tabular-nums">{(l.ms / 1000).toFixed(1)} s</span>
                  </>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ device capabilities

const RUNS_ON: Record<string, string> = { gpu: "GPU", cpu: "CPU", "audio-thread": "audio thread", worker: "worker", server: "server", none: "—" };

export function DevicePanel({
  devices,
  visual,
  video,
  at,
}: {
  devices: Timed<DeviceReport>[];
  visual: Timed<VisualSample>[];
  /** The candidate's video as received here (live only). */
  video?: { fps: number | null; delayMs: number | null } | null;
  at: number;
}) {
  const d = latestAt(devices, at)?.d ?? null;
  // Rates measured in the last few seconds before the playhead (counted by the candidate's
  // browser), rather than the rates at the moment the device report was sent.
  const recent = visual.filter((v) => v.t <= at && v.t > at - 5000 && v.d.rates).map((v) => v.d.rates as VisionRates);
  const avg = (f: (r: VisionRates) => number) => (recent.length ? recent.reduce((a, r) => a + f(r), 0) / recent.length : null);
  const live: Partial<Record<PipelineInfo["name"], { fps: number | null; ms: number | null }>> = recent.length
    ? {
        camera: { fps: avg((r) => r.camera), ms: null },
        face: { fps: avg((r) => r.face), ms: avg((r) => r.face_ms) },
        eyes: { fps: avg((r) => r.face), ms: avg((r) => r.face_ms) },
        hands: { fps: avg((r) => r.hands), ms: avg((r) => r.hands_ms) },
        pose: { fps: avg((r) => r.pose), ms: avg((r) => r.pose_ms) },
      }
    : {};
  const latency = avg((r) => r.latency_ms);
  const skipped = avg((r) => r.skipped);
  const fmt = (v: number | null | undefined, unit: string) => (v === null || v === undefined ? "—" : `${v < 10 ? v.toFixed(1) : Math.round(v)}${unit}`);
  return (
    <Panel title="Measurement hardware" kicker={<Detected />}>
      {!d ? (
        <Unavailable>The candidate’s device hasn’t reported its capabilities yet.</Unavailable>
      ) : (
        <div className="space-y-2 text-sm">
          <dl className="grid grid-cols-3 gap-1.5">
            <Stat label="Camera" value={d.camera_width ? `${d.camera_width}×${d.camera_height}` : "none"} sub={d.camera_fps ? `${Math.round(d.camera_fps)} fps offered` : undefined} />
            <Stat label="Microphone" value={`${d.mic_channels} ch`} sub={d.mic_array ?? (d.mic_sample_rate ? `${(d.mic_sample_rate / 1000).toFixed(1)} kHz` : undefined)} />
            <Stat label="GPU" value={d.gpu === "none" ? "none" : d.gpu.toUpperCase()} />
          </dl>
          <table className="w-full text-xs">
            <caption className="sr-only">Measurement pipelines: where each runs, its target rate and the rate measured</caption>
            <thead className="text-left text-[0.625rem] uppercase tracking-wide text-muted">
              <tr>
                <th className="font-medium">Pipeline</th>
                <th className="font-medium">Runs on</th>
                <th className="font-medium">Target</th>
                <th className="font-medium">Measured</th>
                <th className="font-medium">Per frame</th>
              </tr>
            </thead>
            <tbody>
              {d.pipelines.map((p) => {
                const m = live[p.name];
                const fps = m ? m.fps : (p.measured_fps ?? null);
                const ms = m ? m.ms : (p.ms_per_frame ?? null);
                return (
                  <tr key={p.name} className={cx(p.state !== "ok" && "text-muted")}>
                    <td className="py-0.5 capitalize">{p.name}</td>
                    <td>{p.state === "ok" ? RUNS_ON[p.runs_on] : "unavailable"}</td>
                    <td className="tabular-nums">{p.target_fps ? `${p.target_fps} /s` : "—"}</td>
                    <td className="tabular-nums">{p.state === "ok" ? fmt(fps, " /s") : "—"}</td>
                    <td className="tabular-nums">{p.state === "ok" ? fmt(ms, " ms") : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="text-[0.6875rem] text-ink-2">
            Measured = frames actually processed per second, counted on the candidate’s device
            {recent.length ? ` over the last ${recent.length} s` : " (none reported yet)"}.
            {latency !== null && ` Frame to landmarks: ${Math.round(latency)} ms.`}
            {skipped !== null && ` Frames skipped while busy: ${fmt(skipped, "/s")}.`}
            {video && (video.fps !== null || video.delayMs !== null) &&
              ` Video received here: ${fmt(video.fps, " fps")}${video.delayMs !== null ? `, ${video.delayMs} ms behind capture` : ""}.`}
          </p>
          {d.limits.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[0.6875rem] text-ink-2">
              {d.limits.map((l) => <li key={l}>{l}</li>)}
            </ul>
          )}
        </div>
      )}
    </Panel>
  );
}


/** A calibrated screen point is only drawn when the calibration was this good (fraction of
 * the screen width); a coarser fit would suggest more precision than there is. */
const MAX_SCREEN_ERROR = 0.2;

interface GazeNow {
  g: OverlayGaze | null;
  lost: string | null;
  /** Session clock and wall clock read together, to show change times as clock times. */
  sess: number;
  wall: number;
}

const held = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const angle = (deg: number | null | undefined, pos: string, neg: string) =>
  deg === null || deg === undefined ? "—" : Math.abs(deg) < 1 ? "0°" : `${Math.round(Math.abs(deg))}° ${deg > 0 ? pos : neg}`;

/** Live (from the overlay stream) or replayed (from stored change events) gaze direction:
 * the current direction and how long it has held, confidence, the angles, a calibrated
 * screen point when there is a good enough calibration, and the timestamped change log. */
export function GazeDirectionPanel({
  v, events, buffer, now, startedAt,
}: {
  v: SignalView;
  events: Timed<GazeEvent>[];
  buffer?: OverlayBuffer;
  now?: () => number;
  /** Wall-clock time (epoch ms) of session time 0, when known (replay). */
  startedAt?: number;
}) {
  const nowRef = useRef(now);
  const [live, setLive] = useState<GazeNow | null>(null);
  useEffect(() => {
    nowRef.current = now;
  }, [now]);
  useEffect(() => {
    if (!buffer) return;
    // 8 updates a second: smooth enough to read, cheap for React.
    const id = setInterval(() => {
      const sess = nowRef.current?.() ?? 0;
      const hit = buffer.at(sess);
      const f = hit?.frame;
      setLive({
        g: f?.gaze ?? null,
        lost: f && f.eyes_state === "lost" ? (f.eyes_reason ?? "eyes not measurable") : null,
        sess,
        wall: Date.now(),
      });
    }, 125);
    return () => clearInterval(id);
  }, [buffer]);

  const at = live && v.live ? live.sess : v.at;
  const zero = startedAt ?? (live ? live.wall - live.sess : null);
  const when = (t: number) =>
    zero === null ? clock(t) : new Date(zero + t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

  const segs = useMemo(() => gazeSegments(events, 0, at), [events, at]);
  const last = latestAt(events, at);
  const sample = latestAt(v.visual, at);
  const eyes = sample && at - sample.t < STALE_MS ? sample.d.eyes : null;

  // Current state: the live overlay when it is flowing, otherwise the last change event.
  let cur: {
    direction: string; since: number; confidence: number; yaw: number | null; pitch: number | null;
    eyeYaw: number | null; eyePitch: number | null; headYaw: number | null; headPitch: number | null; headRoll: number | null;
    available: boolean; unavailable: string | null; eyesUsed: string | null; disagreement: boolean;
    screen: [number, number] | null; error: number | null; calibrated: boolean;
  } | null = null;
  if (live?.g && v.live) {
    const g = live.g;
    cur = {
      direction: g.direction, since: g.since_ms, confidence: g.confidence, yaw: g.yaw, pitch: g.pitch,
      eyeYaw: g.eye_yaw ?? null, eyePitch: g.eye_pitch ?? null, headYaw: g.head_yaw ?? null, headPitch: g.head_pitch ?? null, headRoll: g.head_roll ?? null,
      available: g.available !== false, unavailable: g.unavailable_reason ?? null, eyesUsed: g.eyes_used ?? null, disagreement: g.disagreement ?? false,
      screen: g.screen, error: g.calibration_error, calibrated: g.screen !== null,
    };
  } else if (last && (!v.live || at - last.t < 60 * 60_000)) {
    const screen = eyes?.calibrated && eyes.screen_x !== null && eyes.screen_y !== null ? ([eyes.screen_x, eyes.screen_y] as [number, number]) : null;
    const head = sample && at - sample.t < STALE_MS ? sample.d.head : null;
    cur = {
      direction: last.d.direction, since: at - last.t, confidence: last.d.confidence,
      yaw: last.d.yaw ?? null, pitch: last.d.pitch ?? null,
      // Replay: the second's measured averages around the playhead.
      eyeYaw: eyes?.eye_yaw ?? last.d.eye_yaw ?? null, eyePitch: eyes?.eye_pitch ?? last.d.eye_pitch ?? null,
      headYaw: head?.yaw ?? last.d.head_yaw ?? null, headPitch: head?.pitch ?? last.d.head_pitch ?? null, headRoll: head?.roll ?? null,
      available: last.d.direction !== "unknown", unavailable: last.d.direction === "unknown" ? (last.d.reason ?? null) : null, eyesUsed: null, disagreement: false,
      screen, error: eyes?.calibration_error ?? null, calibrated: last.d.calibrated,
    };
  }
  const lostReason = v.live ? live?.lost : cur?.direction === "unknown" ? last?.d.reason : null;
  const showPoint = cur?.screen && cur.error !== null && cur.error <= MAX_SCREEN_ERROR ? cur.screen : null;

  return (
    <Panel
      title="Gaze direction"
      kicker={<Detected />}
      footer={
        <p className="text-[0.6875rem] leading-snug text-muted">
          Where the eyes pointed, estimated from the webcam: approximate, affected by camera position, glasses and lighting.
          It is not attention, and looking away while thinking or reading notes is normal. Left and right are the candidate’s own.
        </p>
      }
    >
      {!v.scopes.visual_observation ? (
        <Unavailable>Not covered by the candidate’s agreement for this interview.</Unavailable>
      ) : !cur ? (
        <Unavailable>{lostReason ? `Eyes not measurable: ${lostReason}.` : v.live ? "Waiting for eye measurements." : "No gaze measurements at this point."}</Unavailable>
      ) : (
        <div className="space-y-3">
          <div className="flex items-start gap-3">
            <GazeScreen direction={cur.direction} point={showPoint} error={showPoint ? cur.error : null} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="flex items-baseline gap-2">
                <span data-testid="gaze-direction" className={cx("text-lg font-semibold tracking-wide", cur.direction === "unknown" ? "text-muted" : "text-ink")}>
                  {DIRECTION_LABEL[cur.direction] ?? cur.direction.toUpperCase()}
                </span>
                <span className="text-xs text-muted">for {held(cur.since)}</span>
              </p>
              <Confidence value={cur.confidence} label="Tracking confidence" />
              {!cur.available && (
                <p role="status" data-testid="gaze-unavailable" className="rounded bg-sunken px-1.5 py-px text-xs text-ink-2">
                  Gaze unavailable: {cur.unavailable ?? "eyes not measurable"}. No direction is given for these frames.
                </p>
              )}
              <dl className="grid grid-cols-[auto_1fr] gap-x-2 text-xs">
                <dt className="font-medium" style={{ color: "#c2410c" }}>Eyes (in head)</dt>
                <dd data-testid="eye-angles" data-yaw={cur.available ? (cur.eyeYaw ?? "") : ""} data-pitch={cur.available ? (cur.eyePitch ?? "") : ""} className="text-muted">
                  {cur.available ? `${angle(cur.eyeYaw, "their left", "their right")}, ${angle(cur.eyePitch, "up", "down")}${cur.disagreement ? " · eyes disagree, more reliable eye used" : cur.eyesUsed && cur.eyesUsed !== "both" ? ` · ${cur.eyesUsed} eye only` : ""}` : "unavailable"}
                </dd>
                <dt className="font-medium" style={{ color: "#1d6fb8" }}>Head</dt>
                <dd data-testid="head-angles" data-yaw={cur.headYaw ?? ""} data-pitch={cur.headPitch ?? ""} className="text-muted">
                  {angle(cur.headYaw, "their left", "their right")}, {angle(cur.headPitch, "up", "down")}{cur.headRoll !== null ? `, tilt ${Math.round(cur.headRoll)}°` : ""}
                </dd>
                <dt className="font-medium">Gaze (head + eyes)</dt>
                <dd data-testid="gaze-angles" data-yaw={cur.available ? (cur.yaw ?? "") : ""} data-pitch={cur.available ? (cur.pitch ?? "") : ""} className="text-muted">
                  {cur.available ? `${angle(cur.yaw, "their left", "their right")}, ${angle(cur.pitch, "up", "down")}` : "unavailable"}
                </dd>
              </dl>
              <p className="text-xs">
                {showPoint ? (
                  <span className="rounded bg-ok-soft px-1.5 py-px font-medium text-ok">Calibrated screen gaze · ±{Math.round((cur.error ?? 0) * 100)}% of screen</span>
                ) : (
                  <span className="rounded bg-sunken px-1.5 py-px text-ink-2">
                    {cur.screen ? "Calibration too coarse for a screen point" : "Approximate webcam direction · not calibrated"}
                  </span>
                )}
              </p>
            </div>
          </div>
          {lostReason && (
            <p role="status" className="rounded-lg bg-warn-soft px-2 py-1 text-xs text-ink-2">
              Tracking lost: {lostReason}. The direction shows as unknown until the eyes are measurable again.
            </p>
          )}
          <div>
            <h4 className="mb-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-muted">Direction changes</h4>
            {segs.length === 0 ? (
              <p className="text-xs text-muted">None yet.</p>
            ) : (
              <ol className="max-h-36 space-y-0.5 overflow-y-auto font-mono text-xs" aria-label="Gaze direction changes, newest first">
                {segs.slice(-12).reverse().map((s) => (
                  <li key={s.t} className="flex gap-2">
                    <span className="text-muted">{when(s.t)}</span>
                    <span>—</span>
                    <span className={cx("font-semibold", s.direction === "unknown" && "text-muted")}>{DIRECTION_LABEL[s.direction]}</span>
                    <span className="text-muted">({held(s.end - s.t)}{s.end >= at ? ", ongoing" : ""})</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}

/** The candidate's screen drawn facing them, like the video (their left on your right),
 * with the four directions around it. A point is drawn only from a good calibration. */
function GazeScreen({ direction, point, error }: { direction: string; point: [number, number] | null; error: number | null }) {
  const S = { x: 26, y: 22, w: 68, h: 44 };
  const zone = (d: string) => (d === direction ? "fill-measured-soft stroke-measured" : "fill-transparent stroke-line");
  // Their left is on the viewer's right.
  const zones: [string, number, number, number, number][] = [
    ["up", S.x, 2, S.w, 16], ["down", S.x, S.y + S.h + 4, S.w, 16],
    ["left", S.x + S.w + 4, S.y, 22, S.h], ["right", 0, S.y, 22, S.h],
  ];
  const px = point ? S.x + (1 - Math.max(-0.15, Math.min(1.15, point[0]))) * S.w : 0;
  const py = point ? S.y + Math.max(-0.2, Math.min(1.2, point[1])) * S.h : 0;
  return (
    <svg viewBox="0 0 120 90" className="w-32 shrink-0" role="img" aria-label={`Gaze direction: ${DIRECTION_LABEL[direction] ?? direction}${point ? ", with calibrated screen point" : ""}`}>
      {zones.map(([d, x, y, w, h]) => (
        <rect key={d} x={x} y={y} width={w} height={h} rx={3} className={zone(d)} strokeWidth={0.8} />
      ))}
      <rect x={S.x} y={S.y} width={S.w} height={S.h} rx={3} className={direction === "center" ? "fill-measured-soft stroke-measured" : "fill-sunken stroke-line"} strokeWidth={1} />
      <circle cx={S.x + S.w / 2} cy={S.y - 3} r={1.6} className="fill-ink-2" />
      <text x={S.x + S.w / 2} y={S.y + S.h / 2 + 3} textAnchor="middle" className="fill-muted" style={{ fontSize: 7 }}>{point ? "screen" : "camera / screen"}</text>
      {point && error !== null && (
        <>
          <circle cx={px} cy={py} r={Math.max(3, error * S.w)} className="fill-measured-soft stroke-measured" strokeWidth={0.6} strokeDasharray="2 1.5" />
          <circle cx={px} cy={py} r={2.4} className="fill-measured" />
        </>
      )}
    </svg>
  );
}

// ------------------------------------------------------------------ guided gaze check

const sgn = (v: number | null) => (v === null ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}°`);

function CheckRow({ id, label, pass, children }: { id: string; label: string; pass: boolean | null; children: React.ReactNode }) {
  return (
    <li className="rounded-lg border border-line p-2" data-testid={`gaze-check-${id}`} data-pass={pass === null ? "none" : String(pass)}>
      <p className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium">{id} · {label}</span>
        <span className={cx("rounded px-1.5 py-0.5 text-[0.6875rem]", pass === null ? "bg-sunken text-muted" : pass ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn")}>
          {pass === null ? "not enough data" : pass ? "as expected" : "not reliable"}
        </span>
      </p>
      <p className="mt-1 font-mono text-[0.6875rem] text-ink-2 tabular-nums">{children}</p>
    </li>
  );
}

/** Results of the optional guided check the candidate ran: whether the eye measurement
 * followed the eyes separately from the head on their camera. About the measurement only. */
export function GazeCheckPanel({ checks }: { checks: Timed<GazeCheck>[] }) {
  const last = checks.length ? checks[checks.length - 1] : null;
  const r = last?.d;
  return (
    <Panel
      title="Gaze tracking check"
      kicker={last ? <span className="text-[0.6875rem] text-muted">at {clock(last.t)}{checks.length > 1 ? ` · ${checks.length} runs` : ""}</span> : undefined}
      footer={
        <p className="text-[0.6875rem] leading-snug text-muted">
          An optional check the candidate ran with on-screen dots. It tests the eye measurement on
          their camera and lighting, not the candidate. Where a test is “not reliable”, read the
          eye-angle and gaze display with more caution.
        </p>
      }
    >
      {!r ? (
        <p className="text-xs text-muted">The candidate has not run the gaze tracking check. It is optional.</p>
      ) : (
        <div className="space-y-2">
          <ul className="space-y-1.5">
            <CheckRow id="A" label="Eyes only, head still" pass={r.a.pass}>
              eyes L {sgn(r.a.left)} R {sgn(r.a.right)} U {sgn(r.a.up)} D {sgn(r.a.down)} · head moved ≤ {sgn(r.a.head_max)}
            </CheckRow>
            <CheckRow id="B" label="Eyes on a dot, head turns" pass={r.b.pass}>
              eye/head slope {r.b.yaw_slope?.toFixed(2) ?? "—"} (ideal −1, r {r.b.yaw_r?.toFixed(2) ?? "—"}, head range {sgn(r.b.head_yaw_range)}) · nod {r.b.pitch_slope?.toFixed(2) ?? "—"}
            </CheckRow>
            <CheckRow id="C" label="Head and eyes opposite" pass={r.c.pass}>
              head {sgn(r.c.c1_head_yaw)} eyes {sgn(r.c.c1_eye_yaw)} · head {sgn(r.c.c2_head_yaw)} eyes {sgn(r.c.c2_eye_yaw)}
            </CheckRow>
            <CheckRow id="D" label="Blinks shown as unavailable" pass={r.d.pass}>
              {r.d.episodes} closures · {Math.round(r.d.unavailable_share * 100)}% of {r.d.frames} frames unavailable
            </CheckRow>
          </ul>
          <p className="text-xs text-ink-2" data-testid="gaze-check-gain">
            {r.gain_yaw !== null || r.gain_pitch !== null
              ? `Eye-angle scale corrected from then on: ×${(r.gain_yaw ?? 1).toFixed(2)} horizontal, ×${(r.gain_pitch ?? 1).toFixed(2)} vertical.`
              : "No eye-angle correction applied (B gave no reliable estimate)."}{" "}
            <span className="text-muted">{r.samples} frames.</span>
          </p>
        </div>
      )}
    </Panel>
  );
}
