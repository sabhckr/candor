"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, cx, ErrorText, MODE_LABEL } from "@/components/ui";
import { SetupChecksPicker } from "@/components/setup-checks-picker";
import { api, type Candidate, type InterviewMode, type InterviewSummary, type Job, type SetupCheck, type Staff } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

const MODES: { value: InterviewMode; help: string }[] = [
  { value: "monitored", help: "Live video plus only the analytics the candidate opts into." },
  { value: "standard", help: "An ordinary video call. No analytics, whatever the candidate consents to." },
  { value: "alternative", help: "Agreed with the candidate in advance, e.g. in person or by phone." },
];

function defaultStart() {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  d.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
}

export function NewInterviewPage() {
  const session = useStaffSession();
  const router = useRouter();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [jobId, setJobId] = useState("");
  const [candidateId, setCandidateId] = useState("new");
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [start, setStart] = useState(defaultStart);
  const [duration, setDuration] = useState(45);
  const [mode, setMode] = useState<InterviewMode>("monitored");
  const [interviewers, setInterviewers] = useState<string[]>([]);
  const [checks, setChecks] = useState<SetupCheck[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    Promise.all([
      api<Job[]>("/api/jobs"),
      api<Candidate[]>("/api/candidates"),
      api<Staff[]>("/api/staff"),
    ])
      .then(([j, c, s]) => {
        setJobs(j);
        setCandidates(c.filter((x) => !x.erased_at));
        setStaff(s.filter((u) => u.is_active));
        if (j[0]) setJobId(j[0].id);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  if (!canManageHiring(session)) {
    return <p className="text-sm text-muted">Only HR can schedule interviews.</p>;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      let cid = candidateId;
      if (cid === "new") {
        const c = await api<Candidate>("/api/candidates", {
          method: "POST",
          body: { full_name: newName, email: newEmail },
        });
        cid = c.id;
        setCandidates((cs) => [c, ...cs]);
        setCandidateId(c.id);
      }
      const iv = await api<InterviewSummary>("/api/interviews", {
        method: "POST",
        body: {
          job_id: jobId,
          candidate_id: cid,
          scheduled_start: new Date(start).toISOString(),
          duration_minutes: duration,
          mode,
          interviewer_ids: interviewers,
          setup_checks: mode === "monitored" ? checks : [],
        },
      });
      router.push(`/dashboard/interviews/${iv.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not schedule");
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <Link href="/dashboard" className="text-sm text-muted hover:text-ink">← Interviews</Link>
      <h1 className="mt-2 font-display text-4xl">Schedule an interview</h1>

      {jobs.length === 0 && !error ? (
        <div className="card mt-6 p-6 text-sm">
          You need a role with requirements before scheduling.{" "}
          <Link href="/dashboard/jobs" className="font-medium text-accent underline">Create a role</Link>.
        </div>
      ) : (
        <form onSubmit={submit} className="card mt-6 space-y-6 p-6">
          <div>
            <label className="label" htmlFor="job">Role</label>
            <select id="job" className="field" value={jobId} onChange={(e) => setJobId(e.target.value)} required>
              {jobs.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
            </select>
          </div>

          <fieldset className="space-y-3">
            <legend className="label">Candidate</legend>
            <select aria-label="Candidate" className="field" value={candidateId} onChange={(e) => setCandidateId(e.target.value)}>
              <option value="new">+ New candidate</option>
              {candidates.map((c) => <option key={c.id} value={c.id}>{c.full_name} — {c.email}</option>)}
            </select>
            {candidateId === "new" && (
              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <label className="label" htmlFor="cname">Full name</label>
                  <input id="cname" className="field" required value={newName} onChange={(e) => setNewName(e.target.value)} />
                </div>
                <div>
                  <label className="label" htmlFor="cemail">Email</label>
                  <input id="cemail" type="email" className="field" required value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
                </div>
              </div>
            )}
          </fieldset>

          <div className="grid gap-4 md:grid-cols-[2fr_1fr]">
            <div>
              <label className="label" htmlFor="start">Start time <span className="font-normal text-muted">(your time zone)</span></label>
              <input id="start" type="datetime-local" className="field tabular" required value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="dur">Duration</label>
              <select id="dur" className="field" value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
                {[30, 45, 60, 90].map((m) => <option key={m} value={m}>{m} min</option>)}
              </select>
            </div>
          </div>

          <fieldset>
            <legend className="label">Format</legend>
            <div className="grid gap-2">
              {MODES.map((m) => (
                <label key={m.value} className={cx("flex cursor-pointer gap-3 rounded-xl border p-3 text-sm", mode === m.value ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50")}>
                  <input type="radio" name="mode" value={m.value} checked={mode === m.value} onChange={() => setMode(m.value)} className="mt-0.5 accent-[var(--color-accent)]" />
                  <span>
                    <span className="font-medium">{MODE_LABEL[m.value]}</span>
                    <span className="block text-muted">{m.help}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {mode === "monitored" && (
            <fieldset>
              <legend className="label">Setup checks <span className="font-normal text-muted">(optional)</span></legend>
              <p className="mb-2 text-sm text-muted">
                Off by default. Each one you turn on is added to the candidate’s monitoring
                agreement and produces events with durations, never a judgement.
              </p>
              <SetupChecksPicker value={checks} onChange={setChecks} />
            </fieldset>
          )}

          <fieldset>
            <legend className="label">Interviewers</legend>
            <div className="flex flex-wrap gap-2">
              {staff.map((u) => {
                const on = interviewers.includes(u.id);
                return (
                  <button
                    type="button"
                    key={u.id}
                    aria-pressed={on}
                    onClick={() => setInterviewers((xs) => (on ? xs.filter((x) => x !== u.id) : [...xs, u.id]))}
                    className={cx("rounded-full border px-3 py-1 text-sm", on ? "border-accent bg-accent text-white" : "border-line-strong hover:bg-sunken")}
                  >
                    {u.full_name}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <ErrorText>{error}</ErrorText>
          <Button type="submit" busy={busy}>Schedule</Button>
        </form>
      )}
    </div>
  );
}
