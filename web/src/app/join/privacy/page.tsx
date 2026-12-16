"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CandidateFrame } from "@/components/candidate/frame";
import { Badge, Button, cx, ErrorText, formatWhen } from "@/components/ui";
import { api, ApiError, setCsrf, type NoticeBody, type Portal, type Privacy } from "@/lib/api";

const ACTION_LABEL: Record<string, string> = {
  granted: "You agreed to the monitoring agreement",
  declined: "You asked for an alternative interview",
  updated: "You agreed again",
  withdrawn: "You withdrew your agreement",
};

export default function PrivacyCentre() {
  const [portal, setPortal] = useState<Portal | null>(null);
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [unauth, setUnauth] = useState(false);

  const load = useCallback(() => {
    return api<Portal>("/api/candidate/me")
      .then(async (p) => {
        setCsrf(p.csrf_token);
        const pr = await api<Privacy>("/api/candidate/privacy");
        setPortal(p);
        setPrivacy(pr);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) setUnauth(true);
        else setError(e instanceof Error ? e.message : "Could not load");
      });
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (unauth) {
    return (
      <CandidateFrame showPrivacyLink={false}>
        <h1 className="font-display text-3xl">Your privacy centre</h1>
        <p className="mt-3 max-w-prose text-ink-2">
          Open the private link from your interview invitation first. Your privacy centre is
          tied to that interview.
        </p>
      </CandidateFrame>
    );
  }
  if (!portal || !privacy) {
    return (
      <CandidateFrame showPrivacyLink={false}>
        {error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted">Loading…</p>}
      </CandidateFrame>
    );
  }

  const body = privacy.notice.body as unknown as NoticeBody;
  const c = portal.consent;
  const inForce = !!c && c.is_current && (c.action === "granted" || c.action === "updated");
  const closed = portal.status === "completed" || portal.status === "cancelled";
  const hasRequest = (kind: string) => privacy.data_requests.some((d) => d.kind === kind && d.status !== "resolved");

  async function act(key: string, fn: () => Promise<unknown>, done: string) {
    setBusy(key);
    setError("");
    setMessage("");
    try {
      await fn();
      await load();
      setMessage(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(null);
    }
  }

  return (
    <CandidateFrame org={portal.org_name} showPrivacyLink={false}>
      <Link href="/join" className="text-sm text-muted hover:text-ink">← Back to your interview</Link>
      <h1 className="mt-2 font-display text-4xl">Your privacy centre</h1>
      <p className="mt-2 text-ink-2">
        Interview for {portal.job_title} at {portal.org_name}. Data from this interview is
        kept for {privacy.retention_days} days after it ends, unless you ask us to delete it sooner.
      </p>

      <div aria-live="polite" className="mt-4 space-y-2">
        <ErrorText>{error}</ErrorText>
        {message && <p role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">{message}</p>}
      </div>

      <section className="card mt-6 p-5" aria-labelledby="agreement">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="agreement" className="font-display text-2xl">Your monitoring agreement</h2>
          {c && <span className="text-xs text-muted tabular">version {c.notice_version}</span>}
        </div>
        {!c ? (
          <p className="mt-2 text-sm text-ink-2">
            You haven’t decided yet. Nothing is monitored.{" "}
            <Link href="/join" className="text-accent underline">Read the agreement</Link>
          </p>
        ) : inForce ? (
          <>
            <p className="mt-2 text-sm text-ink-2">
              <Badge tone="ok">In force</Badge>{" "}
              You agreed on {formatWhen(c.recorded_at, { year: "numeric" })} to the following, for
              this interview only. Monitoring runs only while you are in the interview room.
            </p>
            <ul className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
              {body.categories.filter((cat) => c.decisions[cat.key]).map((cat) => (
                <li key={cat.key} className="flex gap-2">
                  <span aria-hidden="true" className="text-accent">✓</span>
                  {cat.title}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="mt-2 text-sm text-ink-2">
            <Badge tone="neutral">Not in force</Badge>{" "}
            {!c.is_current
              ? "The agreement has changed since you last decided. Nothing is monitored unless you agree to the current version."
              : "Nothing is monitored. The hiring team will arrange an alternative with you."}{" "}
            {!closed && (
              <Link href="/join" className="text-accent underline">
                {c.is_current ? "Review the agreement again" : "Review the new version"}
              </Link>
            )}
          </p>
        )}
        {inForce && !closed && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {confirmWithdraw ? (
              <span className="flex flex-wrap items-center gap-2 text-sm">
                Withdraw your agreement? Monitoring stops at once, including during the interview,
                and we’ll arrange an alternative.
                <Button variant="danger" busy={busy === "withdraw"} onClick={() => act("withdraw", () => api("/api/candidate/consent/withdraw", { method: "POST" }), "Agreement withdrawn. Nothing will be monitored.").then(() => setConfirmWithdraw(false))}>
                  Withdraw
                </Button>
                <Button variant="ghost" onClick={() => setConfirmWithdraw(false)}>Cancel</Button>
              </span>
            ) : (
              <Button variant="danger" onClick={() => setConfirmWithdraw(true)}>Withdraw my agreement</Button>
            )}
          </div>
        )}
        <p className="mt-4 text-sm">
          <Link href="/privacy-notice" className="text-accent underline underline-offset-2">Read the complete privacy notice</Link>
        </p>
      </section>

      <section className="card mt-6 p-5" aria-labelledby="data">
        <h2 id="data" className="font-display text-2xl">Your data</h2>
        <p className="mt-2 text-sm text-ink-2">
          Ask for a copy of what this interview holds about you, or ask for it to be deleted.
          Requests go to {portal.org_name}’s hiring team and are recorded in an audit log.
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <Button variant="secondary" disabled={hasRequest("access")} busy={busy === "access"} onClick={() => act("access", () => api("/api/candidate/data-requests", { method: "POST", body: { kind: "access" } }), "Your request for a copy was sent.")}>
            {hasRequest("access") ? "Copy requested" : "Request a copy"}
          </Button>
          <Button variant="secondary" disabled={hasRequest("deletion")} busy={busy === "deletion"} onClick={() => act("deletion", () => api("/api/candidate/data-requests", { method: "POST", body: { kind: "deletion" } }), "Your deletion request was sent.")}>
            {hasRequest("deletion") ? "Deletion requested" : "Request deletion"}
          </Button>
        </div>
        {privacy.data_requests.length > 0 && (
          <ul className="mt-4 space-y-1 text-sm">
            {privacy.data_requests.map((d) => (
              <li key={d.id} className="flex items-center gap-2 tabular">
                <Badge tone={d.status === "resolved" ? "ok" : "info"}>{d.status === "resolved" ? "Done" : "Pending"}</Badge>
                {d.kind === "deletion" ? "Deletion" : "Copy"} requested {formatWhen(d.created_at)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card mt-6 p-5" aria-labelledby="history">
        <h2 id="history" className="font-display text-2xl">History</h2>
        {privacy.consent_history.length === 0 ? (
          <p className="mt-2 text-sm text-muted">Nothing yet.</p>
        ) : (
          <ol className="mt-3 space-y-2 text-sm">
            {privacy.consent_history.map((h) => (
              <li key={h.id} className={cx("flex flex-wrap gap-x-3 tabular")}>
                <span className="text-muted">{formatWhen(h.created_at, { year: "numeric" })}</span>
                <span>{ACTION_LABEL[h.action] ?? h.action}</span>
                <span className="font-mono text-xs text-muted">notice {h.notice_sha256.slice(0, 12)}</span>
              </li>
            ))}
          </ol>
        )}
        <p className="mt-4 text-xs text-muted">
          Each entry records the exact notice text you saw (by its fingerprint), so what you
          agreed to can always be checked.
        </p>
      </section>
    </CandidateFrame>
  );
}
