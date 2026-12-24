"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Badge, ErrorText, formatWhen, MODE_LABEL, relativeFromNow, StatusBadge } from "@/components/ui";
import { api, type InterviewSummary } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

export function InterviewsPage() {
  const session = useStaffSession();
  const [rows, setRows] = useState<InterviewSummary[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<InterviewSummary[]>("/api/interviews")
      .then(setRows)
      .catch((e: Error) => setError(e.message));
  }, []);

  const { attention, upcoming, past } = useMemo(() => {
    const all = rows ?? [];
    const closed = new Set(["completed", "cancelled"]);
    return {
      attention: all.filter(
        (i) => !closed.has(i.status) && (i.open_requests > 0 || i.status === "consent_declined"),
      ),
      upcoming: all.filter((i) => !closed.has(i.status)),
      past: all.filter((i) => closed.has(i.status)),
    };
  }, [rows]);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">{session.org.name}</p>
          <h1 className="mt-1 font-display text-4xl">Interviews</h1>
        </div>
        {canManageHiring(session) && (
          <Link
            href="/dashboard/interviews/new"
            className="rounded-[10px] bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-strong"
          >
            Schedule interview
          </Link>
        )}
      </div>

      <ErrorText>{error}</ErrorText>

      {attention.length > 0 && (
        <section aria-labelledby="attention" className="card border-warn/30 bg-warn-soft/40 p-5">
          <h2 id="attention" className="text-sm font-semibold text-warn">
            Needs a response · {attention.length}
          </h2>
          <p className="mt-1 text-sm text-ink-2">
            Candidates who asked for an accommodation, an alternative arrangement or something
            about their data. These are requests to answer, not concerns about the candidate.
          </p>
          <ul className="mt-3 divide-y divide-line">
            {attention.map((i) => (
              <li key={i.id}>
                <Link href={`/dashboard/interviews/${i.id}`} className="flex items-center justify-between gap-3 py-2.5 text-sm hover:underline">
                  <span>
                    <span className="font-medium">{i.candidate.full_name}</span>
                    <span className="text-muted"> · {i.job.title}</span>
                  </span>
                  <span className="flex gap-2">
                    {i.open_requests > 0 && <Badge tone="warn">{i.open_requests} open request{i.open_requests > 1 ? "s" : ""}</Badge>}
                    <StatusBadge status={i.status} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <InterviewTable title="Upcoming" rows={upcoming} loading={rows === null} empty={
        canManageHiring(session)
          ? "No interviews scheduled. Create a role, then schedule your first interview."
          : "You haven't been assigned to any upcoming interviews."
      } />
      {past.length > 0 && <InterviewTable title="Closed" rows={past} loading={false} empty="" />}
    </div>
  );
}

function InterviewTable({ title, rows, loading, empty }: { title: string; rows: InterviewSummary[]; loading: boolean; empty: string }) {
  return (
    <section aria-labelledby={`t-${title}`}>
      <h2 id={`t-${title}`} className="eyebrow mb-3">{title}</h2>
      {/* `overflow-x-auto` rather than `hidden`: on a narrow window the table scrolls
          sideways inside its own card instead of running off the page, where the last
          columns could not be reached at all. */}
      <div className="card overflow-x-auto">
        {loading ? (
          <p className="p-6 text-sm text-muted" aria-busy="true">Loading interviews…</p>
        ) : rows.length === 0 ? (
          <p className="p-6 text-sm text-muted">{empty}</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line bg-sunken/50 text-xs text-muted">
              <tr>
                <th scope="col" className="px-5 py-2.5 font-medium">Candidate</th>
                <th scope="col" className="px-5 py-2.5 font-medium">When</th>
                <th scope="col" className="hidden px-5 py-2.5 font-medium md:table-cell">Format</th>
                <th scope="col" className="hidden px-5 py-2.5 font-medium lg:table-cell">Interviewers</th>
                <th scope="col" className="px-5 py-2.5 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((i) => (
                <tr key={i.id} className="group hover:bg-sunken/40">
                  <td className="px-5 py-3.5">
                    <Link href={`/dashboard/interviews/${i.id}`} className="font-medium group-hover:underline">
                      {i.candidate.full_name}
                    </Link>
                    <div className="text-xs text-muted">{i.job.title}</div>
                  </td>
                  <td className="px-5 py-3.5 tabular">
                    {formatWhen(i.scheduled_start)}
                    <div className="text-xs text-muted">{relativeFromNow(i.scheduled_start)}</div>
                  </td>
                  <td className="hidden px-5 py-3.5 text-ink-2 md:table-cell">{MODE_LABEL[i.mode]}</td>
                  <td className="hidden px-5 py-3.5 text-ink-2 lg:table-cell">
                    {i.interviewers.map((p) => p.full_name).join(", ") || <span className="text-muted">Unassigned</span>}
                  </td>
                  <td className="px-5 py-3.5"><StatusBadge status={i.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
