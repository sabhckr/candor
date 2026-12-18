"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ExamTabs } from "@/components/exam/exam-tabs";
import { Badge, Button, cx, ErrorText, NotYetBuilt } from "@/components/ui";
import { api, ApiError, type Exam, type Job, type Question, type Safeguards } from "@/lib/api";
import {
  CAMERA_EVIDENCE,
  DEFAULT_SAFEGUARDS,
  fixedTotal,
  perTopicTotal,
  SAFEGUARD_SWITCHES,
  switchSafeguard,
  shortTopics,
  SNAPSHOT_INTERVALS,
  toExamIn,
  type ExamDraft,
} from "@/lib/exams";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

interface AppList {
  apps: { id: string; name: string; category: string }[];
}

const EMPTY: ExamDraft = {
  title: "",
  job_id: "",
  duration_minutes: 40,
  opens_at: "",
  closes_at: "",
  pass_mark_percent: 60,
  uniform_marks: false,
  marks_per_question: 1,
  minus_marks: false,
  negative_marks: 0.25,
  selection: "fixed",
  question_ids: [],
  per_topic: {},
  shuffle_questions: true,
  shuffle_options: true,
  safeguards: DEFAULT_SAFEGUARDS,
};

/** ISO time to the value an <input type="datetime-local"> expects, in local time. */
function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function draftFrom(e: Exam): ExamDraft {
  return {
    title: e.title,
    job_id: e.job_id,
    duration_minutes: e.duration_minutes,
    opens_at: toLocalInput(e.opens_at),
    closes_at: toLocalInput(e.closes_at),
    pass_mark_percent: e.pass_mark_percent,
    uniform_marks: e.marks_per_question !== null,
    marks_per_question: e.marks_per_question ?? 1,
    minus_marks: e.negative_marks > 0,
    negative_marks: e.negative_marks > 0 ? e.negative_marks : 0.25,
    selection: e.selection,
    question_ids: e.questions.map((q) => q.question_id),
    per_topic: { ...e.per_topic },
    shuffle_questions: e.shuffle_questions,
    shuffle_options: e.shuffle_options,
    safeguards: { ...DEFAULT_SAFEGUARDS, ...e.safeguards },
  };
}

