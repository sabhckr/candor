"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, ErrorText, formatWhen, NotYetBuilt } from "@/components/ui";
import { api, type ExamSummary } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

export function ExamsPage() {
  const session = useStaffSession();
  const [exams, setExams] = useState<ExamSummary[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<ExamSummary[]>("/api/exams").then(setExams).catch((e: Error) => setError(e.message));
  }, []);

  if (!canManageHiring(session)) {
    return <p className="text-sm text-muted">Exams are available to HR and admins.</p>;
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">{session.org.name}</p>
          <h1 className="mt-1 font-display text-4xl">Exams</h1>
          <p className="mt-2 max-w-xl text-sm text-ink-2">
            Timed multiple-choice exams built from the question bank. A pass mark only labels a
            result; people make every decision.
          </p>
        </div>
        <Link href="/dashboard/exams/new" className="inline-flex items-center rounded-[10px] border border-accent bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-strong">
          New exam
        </Link>
      </div>
      <NotYetBuilt title="Inviting candidates and running exams">
        You can prepare exams now. Invitations, the exam page, the live board and results arrive in the
        next milestones.
      </NotYetBuilt>
      <ErrorText>{error}</ErrorText>
      {exams === null ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : exams.length === 0 ? (
        <div className="card p-8 text-center text-sm text-muted">No exams yet.</div>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {exams.map((e) => (
            <li key={e.id} className="card p-5">
              <Link href={`/dashboard/exams/${e.id}`} className="font-display text-xl hover:underline">{e.title}</Link>
              <p className="mt-1 text-sm text-ink-2">{e.job_title}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <Badge>{e.question_count} questions</Badge>
                <Badge>{e.duration_minutes} min</Badge>
                <Badge>{e.total_marks === null ? "marks vary by session" : `${e.total_marks} marks`}</Badge>
                <Badge>pass mark {e.pass_mark_percent}%</Badge>
              </div>
              {(e.opens_at || e.closes_at) && (
                <p className="mt-3 text-xs text-muted">
                  {e.opens_at ? `Opens ${formatWhen(e.opens_at)}` : "Open now"}
                  {e.closes_at ? ` · closes ${formatWhen(e.closes_at)}` : ""}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
