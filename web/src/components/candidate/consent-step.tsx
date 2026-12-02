"use client";

import { useEffect, useState } from "react";
import { Button, cx, ErrorText, formatWhen } from "@/components/ui";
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
          <li>read how this interview is monitored and choose what you agree to,</li>
          <li>check that your camera, microphone and connection work,</li>
          <li>wait in the waiting room until your interviewer is ready.</li>
        </ol>
        <p className="text-sm text-muted">
          It takes about five minutes. Nothing is switched on until you say so.
        </p>
      </div>
      <Button onClick={onNext}>Read the monitoring notice</Button>
    </div>
  );
}

export function ConsentStep({ onDone }: { onDone: () => void }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [decisions, setDecisions] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<Notice>("/api/candidate/notice").then(setNotice).catch((e: Error) => setError(e.message));
  }, []);

  if (!notice) return error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted">Loading notice…</p>;
  const body = notice.body as unknown as NoticeBody;
  const requiredOk = notice.required_scopes.every((k) => decisions[k]);

  async function submit() {
    if (!notice) return;
    setBusy(true);
    setError("");
    try {
      await api("/api/candidate/consent", {
        method: "POST",
        body: { notice_version: notice.version, notice_sha256: notice.sha256, decisions },
      });
      onDone();
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 409
          ? "The notice was updated while you were reading. Please reload the page and review it again."
          : e instanceof Error
            ? e.message
            : "Could not save your choices",
      );
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-4xl leading-tight">{body.title}</h1>
        <p className="mt-3 text-ink-2">{body.summary}</p>
      </div>

      <ul className="space-y-2 rounded-xl bg-accent-soft/60 p-4 text-sm text-accent-strong">
        {body.principles.map((p) => (
          <li key={p} className="flex gap-2">
            <span aria-hidden="true">—</span>
            <span>{p}</span>
          </li>
        ))}
      </ul>

      <fieldset className="space-y-3">
        <legend className="mb-2 text-sm text-ink-2">
          Choose what you agree to. Everything starts switched off.
        </legend>
        {body.scopes.map((s) => {
          const on = !!decisions[s.key];
          const id = `scope-${s.key}`;
          return (
            <div key={s.key} className={cx("card p-4 transition-colors", on && "border-accent/50")}>
              <div className="flex items-start gap-3">
                <input
                  id={id}
                  type="checkbox"
                  checked={on}
                  onChange={(e) => setDecisions((d) => ({ ...d, [s.key]: e.target.checked }))}
                  className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
                  aria-describedby={`${id}-desc`}
                />
                <div className="min-w-0">
                  <label htmlFor={id} className="font-medium">
                    {s.title}
                    <span className={cx("ml-2 rounded px-1.5 py-px text-[0.6875rem] font-semibold uppercase tracking-wide", s.required ? "bg-sunken text-ink-2" : "bg-transparent text-muted")}>
                      {s.required ? "Needed for a monitored interview" : "Optional"}
                    </span>
                  </label>
                  <div id={`${id}-desc`} className="mt-1 space-y-1 text-sm text-ink-2">
                    <p>{s.description}</p>
                    <p><span className="text-muted">Collects: </span>{s.collects}</p>
                    <p><span className="text-muted">Limits: </span>{s.does_not}</p>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </fieldset>

      <ul className="space-y-1 text-sm text-ink-2">
        {body.rights.map((r) => <li key={r}>• {r}</li>)}
      </ul>

      <div aria-live="polite" className="space-y-3 border-t border-line pt-5">
        {!requiredOk && (
          <p className="text-sm text-ink-2">
            Without camera and microphone this can’t be a monitored video interview. If you
            continue, we’ll help you arrange an alternative. It won’t count against you.
          </p>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap items-center gap-3">
          <Button busy={busy} onClick={submit}>
            {requiredOk ? "Agree and continue" : "Continue without monitoring"}
          </Button>
          <span className="text-xs text-muted tabular">Notice version {notice.version}</span>
        </div>
      </div>
    </div>
  );
}
