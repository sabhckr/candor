"use client";

/** The exam recording with the times to look at marked on its time bar. Out of view or out of
 * the exam for more than five seconds is bold red; shorter ones, looks away and talking are
 * lighter. Click a mark or a line to jump there. */

import { useRef, useState } from "react";
import { Badge, cx, formatClock } from "@/components/ui";
import type { ExamReport } from "@/lib/api";
import { segments, type Period, type Segment } from "@/lib/exam/review";

const clock = formatClock;
const MARK = { absent: "bg-danger", left: "bg-danger", look: "bg-warn", talk: "bg-accent" } as const;
const length = (s: number) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);
const describe = (s: Segment) => `${s.label}, ${clock(s.start)}, for ${length(s.seconds)}`;

function TimeBar({ marks, at, onSeek }: { marks: Segment[]; at: number | null; onSeek?: (s: number) => void }) {
  return (
    <div className="relative h-10 overflow-hidden rounded-lg bg-sunken" role="group" aria-label="Times to look at">
      {[...marks].sort((a, b) => Number(a.strong) - Number(b.strong)).map((m) => (
        <button
          key={`${m.group}-${m.start}`}
          type="button"
          disabled={!onSeek}
          title={describe(m)}
          aria-label={describe(m)}
          onClick={() => onSeek?.(m.seekS)}
          className={cx("absolute min-w-[3px]", MARK[m.group], m.strong ? "inset-y-0 z-10 ring-2 ring-danger" : "inset-y-3 opacity-50")}
          style={{ left: `${m.left}%`, width: `${m.width}%` }}
        />
      ))}
      {at !== null && <span aria-hidden="true" className="absolute inset-y-0 z-20 w-0.5 bg-ink" style={{ left: `${at}%` }} />}
    </div>
  );
}

function Marks({ marks, onSeek }: { marks: Segment[]; onSeek?: (s: number) => void }) {
  if (marks.length === 0) return <p className="text-sm text-muted">Nothing marked: in view and in the exam throughout.</p>;
  return (
    <ol className="divide-y divide-line text-sm">
      {marks.map((m) => (
        <li key={`${m.group}-${m.start}`} className={cx("flex flex-wrap items-center gap-3 px-2 py-1.5", m.strong && "border-l-4 border-danger bg-danger-soft font-bold")}>
          <time className="w-24 shrink-0 tabular" dateTime={m.start}>{clock(m.start)}</time>
          <span>{m.label}</span>
          <span className="tabular">{length(m.seconds)}</span>
          {onSeek && <button type="button" className="ml-auto font-medium text-accent hover:underline" onClick={() => onSeek(m.seekS)}>Play from here</button>}
        </li>
      ))}
    </ol>
  );
}

function Player({ rec, periods }: { rec: NonNullable<ExamReport["recordings"]>[number]; periods: Period[] }) {
  const video = useRef<HTMLVideoElement>(null);
  const [at, setAt] = useState(0);
  const start = new Date(rec.started_at).getTime();
  const ms = rec.duration_ms ?? 0;
  const marks = segments(periods, { start, end: start + ms });
  const seek = (s: number) => {
    const v = video.current;
    if (!v) return;
    v.currentTime = s;
    void v.play().catch(() => undefined);
  };
  return (
    <div className="card space-y-3 p-4">
      <p className="text-sm text-ink-2">Recorded from {clock(rec.started_at)}, {length(Math.round(ms / 1000))}</p>
      <video ref={video} controls preload="metadata" playsInline src={`/api/exam-recordings/${rec.id}/media`} className="aspect-video w-full max-w-3xl rounded-lg bg-ink" aria-label="Exam recording" onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)} />
      <TimeBar marks={marks} at={ms > 0 ? Math.min(100, (at * 100_000) / ms) : null} onSeek={seek} />
      <Marks marks={marks} onSeek={seek} />
    </div>
  );
}

export function RecordingReview({ rep }: { rep: ExamReport }) {
  const recordings = rep.recordings ?? [];
  const periods = rep.periods ?? [];
  const row = rep.row;
  const strong = periods.filter((p) => p.strong).length;
  if (!row.started_at || (recordings.length === 0 && periods.length === 0)) return null;
  const ready = recordings.filter((r) => r.status === "ready");
  const waiting = recordings.filter((r) => r.status === "recording" || r.status === "finalising").length;
  const failed = recordings.filter((r) => r.status === "failed").length;
  const last = periods.reduce((t, p) => Math.max(t, new Date(p.end).getTime()), 0);
  const whole = { start: new Date(row.started_at).getTime(), end: row.ended_at ? new Date(row.ended_at).getTime() : last };
  return (
    <section aria-labelledby="rec-title" className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="rec-title" className="font-display text-2xl">{recordings.length > 0 ? "Recording and times to look at" : "Times to look at"}</h2>
        {strong > 0 && <Badge tone="danger">{strong} out of view or left, over 5 s</Badge>}
      </div>
      <p className="text-sm text-ink-2">
        Bold red: not visible or out of the exam for more than 5 seconds. Lighter: shorter ones, looking away
        and talking. Times are approximate and are a reason to look, never proof.
        {recordings.length > 0 && ` Recordings are encrypted, deleted after ${rep.recording_retention_days} days, and opening one is written to the audit log.`}
      </p>
      {ready.map((r) => <Player key={r.id} rec={r} periods={periods} />)}
      {ready.length === 0 && (
        <div className="card space-y-3 p-4">
          <TimeBar marks={segments(periods, whole)} at={null} />
          <Marks marks={segments(periods, whole)} />
        </div>
      )}
      {waiting > 0 && <p role="status" className="text-sm text-muted">{waiting === 1 ? "A recording is" : `${waiting} recordings are`} still being taken or prepared. If the candidate&apos;s page closed, it is ready about 10 minutes after the exam ends.</p>}
      {failed > 0 && <p role="status" className="text-sm text-danger">{failed === 1 ? "One recording" : `${failed} recordings`} could not be prepared.</p>}
    </section>
  );
}