export function ExamEditor({ existing = false }: { existing?: boolean }) {
  const session = useStaffSession();
  const router = useRouter();
  const params = useParams<{ id?: string }>();
  const id = existing ? params.id : undefined;

  const [draft, setDraft] = useState<ExamDraft | null>(existing ? null : EMPTY);
  const [exam, setExam] = useState<Exam | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [bank, setBank] = useState<Question[]>([]);
  const [apps, setApps] = useState<AppList["apps"]>([]);
  const [topicFilter, setTopicFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The exam was saved elsewhere since this page loaded it: offer to load the latest.
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const [saved, setSaved] = useState(false);

  const allowed = canManageHiring(session);

  useEffect(() => {
    if (!allowed) return;
    const fail = (e: Error) => setError(e.message);
    api<Job[]>("/api/jobs").then(setJobs).catch(fail);
    // Archived questions are included so one already in the exam still shows.
    api<Question[]>("/api/questions?include_archived=true").then(setBank).catch(fail);
    api<AppList>("/api/companion/app-list").then((l) => setApps(l.apps)).catch(fail);
    if (id) {
      api<Exam>(`/api/exams/${id}`)
        .then((e) => {
          setExam(e);
          setDraft(draftFrom(e));
        })
        .catch(fail);
    }
  }, [allowed, id]);

  // Whether a media server is set up, asked once the live room is switched on.
  const wantsRoom = Boolean(draft?.safeguards.group_room);
  const [roomAvailable, setRoomAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!wantsRoom || roomAvailable !== null) return;
    api<{ available: boolean }>("/api/exam-room/status")
      .then((r) => setRoomAvailable(r.available))
      .catch(() => undefined);
  }, [wantsRoom, roomAvailable]);
  const topics = useMemo(() => [...new Set(bank.filter((q) => !q.archived).map((q) => q.topic))].sort(), [bank]);
  const byId = useMemo(() => new Map(bank.map((q) => [q.id, q])), [bank]);
  const pinned = useMemo(() => new Map((exam?.questions ?? []).map((q) => [q.question_id, q])), [exam]);

  if (!allowed) return <p className="text-sm text-muted">Exams are available to HR and admins.</p>;
  if (!draft) return error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted">Loading…</p>;

  const d = draft;
  const set = (patch: Partial<ExamDraft>) => {
    setSaved(false);
    setDraft({ ...d, ...patch });
  };
  const setGuard = (patch: Partial<Safeguards>) => set({ safeguards: { ...d.safeguards, ...patch } });
  const archived = exam?.archived ?? false;
  const active = bank.filter((q) => !q.archived);
  const uniform = d.uniform_marks ? d.marks_per_question : null;
  const chosen = d.question_ids.map((qid) => byId.get(qid)).filter((q): q is Question => q !== undefined);
  // What the exam will score: the pinned version's marks for questions already in it.
  const chosenMarks = d.question_ids.map((qid) => ({ marks: pinned.get(qid)?.marks ?? byId.get(qid)?.marks ?? 0 }));
  const count = d.selection === "fixed" ? d.question_ids.length : Object.values(d.per_topic).reduce((a, b) => a + b, 0);
  const total = d.selection === "fixed" ? fixedTotal(chosenMarks, uniform) : perTopicTotal(active, d.per_topic, uniform);
  const short = d.selection === "per_topic" ? shortTopics(active, d.per_topic) : [];
  const outdated = (exam?.questions ?? []).filter((q) => !q.is_latest).length;
  const picker = active.filter((q) => !d.question_ids.includes(q.id) && (!topicFilter || q.topic === topicFilter));

  function move(i: number, by: number) {
    const ids = [...d.question_ids];
    const j = i + by;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    set({ question_ids: ids });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await api<Exam>(id ? `/api/exams/${id}` : "/api/exams", {
        method: id ? "PUT" : "POST",
        // When editing, say which version this page started from, so a page left open
        // with older settings cannot silently overwrite a newer save.
        body: id && exam ? { ...toExamIn(d), expected_updated_at: exam.updated_at } : toExamIn(d),
      });
      if (!id) {
        router.replace(`/dashboard/exams/${result.id}`);
        return;
      }
      setExam(result);
      setDraft(draftFrom(result));
      setSaved(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.message.startsWith("this exam was changed elsewhere")) {
        setChangedElsewhere(true);
      } else {
        setError(err instanceof Error ? err.message : "Could not save");
      }
    } finally {
      setBusy(false);
    }
  }

  async function loadLatest() {
    if (!id) return;
    setBusy(true);
    try {
      const latest = await api<Exam>(`/api/exams/${id}`);
      setExam(latest);
      setDraft(draftFrom(latest));
      setChangedElsewhere(false);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the exam");
    } finally {
      setBusy(false);
    }
  }

  async function post(path: string) {
    setBusy(true);
    setError("");
    try {
      const result = await api<Exam>(`/api/exams/${id}/${path}`, { method: "POST" });
      setExam(result);
      setDraft(draftFrom(result));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="page-in space-y-8">
      <div>
        <Link href="/dashboard/exams" className="text-sm text-ink-2 hover:underline">← Exams</Link>
        <h1 className="mt-2 font-display text-4xl">{id ? d.title || "Exam" : "New exam"}</h1>
        {archived && <p className="mt-2"><Badge tone="warn">Archived: read only</Badge></p>}
        {id && !archived && (
          <p className="mt-3">
            <Link href={`/dashboard/exams/${id}/board`} className="inline-flex items-center rounded-[10px] border border-accent bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-strong">
              Candidates and live board
            </Link>
          </p>
        )}
      </div>
      {id && <ExamTabs id={id} groupRoom={Boolean(exam?.safeguards.group_room)} />}

      <fieldset disabled={archived} className="space-y-8">
        <section className="card space-y-5 p-6">
          <h2 className="font-display text-2xl">Exam</h2>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="label" htmlFor="x-title">Title</label>
              <input id="x-title" className="field" required maxLength={200} value={d.title} onChange={(e) => set({ title: e.target.value })} />
            </div>
            <div>
              <label className="label" htmlFor="x-job">Role</label>
              <select id="x-job" className="field" required value={d.job_id} onChange={(e) => set({ job_id: e.target.value })}>
                <option value="">Choose a role…</option>
                {jobs.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="x-duration">Time limit <span className="font-normal text-muted">(minutes)</span></label>
              <input id="x-duration" className="field" type="number" min={5} max={300} required value={d.duration_minutes} onChange={(e) => set({ duration_minutes: Number(e.target.value) })} />
            </div>
            <div>
              <label className="label" htmlFor="x-pass">Pass mark <span className="font-normal text-muted">(%)</span></label>
              <input id="x-pass" className="field" type="number" min={0} max={100} required value={d.pass_mark_percent} onChange={(e) => set({ pass_mark_percent: Number(e.target.value) })} />
              <p className="mt-1 text-xs text-muted">Shown on results as “Above pass mark” or “Below pass mark”. It never decides anything.</p>
            </div>
            <div>
              <label className="label" htmlFor="x-opens">Opens <span className="font-normal text-muted">(optional)</span></label>
              <input id="x-opens" className="field" type="datetime-local" value={d.opens_at} onChange={(e) => set({ opens_at: e.target.value })} />
            </div>
            <div>
              <label className="label" htmlFor="x-closes">Closes <span className="font-normal text-muted">(optional)</span></label>
              <input id="x-closes" className="field" type="datetime-local" value={d.closes_at} onChange={(e) => set({ closes_at: e.target.value })} />
            </div>
          </div>
        </section>

        <section className="card space-y-4 p-6">
          <h2 className="font-display text-2xl">Marking</h2>
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" className="mt-1 accent-[var(--color-accent)]" checked={d.uniform_marks} onChange={(e) => set({ uniform_marks: e.target.checked })} />
            <span>
              <span className="font-medium">Same marks for every question</span>
              <span className="block text-muted">Off: each question uses the marks set in the question bank.</span>
            </span>
            {d.uniform_marks && (
              <input aria-label="Marks per question" className="field ml-auto w-24" type="number" min={1} max={100} required value={d.marks_per_question} onChange={(e) => set({ marks_per_question: Number(e.target.value) })} />
            )}
          </label>
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" className="mt-1 accent-[var(--color-accent)]" checked={d.minus_marks} onChange={(e) => set({ minus_marks: e.target.checked })} />
            <span>
              <span className="font-medium">Minus marks for wrong answers</span>
              <span className="block text-muted">Off: a wrong answer scores zero. Unanswered questions always score zero.</span>
            </span>
            {d.minus_marks && (
              <input aria-label="Marks taken off per wrong answer" className="field ml-auto w-24" type="number" min={0.05} max={100} step={0.05} required value={d.negative_marks} onChange={(e) => set({ negative_marks: Number(e.target.value) })} />
            )}
          </label>
        </section>

        <section className="card space-y-5 p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="font-display text-2xl">Questions</h2>
            <p className="text-sm text-ink-2" role="status">
              <strong>{count}</strong> {count === 1 ? "question" : "questions"} ·{" "}
              {total === null ? "total marks vary by session" : <><strong>{total}</strong> marks in total</>}
            </p>
          </div>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="How questions are chosen">
            {([
              ["fixed", "Fixed list", "Every candidate gets the same questions."],
              ["per_topic", "Draw per topic", "Each session draws a set number of questions from each topic."],
            ] as const).map(([key, label, help]) => (
              <label key={key} className={cx("flex flex-1 basis-64 cursor-pointer gap-3 rounded-xl border p-3 text-sm", d.selection === key ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50")}>
                <input type="radio" name="selection" className="mt-0.5 accent-[var(--color-accent)]" checked={d.selection === key} onChange={() => set({ selection: key })} />
                <span><span className="font-medium">{label}</span><span className="block text-muted">{help}</span></span>
              </label>
            ))}
          </div>

          {d.selection === "fixed" ? (
            <>
              {outdated > 0 && (
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-warn-soft px-4 py-3 text-sm">
                  <span>{outdated} {outdated === 1 ? "question has" : "questions have"} been edited since this exam was built. The exam still uses the earlier wording.</span>
                  <Button type="button" variant="secondary" busy={busy} onClick={() => void post("use-latest-questions")}>Use the latest versions</Button>
                </div>
              )}
              {chosen.length === 0 ? (
                <p className="text-sm text-muted">No questions chosen yet. Add them from the question bank below.</p>
              ) : (
                <ol className="divide-y divide-line rounded-xl border border-line">
                  {d.question_ids.map((qid, i) => {
                    const q = byId.get(qid);
                    const pin = pinned.get(qid);
                    if (!q) return null;
                    return (
                      <li key={qid} className="flex items-start gap-3 px-3 py-2 text-sm">
                        <span className="tabular w-6 pt-0.5 text-muted">{i + 1}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{pin?.stem ?? q.stem}</span>
                          <span className="mt-0.5 flex flex-wrap gap-1.5 text-xs text-muted">
                            <span>{q.topic}</span><span>· {uniform ?? pin?.marks ?? q.marks} marks</span>
                            {pin && !pin.is_latest && <Badge tone="warn">earlier version</Badge>}
                            {q.archived && <Badge tone="warn">archived</Badge>}
                          </span>
                        </span>
                        <button type="button" aria-label={`Move question ${i + 1} up`} disabled={i === 0} className="rounded px-1.5 text-muted hover:bg-sunken disabled:opacity-30" onClick={() => move(i, -1)}>↑</button>
                        <button type="button" aria-label={`Move question ${i + 1} down`} disabled={i === d.question_ids.length - 1} className="rounded px-1.5 text-muted hover:bg-sunken disabled:opacity-30" onClick={() => move(i, 1)}>↓</button>
                        <button type="button" aria-label={`Remove question ${i + 1}`} className="rounded px-1.5 text-muted hover:bg-sunken" onClick={() => set({ question_ids: d.question_ids.filter((x) => x !== qid) })}>✕</button>
                      </li>
                    );
                  })}
                </ol>
              )}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span className="label mb-0">Question bank</span>
                  <select aria-label="Filter the question bank by topic" className="field w-auto" value={topicFilter} onChange={(e) => setTopicFilter(e.target.value)}>
                    <option value="">All topics</option>
                    {topics.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                  {picker.length > 0 && (
                    <Button type="button" variant="ghost" onClick={() => set({ question_ids: [...d.question_ids, ...picker.map((q) => q.id)] })}>
                      Add all {picker.length} shown
                    </Button>
                  )}
                  <Link href="/dashboard/questions" className="ml-auto text-ink-2 hover:underline">Manage questions</Link>
                </div>
                {picker.length === 0 ? (
                  <p className="text-sm text-muted">{active.length === 0 ? "The question bank is empty." : "Every question shown is already in the exam."}</p>
                ) : (
                  <ul className="max-h-72 divide-y divide-line overflow-auto rounded-xl border border-line">
                    {picker.map((q) => (
                      <li key={q.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{q.stem}</span>
                          <span className="text-xs text-muted">{q.topic} · {q.difficulty} · {q.marks} marks</span>
                        </span>
                        <Button type="button" variant="secondary" className="px-3 py-1" aria-label={`Add: ${q.stem}`} onClick={() => set({ question_ids: [...d.question_ids, q.id] })}>Add</Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          ) : (
            <div className="space-y-2">
              {topics.length === 0 && <p className="text-sm text-muted">The question bank is empty.</p>}
              {topics.map((t) => {
                const have = active.filter((q) => q.topic === t).length;
                const wanted = d.per_topic[t] ?? 0;
                return (
                  <label key={t} className="grid grid-cols-[1fr_auto_6rem] items-center gap-3 text-sm">
                    <span className="font-medium">{t}</span>
                    <span className={cx("text-xs", wanted > have ? "text-danger" : "text-muted")}>{have} in the bank</span>
                    <input aria-label={`Questions to draw from ${t}`} className="field" type="number" min={0} max={have} value={wanted} onChange={(e) => set({ per_topic: { ...d.per_topic, [t]: Math.max(0, Number(e.target.value)) } })} />
                  </label>
                );
              })}
              {short.length > 0 && <ErrorText>Not enough questions in: {short.join(", ")}.</ErrorText>}
              {total === null && count > 0 && (
                <p className="text-xs text-muted">Questions in a chosen topic carry different marks, so two candidates can have different totals. Results show marks and a percentage. Set “Same marks for every question” to make totals equal.</p>
              )}
            </div>
          )}

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1 accent-[var(--color-accent)]" checked={d.shuffle_questions} onChange={(e) => set({ shuffle_questions: e.target.checked })} />
              <span><span className="font-medium">Shuffle question order</span><span className="block text-muted">A different order for each candidate.</span></span>
            </label>
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1 accent-[var(--color-accent)]" checked={d.shuffle_options} onChange={(e) => set({ shuffle_options: e.target.checked })} />
              <span><span className="font-medium">Shuffle answer order</span><span className="block text-muted">Avoid options such as “all of the above” when this is on.</span></span>
            </label>
          </div>
        </section>

        <section className="card space-y-5 p-6">
          <div>
            <h2 className="font-display text-2xl">Safeguards</h2>
            <p className="mt-1 max-w-2xl text-sm text-ink-2">
              The candidate&apos;s agreement lists exactly the safeguards switched on here, and nothing that is
              off is collected. Candidates use their own computers: these record what happened, they do
              not lock the computer, and no event is proof of anything.
            </p>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {SAFEGUARD_SWITCHES.map((s) => {
              const on = d.safeguards[s.key] ?? false;
              return (
                <label key={s.key} className={cx("flex cursor-pointer gap-3 rounded-xl border p-3 text-sm", on ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50")}>
                  <input type="checkbox" name="safeguards" value={s.key} className="mt-0.5 accent-[var(--color-accent)]" checked={on} onChange={(e) => set({ safeguards: switchSafeguard(d.safeguards, s.key, e.target.checked) })} />
                  <span><span className="font-medium">{s.label}</span><span className="block text-muted">{s.help}</span></span>
                </label>
              );
            })}
          </div>
          {d.safeguards.group_room && roomAvailable === false && (
            <p role="status" className="rounded-xl border border-line bg-warn-soft px-4 py-3 text-sm text-ink">
              <strong>No media server is set up yet.</strong> The live exam room is saved with the exam, but
              candidates cannot be invited until your administrator sets CANDOR_LIVEKIT_URL,
              CANDOR_LIVEKIT_API_KEY and CANDOR_LIVEKIT_API_SECRET.
            </p>
          )}
          {(d.safeguards.helper || d.safeguards.camera_evidence === "video") && (
            <NotYetBuilt title="Desktop helper and video recording in exams">
              These two are saved with the exam but are not available for exams yet. Candidates cannot be
              invited while either is switched on. Snapshots, screen sharing and every other safeguard work.
            </NotYetBuilt>
          )}
          {d.safeguards.helper && (
            <fieldset className="rounded-xl border border-line p-4">
              <legend className="label px-1">Apps the helper looks for</legend>
              <p className="mb-3 text-xs text-muted">From the published list. The helper reports only whether these are running, by program name.</p>
              <div className="grid gap-1.5 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {apps.map((a) => {
                  const on = (d.safeguards.helper_apps ?? []).includes(a.id);
                  return (
                    <label key={a.id} className="flex items-center gap-2">
                      <input type="checkbox" className="accent-[var(--color-accent)]" checked={on} onChange={() => setGuard({ helper_apps: on ? (d.safeguards.helper_apps ?? []).filter((x) => x !== a.id) : [...(d.safeguards.helper_apps ?? []), a.id] })} />
                      {a.name}
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          <fieldset>
            <legend className="label">Camera evidence</legend>
            <div className="grid gap-2 md:grid-cols-3">
              {CAMERA_EVIDENCE.map((c) => {
                const on = (d.safeguards.camera_evidence ?? "none") === c.key;
                return (
                  <label key={c.key} className={cx("flex cursor-pointer gap-3 rounded-xl border p-3 text-sm", on ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50")}>
                    <input type="radio" name="camera_evidence" className="mt-0.5 accent-[var(--color-accent)]" checked={on} onChange={() => setGuard({ camera_evidence: c.key })} />
                    <span><span className="font-medium">{c.label}</span><span className="block text-muted">{c.help}</span></span>
                  </label>
                );
              })}
            </div>
            {d.safeguards.camera_evidence === "snapshots" && (
              <label className="mt-3 flex items-center gap-3 text-sm">
                <span>Take a snapshot every</span>
                <select className="field w-auto" value={d.safeguards.snapshot_interval_s ?? 120} onChange={(e) => setGuard({ snapshot_interval_s: Number(e.target.value) as Safeguards["snapshot_interval_s"] })}>
                  {SNAPSHOT_INTERVALS.map((s) => <option key={s} value={s}>{(s ?? 120) / 60} {s === 60 ? "minute" : "minutes"}</option>)}
                </select>
              </label>
            )}
          </fieldset>
        </section>
      </fieldset>

      <ErrorText>{error}</ErrorText>
      {changedElsewhere && (
        <div role="alert" className="fade-in space-y-2 rounded-xl border border-line bg-warn-soft px-4 py-3 text-sm">
          <p className="font-medium">This exam was changed elsewhere after you opened this page.</p>
          <p className="text-ink-2">
            Someone else, or another tab of yours, saved newer settings. Nothing was saved from this page, so the newer
            settings are kept. Load them, then make your change again.
          </p>
          <Button type="button" busy={busy} onClick={() => void loadLatest()}>Load the latest settings</Button>
        </div>
      )}
      {saved && <p role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">Saved.</p>}
      {!archived && (
        <div className="flex flex-wrap gap-2">
          <Button type="submit" busy={busy}>{id ? "Save changes" : "Create exam"}</Button>
          {id && <Button type="button" variant="danger" busy={busy} onClick={() => void post("archive")}>Archive exam</Button>}
        </div>
      )}
    </form>
  );
}
