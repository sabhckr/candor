"use client";

/** What examiners see and hear when a candidate is warned or leaves: one line per warning,
 * with the candidate's name, newest first. */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Badge, cx, formatClock } from "@/components/ui";
import type { SittingRow } from "@/lib/api";
import { mergeAlerts, isStrict, type Alert } from "@/lib/exam/alerts";

function ping(ctx: AudioContext) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  gain.gain.value = 0.12;
  osc.frequency.value = 880;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.2);
}

export function AlertFeed({ rows, onOpen }: { rows: SittingRow[]; onOpen?: (sessionId: string) => void }) {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [sound, setSound] = useState(true);
  const audio = useRef<AudioContext | null>(null);
  const newest = useRef<number | null>(null);
  const [fresh, setFresh] = useState<Alert | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- folds pushed rows into a longer list
    setAlerts((prev) => mergeAlerts(prev, rows));
    const latest = mergeAlerts([], rows)[0];
    // What was already there when the page opened is listed without a sound.
    if (newest.current !== null && latest && latest.id > newest.current) {
      setFresh(latest);
      if (sound && isStrict(latest)) {
        audio.current ??= new AudioContext();
        void audio.current.resume().then(() => audio.current && ping(audio.current)).catch(() => undefined);
      }
    }
    if (rows.length > 0) newest.current = Math.max(newest.current ?? 0, latest?.id ?? 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a change of the sound switch is not a new alert
  }, [rows]);
  useEffect(() => {
    if (!fresh) return;
    const t = setTimeout(() => setFresh(null), 10_000);
    return () => clearTimeout(t);
  }, [fresh]);
  useEffect(() => () => void audio.current?.close(), []);

  return (
    <section aria-labelledby="alerts-title" className="card p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="alerts-title" className="font-display text-xl">Warnings, live</h2>
        <Badge tone={alerts.length > 0 ? "warn" : "neutral"}>{alerts.length}</Badge>
        <label className="ml-auto flex items-center gap-1.5 text-sm text-ink-2">
          <input type="checkbox" className="accent-[var(--color-accent)]" checked={sound} onChange={(e) => setSound(e.target.checked)} />
          Sound for strict warnings
        </label>
      </div>
      {alerts.length === 0 ? (
        <p className="mt-2 text-sm text-muted">No warnings yet. When a candidate is warned or leaves the exam, it shows here at once.</p>
      ) : (
        <ol className="mt-2 max-h-56 divide-y divide-line overflow-y-auto text-sm">
          {alerts.map((a) => (
            <li key={a.id} className={cx("flex items-start gap-3 py-1.5", isStrict(a) && "font-semibold")}>
              <time className="w-24 shrink-0 text-muted tabular" dateTime={a.at}>{formatClock(a.at)}</time>
              <span className={cx("mt-1.5 size-2 shrink-0 rounded-full", isStrict(a) ? "bg-danger" : "bg-warn")} aria-hidden="true" />
              {onOpen ? (
                <button type="button" className="text-left text-accent hover:underline" onClick={() => onOpen(a.session_id)}>{a.name}</button>
              ) : (
                <span>{a.name}</span>
              )}
              <span className="text-ink-2">{a.label}</span>
            </li>
          ))}
        </ol>
      )}
      {/* On the page body: inside the animated page it would scroll away with it. */}
      {fresh && createPortal(
        <div role="alert" className={cx("pop-in fixed right-5 top-5 z-50 max-w-sm rounded-xl p-4 text-sm text-white shadow-lg", isStrict(fresh) ? "bg-danger" : "bg-warn")}>
          <p className="text-base font-bold">{fresh.name}</p>
          <p>{fresh.label}</p>
        </div>,
        document.body,
      )}
    </section>
  );
}
