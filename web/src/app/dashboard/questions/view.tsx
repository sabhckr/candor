"use client";

import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from "react";
import { Badge, Button, ErrorText } from "@/components/ui";
import { api, type Difficulty, type Question, type QuestionImport, type QuestionIn, type QuestionKind } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

const DIFFICULTIES: Difficulty[] = ["easy", "medium", "hard"];
const MAX_OPTIONS = 6;
const MAX_CSV_BYTES = 1_000_000;
const CSV_HEADER =
  "topic,kind,difficulty,marks,stem,option_1,option_2,option_3,option_4,option_5,option_6,correct,guidance,max_words";

export function QuestionBankPage() {
  const session = useStaffSession();
  const [questions, setQuestions] = useState<Question[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [topic, setTopic] = useState("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Question | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [done, setDone] = useState("");

  const load = useCallback(() => {
    api<Question[]>(`/api/questions?include_archived=${showArchived}`)
      .then((qs) => {
        setQuestions(qs);
        // Never keep a tick on a question that is no longer listed: what is deleted is
        // only ever what is on screen and ticked.
        setSelected((was) => new Set([...was].filter((id) => qs.some((q) => q.id === id))));
      })
      .catch((e: Error) => setError(e.message));
  }, [showArchived]);
  useEffect(load, [load]);

  const topics = useMemo(() => [...new Set((questions ?? []).map((q) => q.topic))].sort(), [questions]);
  const shown = (questions ?? []).filter((q) => !topic || q.topic === topic);

  if (!canManageHiring(session)) {
    return <p className="text-sm text-muted">The question bank is available to HR and admins.</p>;
  }

  const chosen = shown.filter((q) => selected.has(q.id));
  const allShown = shown.length > 0 && chosen.length === shown.length;

  function toggle(id: string) {
    setDone("");
    setSelected((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setDone("");
    setSelected(allShown ? new Set() : new Set(shown.map((q) => q.id)));
  }

  async function deleteSelected() {
    setError("");
    setDeleting(true);
    try {
      // `chosen`, not `selected`: a tick on a question the topic filter is hiding is not
      // on screen and is not in the count the dialog just showed, so it is not deleted.
      const r = await api<DeleteResult>("/api/questions/delete", {
        method: "POST",
        body: { ids: chosen.map((q) => q.id) },
      });
      setConfirming(false);
      const went = new Set(chosen.map((q) => q.id));
      setSelected((was) => new Set([...was].filter((id) => !went.has(id))));
      setDone(summarise(r));
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not delete");
    } finally {
      setDeleting(false);
    }
  }

  async function setArchived(q: Question, archived: boolean) {
    setError("");
    try {
      await api(`/api/questions/${q.id}/${archived ? "archive" : "restore"}`, { method: "POST" });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Written exams</p>
          <h1 className="mt-1 font-display text-4xl">Question bank</h1>
          <p className="mt-2 max-w-xl text-sm text-ink-2">
            Questions grouped by topic, reused across exams: multiple choice, marked by the
            server, and written answers, marked by a person. Editing a question adds a new
            version; exams keep the version they were built with until you update them.
          </p>
        </div>
        {!editing && !importing && (
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setImporting(true)}>Import CSV</Button>
            <Button onClick={() => setEditing("new")}>New question</Button>
          </div>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      {importing && <ImportPanel onClose={() => setImporting(false)} onImported={load} />}
      {editing && (
        <QuestionForm
          key={editing === "new" ? "new" : editing.id}
          question={editing === "new" ? null : editing}
          topics={topics}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-muted">Topic</span>
          <select className="field w-auto" value={topic} onChange={(e) => setTopic(e.target.value)}>
            <option value="">All topics</option>
            {topics.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} className="accent-[var(--color-accent)]" />
          Show archived
        </label>
        {questions && <span className="text-muted">{shown.length} {shown.length === 1 ? "question" : "questions"}</span>}
        {shown.length > 0 && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={allShown}
              ref={(el) => {
                if (el) el.indeterminate = chosen.length > 0 && !allShown;
              }}
              onChange={toggleAll}
              className="accent-[var(--color-accent)]"
            />
            Select all
          </label>
        )}
        {chosen.length > 0 && (
          <Button variant="danger" className="px-3 py-1" onClick={() => setConfirming(true)}>
            Delete {chosen.length} selected
          </Button>
        )}
      </div>
      {done && <p role="status" className="rounded-xl border border-line bg-ok-soft px-4 py-3 text-sm">{done}</p>}
      {questions === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : shown.length === 0 ? (
        <div className="card p-8 text-center text-sm text-muted">No questions yet.</div>
      ) : (
        <ul className="space-y-3">
          {shown.map((q) => (
            <li key={q.id} className={`card p-5 ${selected.has(q.id) ? "ring-2 ring-accent" : ""}`}>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={selected.has(q.id)}
                    onChange={() => toggle(q.id)}
                    className="accent-[var(--color-accent)]"
                    aria-label={`Select: ${q.stem}`}
                  />
                  <span className="sr-only">Select this question</span>
                </label>
                <Badge tone="accent">{q.topic}</Badge>
                <Badge>{q.difficulty}</Badge>
                <span className="text-muted">{q.marks} {q.marks === 1 ? "mark" : "marks"} · version {q.version}</span>
                {q.kind === "written" && <Badge>Written</Badge>}
                {q.time_limit_seconds != null && <Badge>{q.time_limit_seconds}s to answer</Badge>}
                {q.archived && <Badge tone="warn">Archived</Badge>}
                <span className="ml-auto flex gap-1">
                  {!q.archived && <Button variant="ghost" className="px-2 py-1" onClick={() => setEditing(q)}>Edit</Button>}
                  <Button variant="ghost" className="px-2 py-1" onClick={() => void setArchived(q, !q.archived)}>
                    {q.archived ? "Restore" : "Archive"}
                  </Button>
                </span>
              </div>
              <p className="mt-2 whitespace-pre-wrap font-medium">{q.stem}</p>
              <ol className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
                {q.options.map((o, i) => (
                  <li key={i} className={i === q.correct_index ? "font-medium text-ok" : "text-ink-2"}>
                    {i + 1}. {o}
                    {i === q.correct_index && <span className="ml-1 text-xs">(correct)</span>}
                  </li>
                ))}
              </ol>
            </li>
          ))}
        </ul>
      )}
      {confirming && (
        <ConfirmDelete
          count={chosen.length}
          busy={deleting}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void deleteSelected()}
        />
      )}
    </div>
  );
}

type DeleteResult = { deleted: number; archived: number };

function summarise({ deleted, archived }: DeleteResult): string {
  const parts: string[] = [];
  if (deleted) parts.push(`${deleted} ${deleted === 1 ? "question was" : "questions were"} deleted`);
  if (archived) {
    parts.push(
      `${archived} ${archived === 1 ? "was" : "were"} archived instead, because a past exam or sitting used ${archived === 1 ? "it" : "them"}`,
    );
  }
  return parts.length ? `${parts.join(", and ")}.` : "Nothing to delete.";
}

/** Deleting cannot be undone, so it is said plainly once before it happens. */
function ConfirmDelete({
  count,
  busy,
  onCancel,
  onConfirm,
}: {
  count: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="del-title" className="fade-in fixed inset-0 z-40 grid place-items-center bg-ink/70 p-5 backdrop-blur-sm">
      <div className="pop-in card w-full max-w-md space-y-4 p-7">
        <h2 id="del-title" className="font-display text-2xl">Delete {count} {count === 1 ? "question" : "questions"}?</h2>
        <p className="text-sm text-ink-2">
          A question no candidate has sat is deleted for good and cannot be brought back.
          One that an exam uses, or that a candidate was served, is archived instead, so
          past exams and reports keep the question they asked.
        </p>
        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="danger" busy={busy} autoFocus onClick={onConfirm}>Delete</Button>
        </div>
      </div>
    </div>
  );
}

function QuestionForm({
  question,
  topics,
  onSaved,
  onCancel,
}: {
  question: Question | null;
  topics: string[];
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [topic, setTopic] = useState(question?.topic ?? "");
  const [kind, setKind] = useState<QuestionKind>(question?.kind ?? "choice");
  const [difficulty, setDifficulty] = useState<Difficulty>(question?.difficulty ?? "medium");
  const [stem, setStem] = useState(question?.stem ?? "");
  const [options, setOptions] = useState<string[]>(question?.options?.length ? question.options : ["", "", "", ""]);
  const [correct, setCorrect] = useState(question?.correct_index ?? 0);
  const [guidance, setGuidance] = useState(question?.guidance ?? "");
  const [limitOn, setLimitOn] = useState(question?.max_words != null);
  const [maxWords, setMaxWords] = useState(question?.max_words ?? 300);
  const [timedOn, setTimedOn] = useState(question?.time_limit_seconds != null);
  const [seconds, setSeconds] = useState(question?.time_limit_seconds ?? 60);
  const [marks, setMarks] = useState(question?.marks ?? 1);
  const written = kind === "written";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    // Each kind sends only its own fields: the server refuses a mixture.
    const body: QuestionIn = written
      ? {
          topic,
          kind,
          difficulty,
          stem,
          marks,
          guidance,
          options: [],
          correct_index: null,
          max_words: limitOn ? maxWords : null,
          time_limit_seconds: timedOn ? seconds : null,
        }
      : {
          topic,
          kind,
          difficulty,
          stem,
          options,
          correct_index: correct,
          marks,
          guidance: "",
          time_limit_seconds: timedOn ? seconds : null,
        };
    try {
      await api(question ? `/api/questions/${question.id}` : "/api/questions", {
        method: question ? "PUT" : "POST",
        body,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
      setBusy(false);
    }
  }

  function removeOption(i: number) {
    setOptions((os) => os.filter((_, j) => j !== i));
    setCorrect((c) => (c === i ? 0 : c > i ? c - 1 : c));
  }

  return (
    <form onSubmit={submit} className="card space-y-5 p-6">
      <h2 className="font-display text-2xl">{question ? "Edit question" : "New question"}</h2>
      {question && (
        <p className="text-sm text-muted">
          Saving a change creates version {question.version + 1}. Exams already using this question keep
          version {question.version} until you update them.
        </p>
      )}
      <fieldset>
        <legend className="label">How is it answered?</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          {(["choice", "written"] as const).map((k) => (
            <label key={k} className="flex items-center gap-2">
              <input type="radio" name="q-kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="accent-[var(--color-accent)]" />
              {k === "choice" ? "By choosing an option" : "In writing"}
            </label>
          ))}
        </div>
        <p className="mt-2 text-sm text-muted">
          {written
            ? "A person marks every written answer. Candor cannot mark one, so a sitting is not finished until someone has."
            : "Candor marks these against the correct option."}
        </p>
      </fieldset>
      <div className="grid gap-4 md:grid-cols-[2fr_1fr_6rem]">
        <div>
          <label className="label" htmlFor="q-topic">Topic</label>
          <input id="q-topic" className="field" required maxLength={60} list="q-topics" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="e.g. Databases" />
          <datalist id="q-topics">{topics.map((t) => <option key={t} value={t} />)}</datalist>
        </div>
        <div>
          <label className="label" htmlFor="q-difficulty">Difficulty</label>
          <select id="q-difficulty" className="field" value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty)}>
            {DIFFICULTIES.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="q-marks">Marks</label>
          <input id="q-marks" className="field" type="number" min={1} max={100} required value={marks} onChange={(e) => setMarks(Number(e.target.value))} />
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={timedOn} onChange={(e) => setTimedOn(e.target.checked)} className="accent-[var(--color-accent)]" />
          Give this question its own time
        </label>
        {timedOn && (
          <div>
            <label className="label" htmlFor="q-seconds">Seconds to answer</label>
            <input id="q-seconds" className="field w-32" type="number" min={10} max={3600} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} />
          </div>
        )}
      </div>
      {timedOn && (
        <p className="text-sm text-muted">
          The clock starts when the candidate first opens this question and does not restart
          if they come back to it. When it runs out the question closes and the exam moves
          on. The exam&rsquo;s own time still applies on top.
        </p>
      )}
      <div>
        <label className="label" htmlFor="q-stem">Question</label>
        <textarea id="q-stem" className="field min-h-24" required maxLength={5000} value={stem} onChange={(e) => setStem(e.target.value)} />
      </div>
      {written ? (
        <div className="space-y-4">
          <div>
            <label className="label" htmlFor="q-guidance">
              Mark scheme <span className="font-normal text-muted">(for whoever marks it; never shown to the candidate)</span>
            </label>
            <textarea id="q-guidance" className="field min-h-24" maxLength={5000} value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder="What a full-mark answer covers" />
          </div>
          <div className="flex flex-wrap items-end gap-4">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={limitOn} onChange={(e) => setLimitOn(e.target.checked)} className="accent-[var(--color-accent)]" />
              Set a word limit
            </label>
            {limitOn && (
              <div>
                <label className="label" htmlFor="q-max-words">Words at most</label>
                <input id="q-max-words" className="field w-32" type="number" min={10} max={2000} value={maxWords} onChange={(e) => setMaxWords(Number(e.target.value))} />
              </div>
            )}
          </div>
        </div>
      ) : (
      <fieldset>
        <legend className="label">Options <span className="font-normal text-muted">(select the one correct option)</span></legend>
        <div className="space-y-2">
          {options.map((o, i) => (
            <div key={i} className="grid grid-cols-[auto_1fr_auto] items-center gap-2">
              <input type="radio" name="q-correct" aria-label={`Option ${i + 1} is correct`} checked={correct === i} onChange={() => setCorrect(i)} className="accent-[var(--color-accent)]" />
              <input aria-label={`Option ${i + 1}`} className="field" required maxLength={1000} value={o} onChange={(e) => setOptions((os) => os.map((x, j) => (j === i ? e.target.value : x)))} />
              <button type="button" aria-label={`Remove option ${i + 1}`} disabled={options.length <= 2} className="rounded-lg px-2 py-1 text-muted hover:bg-sunken disabled:opacity-40" onClick={() => removeOption(i)}>✕</button>
            </div>
          ))}
        </div>
        {options.length < MAX_OPTIONS && (
          <Button type="button" variant="ghost" className="mt-2" onClick={() => setOptions((os) => [...os, ""])}>+ Add option</Button>
        )}
      </fieldset>
      )}
      <ErrorText>{error}</ErrorText>
      <div className="flex gap-2">
        <Button type="submit" busy={busy}>Save question</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function ImportPanel({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [content, setContent] = useState("");
  const [preview, setPreview] = useState<QuestionImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(0);

  async function check(text: string) {
    setBusy(true);
    setError("");
    setPreview(null);
    try {
      setPreview(await api<QuestionImport>("/api/questions/import", { method: "POST", body: { content: text } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the file");
    } finally {
      setBusy(false);
    }
  }

  async function pick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setDone(0);
    if (file.size > MAX_CSV_BYTES) {
      setError("The file is larger than 1 MB. Split it into smaller files.");
      setPreview(null);
      return;
    }
    const text = await file.text();
    setContent(text);
    await check(text);
  }

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const r = await api<QuestionImport>("/api/questions/import", { method: "POST", body: { content, confirm: true } });
      setDone(r.imported);
      setPreview(null);
      setContent("");
      onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not import");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card space-y-4 p-6" aria-labelledby="import-title">
      <h2 id="import-title" className="font-display text-2xl">Import questions from CSV</h2>
      <p className="text-sm text-ink-2">
        One question per row, with these columns. <code>difficulty</code> (easy, medium or hard) and{" "}
        <code>marks</code> may be left empty; give at least two options, and in <code>correct</code> the
        number of the correct option.
      </p>
      <pre className="overflow-x-auto rounded-lg bg-sunken/60 p-3 text-xs">{CSV_HEADER}</pre>
      <div>
        <label className="label" htmlFor="csv-file">CSV file <span className="font-normal text-muted">(up to 1 MB, 500 questions)</span></label>
        <input id="csv-file" type="file" accept=".csv,text/csv" className="field" onChange={(e) => void pick(e)} />
      </div>
      <ErrorText>{error}</ErrorText>
      {busy && <p className="text-sm text-muted" aria-busy="true">Checking…</p>}
      {done > 0 && <p role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">Imported {done} {done === 1 ? "question" : "questions"}.</p>}
      {preview && (
        <>
          <p role="status" className="text-sm">
            <strong>{preview.valid}</strong> ready to import
            {preview.invalid > 0 && <>, <strong className="text-danger">{preview.invalid}</strong> with errors. Fix them in the file and choose it again; nothing is imported until every row is valid.</>}
          </p>
          <div className="max-h-96 overflow-auto rounded-lg border border-line">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-surface text-xs uppercase text-muted">
                <tr><th className="px-3 py-2">Line</th><th className="px-3 py-2">Topic</th><th className="px-3 py-2">Question</th><th className="px-3 py-2">Result</th></tr>
              </thead>
              <tbody>
                {preview.rows.map((r) => (
                  <tr key={r.row} className="border-t border-line align-top">
                    <td className="px-3 py-2 tabular">{r.row}</td>
                    <td className="px-3 py-2">{r.question?.topic ?? ""}</td>
                    <td className="px-3 py-2">{r.question?.stem ?? ""}</td>
                    <td className="px-3 py-2">
                      {r.ok ? <Badge tone="ok">Ready</Badge> : (
                        <ul className="space-y-0.5 text-danger">{r.errors.map((m, i) => <li key={i}>{m}</li>)}</ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="flex gap-2">
        {preview && preview.invalid === 0 && (
          <Button busy={busy} onClick={() => void confirm()}>Import {preview.valid} {preview.valid === 1 ? "question" : "questions"}</Button>
        )}
        <Button variant="secondary" onClick={onClose}>Close</Button>
      </div>
    </section>
  );
}
