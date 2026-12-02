"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";
import { CHECK_STEPS, type CheckStep, type GazeCheckResult } from "@/lib/live/gaze-check";

/** Controls the overlay needs from the candidate's room. */
export interface GazeCheckControls {
  start: () => void;
  step: (id: string | null) => void;
  finish: () => void;
  cancel: () => void;
}

/** Time between steps, while the next instruction is shown and nothing is scored. */
const READY_MS = 1600;
const TOTAL_S = Math.round(CHECK_STEPS.reduce((a, s) => a + s.durationMs + READY_MS, 0) / 1000);

type Phase = { kind: "intro" } | { kind: "step"; i: number; ready: boolean } | { kind: "done" };

const HINT: Record<NonNullable<CheckStep["headHint"]>, string> = {
  "turn-left": "← turn your head to your left",
  "turn-right": "turn your head to your right →",
  "turn-both": "← slowly left and right →",
  nod: "↑ slowly up and down ↓",
};

/** Optional guided check of the gaze measurement: about a minute of dots and one
 * instruction at a time. It tests whether the eye angle follows the eyes separately from
 * the head on this camera, and corrects the eye angle's scale if it reads too small or too
 * large. It checks the measurement, not the person. */
export function GazeCheckOverlay({
  room,
  state,
  onClose,
}: {
  room: GazeCheckControls;
  state: { state: string; result: GazeCheckResult | null };
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "intro" });
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  const running = phase.kind === "step";
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (running) room.cancel();
      close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [room, running]);

  useEffect(
    () => () => {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    },
    [],
  );

  useEffect(() => {
    if (phase.kind !== "step") return;
    const st = CHECK_STEPS[phase.i];
    if (phase.ready) {
      room.step(null);
      const t = window.setTimeout(() => setPhase({ kind: "step", i: phase.i, ready: false }), READY_MS);
      return () => clearTimeout(t);
    }
    room.step(st.id);
    const t = window.setTimeout(() => {
      if (phase.i + 1 < CHECK_STEPS.length) setPhase({ kind: "step", i: phase.i + 1, ready: true });
      else {
        room.step(null);
        room.finish();
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
        setPhase({ kind: "done" });
      }
    }, st.durationMs);
    return () => clearTimeout(t);
  }, [phase, room]);

  function begin() {
    room.start();
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
    setPhase({ kind: "step", i: 0, ready: true });
  }

  if (phase.kind === "step") {
    const st = CHECK_STEPS[phase.i];
    const [x, y] = st.target;
    return (
      <div role="dialog" aria-modal="true" aria-label="Gaze tracking check" className="fixed inset-0 z-50 bg-ink text-paper" data-testid="gaze-check" data-step={st.id} data-ready={phase.ready}>
        <span className="absolute size-10 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-paper/60" style={{ left: `${x * 100}%`, top: `${y * 100}%` }} aria-hidden="true" />
        <span
          className={phase.ready ? "absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-paper/60" : "absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#e0533f]"}
          style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
          aria-hidden="true"
        />
        <div className="absolute left-1/2 top-[30%] w-[min(36rem,90vw)] -translate-x-1/2 text-center">
          <p className="text-xs uppercase tracking-wide text-paper/60">
            {phase.ready ? "Next" : "Now"} · step {phase.i + 1} of {CHECK_STEPS.length}
          </p>
          <p className="mt-2 text-xl" aria-live="assertive">{st.prompt}</p>
          {st.headHint && <p className="mt-2 font-display text-2xl text-paper/80" aria-hidden="true">{HINT[st.headHint]}</p>}
        </div>
        <div className="absolute bottom-4 left-1/2 w-64 -translate-x-1/2 text-center text-xs text-paper/60">
          <div className="mb-2 h-1 overflow-hidden rounded bg-paper/20" aria-hidden="true">
            <div className="h-full bg-paper/70" style={{ width: `${((phase.i + (phase.ready ? 0 : 0.5)) / CHECK_STEPS.length) * 100}%` }} />
          </div>
          Esc to stop
        </div>
      </div>
    );
  }

  if (phase.kind === "done") {
    return (
      <div role="dialog" aria-modal="true" aria-labelledby="gc-title" className="fixed inset-0 z-50 overflow-y-auto bg-ink text-paper">
        <div className="mx-auto flex min-h-full max-w-lg flex-col justify-center gap-4 p-6">
          <h2 id="gc-title" className="font-display text-3xl">Gaze tracking check</h2>
          {state.state === "scoring" || state.state === "running" ? (
            <p role="status">Working out the results…</p>
          ) : state.state === "failed" || !state.result ? (
            <p role="status">The check couldn’t be scored (the tracker stopped). Nothing changed.</p>
          ) : (
            <CheckSummary r={state.result} />
          )}
          <p className="text-sm text-paper/70">
            This checked the measurement on your camera, not you. Your interviewers see these
            numbers so they know how far to trust the gaze display.
          </p>
          <div>
            <Button onClick={() => close.current()}>Done</Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="gc-title" className="fixed inset-0 z-50 bg-ink text-paper">
      <div className="mx-auto flex h-full max-w-lg flex-col justify-center gap-4 p-6">
        <h2 id="gc-title" className="font-display text-3xl">Check gaze tracking</h2>
        <p className="text-paper/80">
          A dot and one instruction at a time: move only your eyes, keep your eyes on a dot while
          turning your head, and blink. It takes about {TOTAL_S} seconds.
        </p>
        <p className="text-sm text-paper/70">
          This is optional. It checks whether the eye measurement follows your eyes separately
          from your head on this camera, and adjusts its scale if it reads too small. Only the
          resulting numbers are shared with your interviewers; the video frames stay on your
          device. If you have calibrated before, you may need to calibrate again afterwards.
        </p>
        <div className="flex gap-3">
          <Button onClick={begin}>Start</Button>
          <Button variant="secondary" onClick={() => close.current()}>Not now</Button>
        </div>
      </div>
    </div>
  );
}

