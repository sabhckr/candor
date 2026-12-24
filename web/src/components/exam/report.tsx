"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { RecordingReview } from "@/components/exam/review-recording";
import { Badge, Button, cx, ErrorText, formatWhen } from "@/components/ui";
import { api, type ExamReport } from "@/lib/api";
import { duringStrong } from "@/lib/exam/review";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

interface Result {
  correct: number; wrong: number; unanswered: number; marks: number; minus_marks: number;
  total_marks: number; percent: number; above_pass_mark: boolean; pass_label: string;
  awaiting_marking: number; written_total_marks: number;
  per_topic: { topic: string; correct: number; wrong: number; unanswered: number; marks: number; total: number; percent: number }[];
  timing: { average_open_ms: number | null; longest: { position: number; open_ms: number } | null; finished_early_ms: number | null; answers_changed: number };
}
const DECISIONS = [["", "Waiting for HR"], ["advance", "Advance"], ["hold", "On hold"], ["not_advance", "Do not advance"]] as const;
const IDENTITY = [["matches", "Matches"], ["does_not_match", "Does not match"], ["unclear", "Unclear"]] as const;

function dur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "–";
  const s = Math.round(Math.abs(ms) / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}
const clock = (iso: string) => formatWhen(iso, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function SittingReport() {
  const session = useStaffSession();
  const { sid } = useParams<{ sid: string }>();
  const [rep, setRep] = useState<ExamReport | null>(null);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState("");
  const [decision, setDecision] = useState("");
  const [idNote, setIdNote] = useState("");
  const [saved, setSaved] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const allowed = canManageHiring(session);

  const take = useCallback((r: ExamReport) => {
    setRep(r);
    setNotes(r.notes);
    setDecision(r.decision ?? "");
    setIdNote(r.identity_note);
  }, []);

  useEffect(() => {
    if (allowed) api<ExamReport>(`/api/exam-sittings/${sid}`).then(take).catch((e: Error) => setError(e.message));
  }, [allowed, sid, take]);

  if (!allowed) return <p className="text-sm text-muted">Exam reports are available to HR and admins.</p>;
  if (!rep) return error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted">Loading…</p>;

  const r = rep.row;
  const res = rep.result as unknown as Result | null;
  const written = rep.questions.filter((q) => q.kind === "written");
  const choice = rep.questions.filter((q) => q.kind !== "written");
  const events = showAll ? rep.events : rep.events.filter((e) => !["answer_selected", "answer_changed", "answer_cleared", "question_opened", "first_interaction"].includes(e.type));

  async function saveReview(e: FormEvent) {
    e.preventDefault();
    setError("");
    setSaved("");
    try {
      take(await api<ExamReport>(`/api/exam-sittings/${sid}/review`, { method: "PUT", body: { notes, decision: decision || null } }));
      setSaved("Saved.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save"); }
  }

  async function reviewIdentity(result: string) {
    setError("");
    try {
      take(await api<ExamReport>(`/api/exam-sittings/${sid}/identity-review`, { method: "POST", body: { result, note: idNote } }));
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save"); }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <Link href={`/dashboard/exams/${rep.exam_id}/board`} className="text-sm text-ink-2 hover:underline">← {rep.exam_title}</Link>
          <h1 className="mt-2 font-display text-4xl">{r.candidate_name}</h1>
          <p className="mt-1 text-sm text-ink-2">
            {r.candidate_email} · {rep.job_title} · session {r.code}
            <span className="ml-2 text-xs text-muted">candidate {r.candidate_id} · exam {rep.exam_id} · sitting {r.session_id}</span>
          </p>
          <p className="mt-2 flex flex-wrap gap-2"><Badge>{r.chip_label}</Badge><Badge tone="neutral">Decision: {rep.decision_label}</Badge></p>
        </div>
        <div className="flex gap-2">
          {(["pdf", "xlsx"] as const).map((f) => (
            <a key={f} href={`/api/exam-sittings/${sid}/export.${f}`} className="rounded-[10px] border border-line-strong bg-surface px-4 py-2 text-sm font-medium hover:bg-sunken">
              Download {f === "pdf" ? "PDF" : "Excel"}
            </a>
          ))}
        </div>
      </div>
      <ErrorText>{error}</ErrorText>

      {res ? (
        <section aria-labelledby="res-title" className="card grid gap-6 p-6 md:grid-cols-3">
          <div>
            <h2 id="res-title" className="eyebrow">Overall result</h2>
            <p className="mt-2 font-display text-5xl">{res.percent}%</p>
            <p className="text-sm text-ink-2">{res.marks} of {res.total_marks} marks{res.minus_marks > 0 ? ` (${res.minus_marks} taken off for wrong answers)` : ""}</p>
            <p className="mt-2"><Badge tone={res.above_pass_mark ? "ok" : res.awaiting_marking > 0 ? "warn" : "neutral"}>{res.pass_label} ({rep.pass_mark_percent}%)</Badge></p>
            {res.awaiting_marking > 0 && (
              <p className="mt-2 text-sm text-warn">
                {res.awaiting_marking} written {res.awaiting_marking === 1 ? "answer has" : "answers have"} not been
                marked yet, so this total covers the rest of the paper only.
              </p>
            )}
            <p className="mt-2 text-xs text-muted">The pass mark is a label. It decides nothing.</p>
            <dl className="mt-4 grid grid-cols-3 gap-2 text-center text-sm">
              {([["Correct", res.correct], ["Wrong", res.wrong], ["Unanswered", res.unanswered]] as const).map(([k, v]) => (
                <div key={k} className="rounded-lg bg-sunken/60 py-2"><dt className="text-xs text-muted">{k}</dt><dd className="text-lg font-semibold tabular">{v}</dd></div>
              ))}
            </dl>
          </div>
          <div>
            <h2 className="eyebrow">Results by topic</h2>
            <ul className="mt-3 space-y-2">
              {res.per_topic.map((t) => (
                <li key={t.topic} className="grid grid-cols-[6.5rem_1fr_3rem] items-center gap-2 text-sm">
                  <span className="truncate" title={t.topic}>{t.topic}</span>
                  <span className="h-3 overflow-hidden rounded-full bg-line" role="img" aria-label={`${t.topic}: ${t.percent}%, ${t.marks} of ${t.total} marks`}>
                    <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(100, Math.max(0, t.percent))}%` }} />
                  </span>
                  <span className="text-right font-medium tabular">{t.percent}%</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2 className="eyebrow">Timing</h2>
            <dl className="mt-3 space-y-1.5 text-sm">
              <div className="flex justify-between gap-3"><dt className="text-ink-2">Average time a question was open</dt><dd className="font-medium">{dur(res.timing.average_open_ms)}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-ink-2">Longest open{res.timing.longest ? ` (question ${res.timing.longest.position + 1})` : ""}</dt><dd className="font-medium">{dur(res.timing.longest?.open_ms)}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-ink-2">Answers changed</dt><dd className="font-medium">{res.timing.answers_changed}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-ink-2">Finished</dt><dd className="font-medium">{res.timing.finished_early_ms === null ? "–" : `${dur(res.timing.finished_early_ms)} ${res.timing.finished_early_ms >= 0 ? "early" : "late"}`}</dd></div>
            </dl>
            <p className="mt-2 text-xs text-muted">Time is how long a question was open on screen. Nobody can measure how long someone thought.</p>
          </div>
        </section>
      ) : (
        <div className="card p-6 text-sm text-muted">This sitting has not been marked yet. It is marked the moment it is submitted or its time runs out.</div>
      )}

      <RecordingReview rep={rep} />

      <section aria-labelledby="tl-title" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="tl-title" className="font-display text-2xl">Activity timeline</h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="accent-[var(--color-accent)]" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
            Show answers and question opens too
          </label>
        </div>
        <p className="text-sm text-ink-2">
          Each line says what happened and for how long. It is a reason to look, never proof: ordinary
          reasons include a notification, a system dialog, an accidental key press or an unstable connection.
        </p>
        <ol className="card divide-y divide-line">
          {events.map((e) => (
            <li key={e.id} className={cx("flex gap-3 px-4 py-2 text-sm", duringStrong(e.at, rep.periods ?? []) && "border-l-4 border-danger bg-danger-soft font-bold")}>
              <time className="w-24 shrink-0 text-muted tabular" dateTime={e.at}>{clock(e.at)}</time>
              <span className={cx(e.notable && "font-medium")}>{e.label}</span>
              {e.notable && <span className="ml-auto"><Badge tone="warn">worth a look</Badge></span>}
            </li>
          ))}
          {events.length === 0 && <li className="px-4 py-3 text-sm text-muted">Nothing recorded yet.</li>}
        </ol>
      </section>

      <section aria-labelledby="ev-title" className="space-y-3">
        <h2 id="ev-title" className="font-display text-2xl">Camera evidence and identity</h2>
        <p className="text-sm text-ink-2">
          Snapshots and the identity photo are encrypted and deleted {rep.evidence_retention_days} days after
          they were taken. Opening one is recorded in the audit log.
        </p>
        {rep.evidence.length === 0 ? (
          <p className="card p-4 text-sm text-muted">No images are held for this sitting (none were taken, or they have been deleted).</p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {rep.evidence.map((e) => (
              <li key={e.id} className="card overflow-hidden text-sm">
                {open.has(e.id) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={`/api/exam-evidence/${e.id}`} alt={e.kind === "id_photo" ? "Identity photo" : `Snapshot taken ${clock(e.captured_at)}`} className="w-full" />
                ) : (
                  <button type="button" className="grid aspect-video w-full place-items-center bg-sunken text-ink-2 hover:bg-line" onClick={() => setOpen((s) => new Set(s).add(e.id))}>
                    View {e.kind === "id_photo" ? "identity photo" : "snapshot"}
                  </button>
                )}
                <p className="px-3 py-2 text-xs text-muted">{e.kind === "id_photo" ? "Identity photo" : "Snapshot"} · {clock(e.captured_at)}</p>
              </li>
            ))}
          </ul>
        )}
        {r.identity !== "not_used" && (
          <div className="card space-y-3 p-5">
            <p className="font-medium">Identity check: {r.identity_result ? r.identity_result.replaceAll("_", " ") : "not reviewed yet"}</p>
            <p className="text-sm text-ink-2">Compare the identity photo with the candidate yourself. Candor does no face matching.</p>
            <input aria-label="Note on the identity check" className="field" placeholder="Optional note" maxLength={2000} value={idNote} onChange={(e) => setIdNote(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              {IDENTITY.map(([key, label]) => <Button key={key} variant={r.identity_result === key ? "primary" : "secondary"} onClick={() => void reviewIdentity(key)}>{label}</Button>)}
            </div>
          </div>
        )}
        {rep.exceptions.length > 0 && (
          <div className="card p-5 text-sm">
            <p className="font-medium">Exceptions allowed by the hiring team</p>
            <ul className="mt-2 space-y-1 text-ink-2">
              {rep.exceptions.map((x, i) => <li key={i}>• {String(x.check).replaceAll("_", " ")}: {String(x.reason)}</li>)}
            </ul>
          </div>
        )}
      </section>

      {written.length > 0 && (
        <section aria-labelledby="written-title" className="space-y-3">
          <h2 id="written-title" className="font-display text-2xl">Written answers</h2>
          <p className="text-sm text-ink-2">
            Candor cannot mark a written answer. A person reads each one and awards its marks; until
            every one is marked the result above is incomplete.
          </p>
          <ol className="space-y-2">
            {written.map((q) => (
              <WrittenAnswer key={q.position} q={q} sid={sid} canMark={canManageHiring(session)} onMarked={setRep} />
            ))}
          </ol>
        </section>
      )}

      {choice.length > 0 && (
        <section aria-labelledby="ans-title" className="space-y-3">
          <h2 id="ans-title" className="font-display text-2xl">Answers, as this candidate saw them</h2>
          <ol className="space-y-2">
            {choice.map((q) => (
              <li key={q.position} className="card p-4 text-sm">
                <p className="text-xs text-muted">Question {q.position + 1} · {q.topic} · {q.marks} marks · open {dur(q.open_ms)}{q.changes > 0 ? ` · answer changed ${q.changes}×` : ""}</p>
                <p className="mt-1 whitespace-pre-wrap font-medium">{q.stem}</p>
                <ul className="mt-2 grid gap-1 sm:grid-cols-2">
                  {q.options.map((o, i) => (
                    <li key={i} className={cx(i === q.correct ? "text-ok" : i === q.chosen ? "text-danger" : "text-ink-2")}>
                      {i === q.chosen ? "● " : "○ "}{o}
                      {i === q.correct && <span className="ml-1 text-xs">(correct)</span>}
                      {i === q.chosen && <span className="ml-1 text-xs">(chosen)</span>}
                    </li>
                  ))}
                </ul>
                {q.chosen === null && <p className="mt-1 text-xs text-muted">Not answered.</p>}
              </li>
            ))}
          </ol>
        </section>
      )}

      <form onSubmit={saveReview} className="card space-y-4 p-6">
        <h2 className="font-display text-2xl">HR notes and decision</h2>
        <p className="text-sm text-ink-2">Only a person sets the decision. Until someone does, it stays “Waiting for HR”.</p>
        <div>
          <label className="label" htmlFor="notes">Notes</label>
          <textarea id="notes" className="field min-h-28" maxLength={20000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="decision">Decision</label>
          <select id="decision" className="field w-auto" value={decision} onChange={(e) => setDecision(e.target.value)}>
            {DECISIONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
        {saved && <p role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">{saved}</p>}
        <Button type="submit">Save</Button>
      </form>
    </div>
  );
}


type ReportQuestion = ExamReport["questions"][number];

/** One written answer, with the mark scheme and the box a person awards marks in. Nothing
 * here suggests a mark: the server never proposes one. */
function WrittenAnswer({
  q,
  sid,
  canMark,
  onMarked,
}: {
  q: ReportQuestion;
  sid: string;
  canMark: boolean;
  onMarked: (r: ExamReport) => void;
}) {
  const [marks, setMarks] = useState(q.awarded_marks === null ? "" : String(q.awarded_marks));
  const [note, setNote] = useState(q.mark_note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api<ExamReport>(`/api/exam-sittings/${sid}/answer-mark`, {
        method: "POST",
        body: { position: q.position, awarded_marks: Number(marks), note },
      });
      onMarked(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save these marks");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="card p-4 text-sm">
      <p className="text-xs text-muted">
        Question {q.position + 1} · {q.topic} · {q.marks} marks · open {dur(q.open_ms)}
        {q.changes > 0 ? ` · answer changed ${q.changes}×` : ""}
      </p>
      <p className="mt-1 whitespace-pre-wrap font-medium">{q.stem}</p>
      {q.written_answer ? (
        <blockquote className="mt-3 whitespace-pre-wrap rounded-lg bg-sunken/60 p-3">{q.written_answer}</blockquote>
      ) : (
        <p className="mt-3 text-muted">Nothing was written.</p>
      )}
      {q.guidance && (
        <details className="mt-3">
          <summary className="cursor-pointer text-ink-2">Mark scheme</summary>
          <p className="mt-2 whitespace-pre-wrap text-ink-2">{q.guidance}</p>
        </details>
      )}
      <p className="mt-3">
        {q.awarded_marks === null ? (
          <Badge tone="warn">Not marked yet</Badge>
        ) : (
          <Badge tone="ok">
            {q.awarded_marks} of {q.marks} marks{q.marked_by ? ` · ${q.marked_by}` : ""}
            {q.marked_at ? ` · ${clock(q.marked_at)}` : ""}
          </Badge>
        )}
      </p>
      {canMark && (
        <form onSubmit={save} className="mt-3 grid gap-3 border-t border-line pt-3 sm:grid-cols-[8rem_1fr_auto] sm:items-end">
          <div>
            <label className="label" htmlFor={`marks-${q.position}`}>Marks awarded</label>
            <input
              id={`marks-${q.position}`}
              className="field"
              type="number"
              min={0}
              max={q.marks}
              step="0.5"
              required
              value={marks}
              onChange={(e) => setMarks(e.target.value)}
            />
          </div>
          <div>
            <label className="label" htmlFor={`note-${q.position}`}>Note <span className="font-normal text-muted">(optional)</span></label>
            <input
              id={`note-${q.position}`}
              className="field"
              maxLength={2000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What the answer covered"
            />
          </div>
          <Button type="submit" busy={busy}>{q.awarded_marks === null ? "Save marks" : "Update marks"}</Button>
          <div className="sm:col-span-3"><ErrorText>{error}</ErrorText></div>
        </form>
      )}
    </li>
  );
}
