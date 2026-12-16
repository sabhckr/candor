"use client";

import { useEffect, useState } from "react";
import { CandidateFrame } from "@/components/candidate/frame";
import { Button, ErrorText } from "@/components/ui";

interface Info {
  exam_title: string;
  org_name: string;
  candidate_name: string;
  conditions: { title: string; what: string }[];
}
type State =
  | { kind: "loading" }
  | { kind: "ready"; info: Info }
  | { kind: "done" }
  | { kind: "gone"; message: string; canResend: boolean };

async function post(path: string, token: string): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await fetch(`/api/public/exam-approval/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token }),
    credentials: "same-origin",
    cache: "no-store",
  });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

function goneFrom(body: unknown, status: number): State {
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const d = detail as { message: string; can_resend?: boolean };
    return { kind: "gone", message: d.message, canResend: Boolean(d.can_resend) };
  }
  const message =
    status === 403
      ? "This approval link belongs to a different invitation than the one open in this browser."
      : status === 429
        ? "Too many attempts. Please wait a minute and try again."
        : typeof detail === "string" ? detail : "This approval link could not be used.";
  return { kind: "gone", message, canResend: false };
}

/** Opened from the approval email. The one-time token travels in the URL fragment, which
 * browsers never send to servers or in Referer headers; it is removed from the address bar
 * at once. Looking at this page does not use the link up; pressing Approve does. */
export default function ApprovePage() {
  const [token, setToken] = useState("");
  const [state, setState] = useState<State>({ kind: "loading" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const t = window.location.hash.slice(1);
    window.history.replaceState(null, "", window.location.pathname);
    const offline: State = { kind: "gone", message: "Can't reach Candor. Check your connection and open the link again.", canResend: false };
    (async () => {
      if (!t) return { kind: "gone", message: "This page needs the link from your approval email.", canResend: false } as State;
      const r = await post("check", t);
      return r.ok ? ({ kind: "ready", info: r.body as Info } as State) : goneFrom(r.body, r.status);
    })()
      .catch(() => offline)
      .then((next) => {
        setToken(t);
        setState(next);
      });
  }, []);

  async function approve() {
    setBusy(true);
    try {
      const r = await post("approve", token);
      setState(r.ok ? { kind: "done" } : goneFrom(r.body, r.status));
    } catch {
      setState({ kind: "gone", message: "Can't reach Candor. Check your connection and open the link again.", canResend: false });
    }
    setBusy(false);
  }

  if (state.kind === "loading") {
    return <CandidateFrame showPrivacyLink={false}><p className="text-sm text-muted" aria-busy="true">Checking your link…</p></CandidateFrame>;
  }
  if (state.kind === "gone") {
    return (
      <CandidateFrame showPrivacyLink={false}>
        <h1 className="font-display text-3xl">This link can’t be used</h1>
        <div className="mt-4"><ErrorText>{state.message}</ErrorText></div>
        {state.canResend && (
          <p className="mt-4 text-ink-2">
            Go back to the page where you were setting up your exam and press “Send a new link”. Nothing has
            started, and your place is kept.
          </p>
        )}
      </CandidateFrame>
    );
  }
  if (state.kind === "done") {
    return (
      <CandidateFrame showPrivacyLink={false}>
        <h1 className="font-display text-3xl">Approved</h1>
        <p className="mt-3 text-lg text-ink-2">
          Thank you. Go back to the page where you were setting up your exam: it continues by itself. You can
          close this page.
        </p>
      </CandidateFrame>
    );
  }
  const { info } = state;
  return (
    <CandidateFrame org={info.org_name} showPrivacyLink={false}>
      <div className="space-y-6">
        <div>
          <h1 className="font-display text-4xl leading-tight">Approve your exam session</h1>
          <p className="mt-3 text-lg text-ink-2">
            {info.candidate_name}, you are about to take “{info.exam_title}” for {info.org_name}. These are
            the conditions you agreed to:
          </p>
        </div>
        <ol className="card divide-y divide-line">
          {info.conditions.map((c) => (
            <li key={c.title} className="p-4">
              <p className="font-medium">{c.title}</p>
              <p className="mt-1 text-sm text-ink-2">{c.what}</p>
            </li>
          ))}
        </ol>
        <p className="text-sm text-ink-2">
          Candor never asks for your email password or for access to your mailbox. If you did not expect this,
          close this page and nothing will start.
        </p>
        <Button busy={busy} onClick={() => void approve()}>Approve</Button>
      </div>
    </CandidateFrame>
  );
}
