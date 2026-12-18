"use client";

import { useEffect, useState } from "react";
import { AgreementText } from "@/components/candidate/agreement";
import { Button, ErrorText, formatWhen } from "@/components/ui";
import { api, ApiError, type Notice, type NoticeBody, type Portal } from "@/lib/api";

export function WelcomeStep({ portal, onNext }: { portal: Portal; onNext: () => void }) {
  const first = portal.candidate_name.split(" ")[0];
  return (
    <div className="space-y-6">
      <h1 className="font-display text-4xl leading-tight">Hello {first}.</h1>
      <p className="text-lg text-ink-2">
        You’re invited to interview with <strong className="font-semibold text-ink">{portal.org_name}</strong> for
        the <strong className="font-semibold text-ink">{portal.job_title}</strong> role.
      </p>
      <dl className="card grid gap-4 p-5 sm:grid-cols-3">
        <div>
          <dt className="eyebrow">When</dt>
          <dd className="mt-1 tabular">{formatWhen(portal.scheduled_start, { year: "numeric", timeZoneName: "short" })}</dd>
        </div>
        <div>
          <dt className="eyebrow">Length</dt>
          <dd className="mt-1">{portal.duration_minutes} minutes</dd>
        </div>
        <div>
          <dt className="eyebrow">With</dt>
          <dd className="mt-1">{portal.interviewer_names.join(", ") || "To be confirmed"}</dd>
        </div>
      </dl>
      <div className="space-y-2 text-ink-2">
        <p>Before the interview we’ll ask you to:</p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>read one short agreement about how the interview is monitored, and agree or ask for an alternative,</li>
          <li>check that your camera, microphone and connection work,</li>
          <li>wait in the waiting room until your interviewer is ready.</li>
        </ol>
        <p className="text-sm text-muted">
          It takes about five minutes. Nothing is switched on until you say so.
        </p>
      </div>
      <Button onClick={onNext}>Read the monitoring agreement</Button>
    </div>
  );
}

export function ConsentStep({ onDone, renewal = false, exam = false }: { onDone: () => void; renewal?: boolean; exam?: boolean }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<"agree" | "alternative" | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<Notice>("/api/candidate/notice").then(setNotice).catch((e: Error) => setError(e.message));
  }, []);

  if (!notice) return error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted">Loading the agreement…</p>;
  const body = notice.body as unknown as NoticeBody;

  async function decide(agree: boolean) {
    if (!notice) return;
    setBusy(agree ? "agree" : "alternative");
    setError("");
    try {
      await api("/api/candidate/consent", {
        method: "POST",
        // The categories this page listed: if the hiring team changed them meanwhile,
        // the server refuses the decision and the current agreement is shown instead.
        body: { notice_version: notice.version, notice_sha256: notice.sha256, agree, required_scopes: notice.required_scopes },
      });
      onDone();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setError("The agreement was updated while you were reading. Please review it again below; nothing was saved.");
        api<Notice>("/api/candidate/notice").then(setNotice).catch(() => undefined);
      } else {
        setError(e instanceof Error ? e.message : "Could not save your decision");
      }
      setBusy(null);
    }
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-display text-4xl leading-tight">{exam ? body.exam_title : body.title}</h1>
        {renewal && (
          <p role="status" className="mt-4 rounded-lg bg-warn-soft px-3 py-2 text-sm text-ink">
            This agreement has changed since you last agreed to it, so we need your decision
            again. Nothing is monitored until you agree to the current version.
          </p>
        )}
        <p className="mt-3 text-lg text-ink-2">{exam ? body.exam_summary : body.summary}</p>
      </div>

      <AgreementText body={body} orgName={notice.org_name} retentionDays={notice.retention_days} required={notice.required_scopes} exam={exam} />

      <section aria-labelledby="decide" className="card space-y-4 p-5">
        <h2 id="decide" className="font-display text-2xl">Your decision</h2>
        {exam ? (
          <p className="text-sm text-ink-2">
            Agreeing covers everything listed above, for this exam only. Nothing is recorded
            now. The steps that follow each start with your own click, and continuous
            recording begins only when you press Start. Declining ends this exam&apos;s setup
            and lets you ask for another arrangement; it does not count against you.
          </p>
        ) : (
          <p className="text-sm text-ink-2">
            Agreeing covers all of the monitoring listed above, for this interview only. Nothing
            starts now: your camera and microphone switch on only when you press Join in the
            interview room, and everything stops when you leave or withdraw.
          </p>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap items-center gap-3">
          <Button busy={busy === "agree"} disabled={busy !== null} onClick={() => decide(true)}>
            {exam ? "AGREE & CONTINUE" : "I agree to this monitoring"}
          </Button>
          <Button variant="secondary" busy={busy === "alternative"} disabled={busy !== null} onClick={() => decide(false)}>
            {exam ? "DECLINE & EXIT" : "I’d like an alternative interview"}
          </Button>
        </div>
        <p className="text-xs text-muted tabular">
          Agreement version {notice.version} · fingerprint {notice.sha256.slice(0, 12)}
        </p>
      </section>
    </div>
  );
}
