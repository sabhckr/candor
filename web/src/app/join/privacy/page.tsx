"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CandidateFrame } from "@/components/candidate/frame";
import { Badge, Button, cx, ErrorText, formatWhen } from "@/components/ui";
import { api, ApiError, setCsrf, type NoticeBody, type Portal, type Privacy } from "@/lib/api";

const ACTION_LABEL: Record<string, string> = {
  granted: "You agreed",
  declined: "You declined monitoring",
  updated: "You changed your choices",
  withdrawn: "You withdrew consent",
};

export default function PrivacyCentre() {
  const [portal, setPortal] = useState<Portal | null>(null);
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [draft, setDraft] = useState<Record<string, boolean>>({});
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
        setDraft(p.consent?.decisions ?? {});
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
  const current = portal.consent?.decisions ?? {};
  const dirty = body.scopes.some((s) => !!draft[s.key] !== !!current[s.key]);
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

      <section className="card mt-6 p-5" aria-labelledby="choices">
        <h2 id="choices" className="font-display text-2xl">Your choices</h2>
        {!portal.consent ? (
          <p className="mt-2 text-sm text-muted">
            You haven’t made any choices yet. <Link href="/join" className="text-accent underline">Review the monitoring notice</Link>.
          </p>
        ) : (
          <>
            <ul className="mt-3 divide-y divide-line">
              {body.scopes.map((s) => (
                <li key={s.key} className="flex items-start justify-between gap-4 py-3">
                  <label htmlFor={`p-${s.key}`} className="text-sm">
                    <span className="font-medium">{s.title}</span>
                    {s.required && <span className="ml-2 text-xs text-muted">needed for a monitored interview</span>}
                    <span className="block text-ink-2">{s.description}</span>
                  </label>
                  <input
                    id={`p-${s.key}`}
                    type="checkbox"
                    role="switch"
                    aria-checked={!!draft[s.key]}
                    disabled={closed}
                    checked={!!draft[s.key]}
                    onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.checked }))}
                    className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
                  />
                </li>
              ))}
            </ul>
            {!closed && (
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button disabled={!dirty} busy={busy === "save"} onClick={() => act("save", () => api("/api/candidate/consent", { method: "PATCH", body: { decisions: draft } }), "Your choices are saved.")}>
                  Save changes
                </Button>
                {confirmWithdraw ? (
                  <span className="flex flex-wrap items-center gap-2 text-sm">
                    Withdraw all consent? We’ll help you arrange an alternative.
                    <Button variant="danger" busy={busy === "withdraw"} onClick={() => act("withdraw", () => api("/api/candidate/consent/withdraw", { method: "POST" }), "Consent withdrawn. Nothing will be monitored.").then(() => setConfirmWithdraw(false))}>
                      Withdraw
                    </Button>
                    <Button variant="ghost" onClick={() => setConfirmWithdraw(false)}>Cancel</Button>
                  </span>
                ) : (
                  <Button variant="ghost" onClick={() => setConfirmWithdraw(true)}>Withdraw all consent</Button>
                )}
              </div>
            )}
          </>
        )}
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
