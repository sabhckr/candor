"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button, ErrorText } from "@/components/ui";
import { api, type Job } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

type CompetencyDraft = { name: string; description: string; weight: number };

export function JobsPage() {
  const session = useStaffSession();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    api<Job[]>("/api/jobs").then(setJobs).catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Hiring criteria</p>
          <h1 className="mt-1 font-display text-4xl">Roles &amp; rubrics</h1>
          <p className="mt-2 max-w-xl text-sm text-ink-2">
            Every candidate for a role is assessed against the same requirements and
            competencies, so comparisons stay job-related and consistent.
          </p>
        </div>
        {canManageHiring(session) && !creating && (
          <Button onClick={() => setCreating(true)}>New role</Button>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      {creating && (
        <JobForm
          onCancel={() => setCreating(false)}
          onCreated={(j) => {
            setJobs((prev) => [j, ...(prev ?? [])]);
            setCreating(false);
          }}
        />
      )}
      {jobs === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : jobs.length === 0 && !creating ? (
        <div className="card p-8 text-center text-sm text-muted">No roles yet.</div>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {jobs.map((j) => (
            <li key={j.id} className="card p-5">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="font-display text-xl">{j.title}</h2>
                {j.department && <span className="text-xs text-muted">{j.department}</span>}
              </div>
              {j.description && <p className="mt-2 line-clamp-3 text-sm text-ink-2">{j.description}</p>}
              {j.requirements.length > 0 && (
                <>
                  <p className="eyebrow mt-4">Requirements</p>
                  <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-sm">
                    {j.requirements.map((r, i) => <li key={i}>{r}</li>)}
                  </ul>
                </>
              )}
              {j.competencies.length > 0 && (
                <>
                  <p className="eyebrow mt-4">Rubric</p>
                  <ul className="mt-1.5 flex flex-wrap gap-1.5">
                    {j.competencies.map((c) => (
                      <li key={c.id} className="rounded-md border border-line bg-sunken/50 px-2 py-0.5 text-xs" title={c.description}>
                        {c.name} <span className="text-muted">×{c.weight}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function JobForm({ onCreated, onCancel }: { onCreated: (j: Job) => void; onCancel: () => void }) {
  const [title, setTitle] = useState("");
  const [department, setDepartment] = useState("");
  const [description, setDescription] = useState("");
  const [requirements, setRequirements] = useState("");
  const [comps, setComps] = useState<CompetencyDraft[]>([
    { name: "", description: "", weight: 1 },
  ]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const job = await api<Job>("/api/jobs", {
        method: "POST",
        body: {
          title,
          department: department || null,
          description,
          requirements: requirements.split("\n").map((r) => r.trim()).filter(Boolean),
          competencies: comps.filter((c) => c.name.trim()),
        },
      });
      onCreated(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
      setBusy(false);
    }
  }

  const setComp = (i: number, patch: Partial<CompetencyDraft>) =>
    setComps((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <form onSubmit={submit} className="card space-y-5 p-6">
      <h2 className="font-display text-2xl">New role</h2>
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <label className="label" htmlFor="title">Title</label>
          <input id="title" className="field" required value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="dept">Department <span className="font-normal text-muted">(optional)</span></label>
          <input id="dept" className="field" value={department} onChange={(e) => setDepartment(e.target.value)} />
        </div>
      </div>
      <div>
        <label className="label" htmlFor="desc">Description</label>
        <textarea id="desc" className="field min-h-24" value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div>
        <label className="label" htmlFor="req">Requirements <span className="font-normal text-muted">(one per line)</span></label>
        <textarea id="req" className="field min-h-24 font-mono text-sm" value={requirements} onChange={(e) => setRequirements(e.target.value)} placeholder={"5+ years building web APIs\nProduction PostgreSQL experience"} />
      </div>
      <fieldset>
        <legend className="label">Rubric competencies</legend>
        <div className="space-y-2">
          {comps.map((c, i) => (
            <div key={i} className="grid grid-cols-[1fr_2fr_5rem_auto] items-center gap-2">
              <input aria-label={`Competency ${i + 1} name`} className="field" placeholder="e.g. System design" value={c.name} onChange={(e) => setComp(i, { name: e.target.value })} />
              <input aria-label={`Competency ${i + 1} description`} className="field" placeholder="What good evidence looks like" value={c.description} onChange={(e) => setComp(i, { description: e.target.value })} />
              <select aria-label={`Competency ${i + 1} weight`} className="field" value={c.weight} onChange={(e) => setComp(i, { weight: Number(e.target.value) })}>
                {[1, 2, 3, 4, 5].map((w) => <option key={w} value={w}>×{w}</option>)}
              </select>
              <button type="button" aria-label={`Remove competency ${i + 1}`} className="rounded-lg px-2 py-1 text-muted hover:bg-sunken" onClick={() => setComps((cs) => cs.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
        </div>
        <Button type="button" variant="ghost" className="mt-2" onClick={() => setComps((cs) => [...cs, { name: "", description: "", weight: 1 }])}>
          + Add competency
        </Button>
      </fieldset>
      <ErrorText>{error}</ErrorText>
      <div className="flex gap-2">
        <Button type="submit" busy={busy}>Save role</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