const verdict = (p: boolean | null) => (p === null ? "not enough data" : p ? "measured as expected" : "not measured reliably");
const deg = (v: number | null) => (v === null ? "–" : `${v > 0 ? "+" : ""}${v.toFixed(1)}°`);

function CheckSummary({ r }: { r: GazeCheckResult }) {
  const rows: [string, boolean | null, string][] = [
    ["Eyes moving, head still", r.a.pass, `left ${deg(r.a.left)}, right ${deg(r.a.right)}, up ${deg(r.a.up)}, down ${deg(r.a.down)}`],
    ["Head moving, eyes on the dot", r.b.pass, r.b.yaw_slope === null ? "–" : `eye follows head at ${r.b.yaw_slope.toFixed(2)} (ideal −1)`],
    ["Head and eyes in opposite directions", r.c.pass, `head ${deg(r.c.c1_head_yaw)} / eyes ${deg(r.c.c1_eye_yaw)}; head ${deg(r.c.c2_head_yaw)} / eyes ${deg(r.c.c2_eye_yaw)}`],
    ["Blinks", r.d.pass, `${r.d.episodes} blink${r.d.episodes === 1 ? "" : "s"} shown as “gaze unavailable”`],
  ];
  return (
    <>
      <ul className="space-y-2" data-testid="gaze-check-summary">
        {rows.map(([label, pass, detail]) => (
          <li key={label} className="rounded border border-paper/20 p-3">
            <p className="font-medium">{label}: {verdict(pass)}</p>
            <p className="text-sm text-paper/70">{detail}</p>
          </li>
        ))}
      </ul>
      <p className="text-sm" role="status">
        {r.gain_yaw !== null || r.gain_pitch !== null
          ? `The eye measurement’s scale was adjusted for this camera (×${(r.gain_yaw ?? 1).toFixed(2)} side to side${r.gain_pitch !== null ? `, ×${r.gain_pitch.toFixed(2)} up and down` : ""}).`
          : "No adjustment was made to the eye measurement."}
      </p>
    </>
  );
}
