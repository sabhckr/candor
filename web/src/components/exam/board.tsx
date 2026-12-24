"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { AlertFeed } from "@/components/exam/alerts";
import { ExamTabs } from "@/components/exam/exam-tabs";
import { Badge, Button, cx, ErrorText, formatWhen } from "@/components/ui";
import { api, type Candidate, type CandidateImport, type Exam, type SittingRow } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

type Tone = "neutral" | "ok" | "warn" | "danger" | "accent" | "info";
const CHIP_TONE: Record<string, Tone> = {
  awaiting_consent: "neutral",
  awaiting_authorization: "neutral",
  identity: "info",
  device_check: "info",
  screen_sharing: "accent",
  ready: "info",
  active: "ok",
  warning: "warn",
  interrupted: "danger",
  completed: "neutral",
  declined: "warn",
  withdrawn: "warn",
  revoked: "neutral",
  not_started: "neutral",
  away: "danger",
  left_exam: "danger",
};
const WORD: Record<string, string> = {
  agreed: "Agreed", declined: "Declined", withdrawn: "Withdrawn", pending: "…",
  not_used: "–", approved: "Approved", taken: "Photo taken", waived: "Exception allowed",
  sharing: "Sharing", stopped: "Stopped", ended: "Ended",
  in: "In full screen", out: "Out of full screen", unknown: "–",
  ok: "Connected", lost: "Lost", none: "–",
};
const PRE_START = ["invited", "opened", "awaiting_consent", "awaiting_authorization", "identity", "device_check", "screen_share", "ready", "declined"];
const EXCEPTION_FOR: Record<string, "identity" | "device_check" | "screen_share"> = {
  identity: "identity", device_check: "device_check", screen_share: "screen_share",
};

type Action =
  | { kind: "exception"; row: SittingRow; check: "identity" | "device_check" | "screen_share" }
  | { kind: "allow-continue" | "revoke" | "resit"; row: SittingRow }
  | { kind: "add-time"; row: SittingRow };

const time = (iso: string | null | undefined) => (iso ? formatWhen(iso, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "–");

export function ExamBoard() {
  const session = useStaffSession();
  const { id } = useParams<{ id: string }>();
  const [exam, setExam] = useState<Exam | null>(null);
  const [rows, setRows] = useState<SittingRow[] | null>(null);
  const [live, setLive] = useState(false);
  const [byScore, setByScore] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [action, setAction] = useState<Action | null>(null);
  const [link, setLink] = useState<{ name: string; url: string } | null>(null);
  const [watching, setWatching] = useState<SittingRow | null>(null);
  const ws = useRef<WebSocket | null>(null);
  const ice = useRef<RTCIceServer[]>([]);
  const pc = useRef<RTCPeerConnection | null>(null);
  const screen = useRef<HTMLVideoElement>(null);
  const allowed = canManageHiring(session);

  const load = useCallback(() => {
    api<SittingRow[]>(`/api/exams/${id}/sittings`).then(setRows).catch((e: Error) => setError(e.message));
  }, [id]);

  const stopWatching = useCallback(() => {
    pc.current?.close();
    pc.current = null;
    setWatching((w) => {
      if (w && ws.current?.readyState === WebSocket.OPEN) {
        ws.current.send(JSON.stringify({ type: "rtc", interview_id: w.interview_id, data: { kind: "stop" } }));
      }
      return null;
    });
  }, []);

  const watchTarget = useRef<string>("");
  function send(data: Record<string, unknown>) {
    if (ws.current?.readyState === WebSocket.OPEN && watchTarget.current) {
      ws.current.send(JSON.stringify({ type: "rtc", interview_id: watchTarget.current, data }));
    }
  }

  /** The candidate's browser answers a "watch" request with an offer carrying its screen. */
  async function onRtc(data: { kind: string; sdp?: string; candidate?: RTCIceCandidateInit }) {
    const conn = pc.current;
    if (!conn) return;
    if (data.kind === "offer" && data.sdp) {
      await conn.setRemoteDescription({ type: "offer", sdp: data.sdp });
      const answer = await conn.createAnswer();
      await conn.setLocalDescription(answer);
      send({ kind: "answer", sdp: answer.sdp });
    } else if (data.kind === "ice" && data.candidate) {
      await conn.addIceCandidate(data.candidate).catch(() => undefined);
    }
  }

  useEffect(() => {
    if (!allowed) return;
    api<Exam>(`/api/exams/${id}`).then(setExam).catch((e: Error) => setError(e.message));
    load();
    // Rows are pushed as they change; the slow poll below covers a dropped socket and keeps
    // the "Warning" chips (which fade with time) current.
    const poll = setInterval(load, 15_000);
    let closed = false;
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const sock = new WebSocket(`${proto}//${location.host}/api/ws/exam-board/${id}`);
      ws.current = sock;
      sock.onopen = () => sock.send(JSON.stringify({ csrf: session.csrf_token }));
      sock.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string) as
          | { type: "welcome"; ice_servers: RTCIceServer[] }
          | { type: "row"; row: SittingRow }
          | { type: "watch_refused"; interview_id: string }
          | { type: "rtc"; data: { kind: string; sdp?: string; candidate?: RTCIceCandidateInit } };
        if (msg.type === "welcome") {
          ice.current = msg.ice_servers ?? [];
          setLive(true);
        } else if (msg.type === "row") {
          setRows((prev) => {
            const list = prev ?? [];
            return list.some((r) => r.session_id === msg.row.session_id)
              ? list.map((r) => (r.session_id === msg.row.session_id ? msg.row : r))
              : [...list, msg.row];
          });
        } else if (msg.type === "watch_refused") {
          // Nothing was sent to the candidate and nothing was logged as watched.
          pc.current?.close();
          pc.current = null;
          setWatching(null);
          setError("This candidate is not sharing a screen right now, so there is nothing to watch.");
        } else if (msg.type === "rtc") void onRtc(msg.data);
      };
      sock.onclose = () => {
        setLive(false);
        if (!closed) setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      closed = true;
      clearInterval(poll);
      ws.current?.close();
      pc.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, id]);

  function watch(row: SittingRow) {
    stopWatching();
    watchTarget.current = row.interview_id;
    const conn = new RTCPeerConnection({ iceServers: ice.current });
    pc.current = conn;
    conn.addTransceiver("video", { direction: "recvonly" });
    conn.ontrack = (e) => {
      if (screen.current) {
        screen.current.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        void screen.current.play().catch(() => undefined);
      }
    };
    conn.onicecandidate = (e) => {
      if (e.candidate) send({ kind: "ice", candidate: e.candidate.toJSON() });
    };
    setWatching(row);
    send({ kind: "watch" });
  }

  async function run(path: string, body?: unknown) {
    setError("");
    setNote("");
    try {
      const row = await api<SittingRow>(path, { method: "POST", body });
      setRows((prev) => (prev ?? []).map((r) => (r.session_id === row.session_id ? row : r)));
      return row;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not do that");
      return null;
    }
  }

  const shown = useMemo(() => {
    const list = [...(rows ?? [])];
    if (byScore) list.sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1));
    return list;
  }, [rows, byScore]);

  if (!allowed) return <p className="text-sm text-muted">The live board is available to HR and admins.</p>;

  return (
    <div className="page-in space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <Link href="/dashboard/exams" className="text-sm text-ink-2 hover:underline">← Exams</Link>
          <h1 className="mt-2 font-display text-4xl">{exam?.title ?? "Exam"}</h1>
          <p className="mt-2 flex items-center gap-2 text-sm text-ink-2">
            <Badge tone={live ? "ok" : "neutral"}>{live ? "Live" : "Reconnecting…"}</Badge>
            Every event is a reason to look, never proof. Nothing here decides anything.
          </p>
        </div>
        <a href={`/api/exams/${id}/results.xlsx`} className="rounded-[10px] border border-line-strong bg-surface px-4 py-2 text-sm font-medium hover:bg-sunken">
          Download results (Excel)
        </a>
      </div>
      <ExamTabs id={id} groupRoom={Boolean(exam?.safeguards.group_room)} />
      <ErrorText>{error}</ErrorText>
      {note && <p role="status" className="fade-in rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">{note}</p>}
      {link && (
        <div role="status" className="card space-y-2 p-4 text-sm">
          <p>Private link for <strong>{link.name}</strong>. It is shown once, and earlier links for this candidate no longer work.</p>
          <input readOnly className="field font-mono text-xs" value={link.url} onFocus={(e) => e.currentTarget.select()} aria-label="Private link" />
          <Button variant="secondary" onClick={() => setLink(null)}>Done</Button>
        </div>
      )}

      <AddCandidates examId={id} assigned={new Set((rows ?? []).map((r) => r.candidate_id))} onAssigned={(msg) => { setNote(msg); load(); }} />

      {exam?.safeguards.look_away && rows && <AlertFeed rows={rows} />}

      <section aria-labelledby="board-title" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="board-title" className="font-display text-2xl">Candidates ({rows?.length ?? 0})</h2>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="accent-[var(--color-accent)]" checked={byScore} onChange={(e) => setByScore(e.target.checked)} />
            Sort by score <span className="text-muted">(sorting aid, not a decision)</span>
          </label>
        </div>
        {rows === null ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : rows.length === 0 ? (
          <div className="card p-8 text-center text-sm text-muted">No candidates have been given this exam yet.</div>
        ) : (
          <div className="card overflow-x-auto">
            <table className="w-full min-w-[78rem] text-left text-sm">
              <thead className="text-xs uppercase text-muted">
                <tr>
                  {["Candidate", "Session", "Status", "Consent", "Email approval", "Identity", "Screen", "Full screen", "Connection", "Focus changes", "Last event", "Started", "Ended", "Result", ""].map((h, i) => (
                    <th
                      key={h}
                      scope="col"
                      className={cx(
                        "whitespace-nowrap px-3 py-2 font-semibold",
                        // Fifteen columns do not fit a narrow window, so the table scrolls
                        // sideways and the candidate stays in view: without this you lose
                        // track of whose row you are reading.
                        i === 0 && "sticky left-0 z-10 bg-surface",
                      )}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.session_id} className="border-t border-line align-top">
                    <th scope="row" className="sticky left-0 z-10 bg-surface px-3 py-2 font-normal">
                      <Link href={`/dashboard/exams/sittings/${r.session_id}`} className="font-medium hover:underline">{r.candidate_name}</Link>
                      <span className="block text-xs text-muted">{r.candidate_email}</span>
                      <span className="block text-xs text-muted tabular" title="Candidate id">{r.candidate_id.slice(0, 8)}</span>
                    </th>
                    <td className="px-3 py-2 tabular" title={`Session id ${r.session_id}`}>{r.code}</td>
                    <td className="px-3 py-2">
                      <Badge tone={CHIP_TONE[r.chip] ?? "neutral"}>{r.chip_label}</Badge>
                      {(r.strict_warnings ?? 0) > 0 && <span className="mt-1 block text-xs font-semibold text-danger">{r.strict_warnings} strict {r.strict_warnings === 1 ? "warning" : "warnings"}</span>}
                      {r.needs_examiner && <span className="mt-1 block text-xs text-danger">Waiting for you to allow continuing</span>}
                      {r.termination && (
                        <span className="mt-1 block text-xs text-muted">
                          {LEFT_HOW[String(r.termination.reason)] ?? "Left the exam"} at {time(String(r.termination.left_at))}
                        </span>
                      )}
                      {r.resit_of_id && <span className="mt-1 block text-xs text-muted">New sitting (re-sit)</span>}
                      {r.resit_session_id ? (
                        <span className="mt-1 block text-xs text-ok">New sitting given</span>
                      ) : r.resit_requested_at ? (
                        <span className="mt-1 block max-w-56 text-xs text-warn">
                          Asked for a new sitting{r.resit_note ? `: “${r.resit_note}”` : ""}
                        </span>
                      ) : null}
                      {r.invitation_email && PRE_START.includes(r.state) && <span className="mt-1 block text-xs text-muted">Invitation email: {r.invitation_email}</span>}
                    </td>
                    <td className="px-3 py-2">{WORD[r.consent]}</td>
                    <td className="px-3 py-2">{WORD[r.email_approval]}</td>
                    <td className="px-3 py-2">{WORD[r.identity]}{r.identity_result && <span className="block text-xs text-muted">{r.identity_result.replaceAll("_", " ")}</span>}</td>
                    <td className="px-3 py-2">{WORD[r.screen_share]}</td>
                    <td className="px-3 py-2">{WORD[r.fullscreen]}</td>
                    <td className="px-3 py-2">{WORD[r.connection]}</td>
                    <td className="px-3 py-2 tabular">{r.focus_changes}</td>
                    <td className="px-3 py-2">{r.last_event ? <>{r.last_event.label}<span className="block text-xs text-muted">{time(r.last_event.at)}</span></> : "–"}</td>
                    <td className="whitespace-nowrap px-3 py-2">{time(r.started_at)}</td>
                    <td className="whitespace-nowrap px-3 py-2">{time(r.ended_at)}</td>
                    <td className="px-3 py-2">
                      {r.percent === null || r.percent === undefined ? "–" : (
                        <>{r.percent}%<span className="block text-xs text-muted">{r.awaiting_marking > 0 ? "Awaiting marking" : r.above_pass_mark ? "Above pass mark" : "Below pass mark"}</span></>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-col items-start gap-1">
                        {r.screen_share === "sharing" && (r.state === "active") && <RowButton onClick={() => watch(r)}>Watch screen</RowButton>}
                        {r.needs_examiner && <RowButton onClick={() => setAction({ kind: "allow-continue", row: r })}>Allow continuing</RowButton>}
                        {EXCEPTION_FOR[r.state] && <RowButton onClick={() => setAction({ kind: "exception", row: r, check: EXCEPTION_FOR[r.state] })}>Allow anyway</RowButton>}
                        {(r.state === "active" || r.state === "interrupted") && <RowButton onClick={() => setAction({ kind: "add-time", row: r })}>Add time</RowButton>}
                        {PRE_START.includes(r.state) && (
                          <>
                            <RowButton onClick={async () => { if (await run(`/api/exam-sittings/${r.session_id}/invite`)) setNote(`A new link is being emailed to ${r.candidate_name}.`); }}>Email a new link</RowButton>
                            <RowButton onClick={async () => {
                              try {
                                const l = await api<{ url: string }>(`/api/exam-sittings/${r.session_id}/link`, { method: "POST" });
                                setLink({ name: r.candidate_name, url: l.url });
                              } catch (e) { setError(e instanceof Error ? e.message : "Could not create a link"); }
                            }}>Copy a link</RowButton>
                          </>
                        )}
                        {r.state === "terminated" && !r.resit_session_id && <RowButton onClick={() => setAction({ kind: "resit", row: r })}>Give a new sitting</RowButton>}
                        {!["completed", "revoked", "submitted", "expired", "terminated"].includes(r.state) && <RowButton onClick={() => setAction({ kind: "revoke", row: r })}>Revoke</RowButton>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {watching && (
        <div role="dialog" aria-modal="true" aria-labelledby="watch-title" className="fade-in fixed inset-0 z-30 grid place-items-center bg-ink/60 p-5">
          <div className="pop-in card w-full max-w-5xl space-y-3 p-4">
            <div className="flex items-center justify-between gap-3">
              <h2 id="watch-title" className="font-display text-xl">{watching.candidate_name}: shared screen, live</h2>
              <Button variant="secondary" autoFocus onClick={stopWatching}>Stop watching</Button>
            </div>
            <video ref={screen} muted playsInline className="aspect-video w-full rounded-lg bg-ink" aria-label="The candidate's shared screen" />
            <p className="text-xs text-muted">Live only. This view is not recorded, and nothing is sent when nobody is watching.</p>
          </div>
        </div>
      )}

      {action && <ReasonDialog action={action} onClose={() => setAction(null)} onDone={async (reason, minutes) => {
        const sid = action.row.session_id;
        const ok =
          action.kind === "exception" ? await run(`/api/exam-sittings/${sid}/exception`, { check: action.check, reason })
          : action.kind === "add-time" ? await run(`/api/exam-sittings/${sid}/add-time`, { minutes, reason })
          : await run(`/api/exam-sittings/${sid}/${action.kind}`, action.kind === "resit" ? { reason, send_invitation: true } : { reason });
        if (ok) {
          setAction(null);
          if (action.kind === "resit") {
            setNote(`A new sitting was given to ${action.row.candidate_name}. Their new link is being emailed.`);
            load();
          }
        }
      }} />}
    </div>
  );
}

function RowButton({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="whitespace-nowrap rounded-md border border-line px-2 py-0.5 text-xs hover:bg-sunken">
      {children}
    </button>
  );
}

const ACTION_TEXT: Record<Action["kind"], [string, string]> = {
  exception: ["Allow this candidate to continue anyway?", "The step that could not be completed is skipped for this candidate. Your reason is kept in the audit log."],
  "allow-continue": ["Allow the exam to continue?", "The pause time for this exam was used up. The candidate still has to share their screen again."],
  "add-time": ["Add time to this exam?", "For an honest technical problem. The minutes and your reason are kept in the audit log."],
  revoke: ["Revoke this sitting?", "The candidate's link stops working and a running exam ends at once. This cannot be undone."],
  resit: ["Give this candidate a new sitting?", "Their ended sitting and its record stay as they are. A new, separate sitting is created and its link is emailed to them. Your reason is kept in the audit log."],
};

const LEFT_HOW: Record<string, string> = {
  fullscreen: "Left full screen",
  hidden: "Exam hidden or minimised",
  focus: "Another window in front",
  screen_share: "Screen sharing stopped",
  camera: "Camera stopped",
  microphone: "Microphone stopped",
};

function ReasonDialog({ action, onClose, onDone }: { action: Action; onClose: () => void; onDone: (reason: string, minutes: number) => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState(5);
  const [busy, setBusy] = useState(false);
  const [title, help] = ACTION_TEXT[action.kind];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    await onDone(reason, minutes);
    setBusy(false);
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="reason-title" className="fade-in fixed inset-0 z-30 grid place-items-center bg-ink/40 p-5">
      <form onSubmit={submit} className="pop-in card w-full max-w-md space-y-4 p-6">
        <h2 id="reason-title" className="font-display text-2xl">{title}</h2>
        <p className="text-sm text-ink-2">{action.row.candidate_name}. {help}</p>
        {action.kind === "add-time" && (
          <div>
            <label className="label" htmlFor="minutes">Minutes to add</label>
            <input id="minutes" className="field w-28" type="number" min={1} max={120} required value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />
          </div>
        )}
        <div>
          <label className="label" htmlFor="reason">Reason <span className="font-normal text-muted">(required)</span></label>
          <textarea id="reason" className="field min-h-20" required minLength={5} maxLength={1000} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        <div className="flex gap-2">
          <Button type="submit" busy={busy} variant={action.kind === "revoke" ? "danger" : "primary"}>Confirm</Button>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </div>
  );
}

function AddCandidates({ examId, assigned, onAssigned }: { examId: string; assigned: Set<string>; onAssigned: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [csv, setCsv] = useState("");
  const [preview, setPreview] = useState<CandidateImport | null>(null);
  const [sendEmails, setSendEmails] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const loadCandidates = useCallback(() => {
    api<Candidate[]>("/api/candidates").then(setCandidates).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (open) loadCandidates();
  }, [open, loadCandidates]);

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : "Could not do that");
  const available = candidates.filter((c) => !assigned.has(c.id) && !c.erased_at);

  async function addOne(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      const c = await api<Candidate>("/api/candidates", { method: "POST", body: { full_name: name, email } });
      setCandidates((cs) => [c, ...cs]);
      setPicked((p) => new Set(p).add(c.id));
      setName("");
      setEmail("");
    } catch (err) { fail(err); }
  }

  async function pickFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError("");
    setPreview(null);
    if (file.size > 1_000_000) return setError("The file is larger than 1 MB.");
    const text = await file.text();
    setCsv(text);
    try {
      setPreview(await api<CandidateImport>("/api/candidates/import", { method: "POST", body: { content: text } }));
    } catch (err) { fail(err); }
  }

  async function confirmImport() {
    setBusy(true);
    setError("");
    try {
      const r = await api<CandidateImport>("/api/candidates/import", { method: "POST", body: { content: csv, confirm: true } });
      setPicked((p) => new Set([...p, ...r.candidate_ids]));
      setPreview(null);
      setCsv("");
      loadCandidates();
    } catch (err) { fail(err); }
    setBusy(false);
  }

  async function assign() {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ assigned: number; already_assigned: number; emails_queued: number }>(
        `/api/exams/${examId}/assign`,
        { method: "POST", body: { candidate_ids: [...picked], send_invitations: sendEmails } },
      );
      setPicked(new Set());
      setOpen(false);
      onAssigned(`${r.assigned} ${r.assigned === 1 ? "candidate" : "candidates"} added${r.emails_queued ? `; ${r.emails_queued} invitation ${r.emails_queued === 1 ? "email is" : "emails are"} being sent` : ""}.`);
    } catch (err) { fail(err); }
    setBusy(false);
  }

  if (!open) return <Button onClick={() => setOpen(true)}>Add candidates</Button>;

  return (
    <section aria-labelledby="add-title" className="card space-y-5 p-6">
      <h2 id="add-title" className="font-display text-2xl">Add candidates to this exam</h2>
      <ErrorText>{error}</ErrorText>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-3">
          <p className="label">Choose candidates</p>
          {available.length === 0 ? <p className="text-sm text-muted">No other candidates yet. Add one or import a list.</p> : (
            <ul className="max-h-64 divide-y divide-line overflow-auto rounded-xl border border-line">
              {available.map((c) => (
                <li key={c.id}>
                  <label className={cx("flex cursor-pointer items-center gap-3 px-3 py-2 text-sm", picked.has(c.id) && "bg-accent-soft/50")}>
                    <input type="checkbox" className="accent-[var(--color-accent)]" checked={picked.has(c.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })} />
                    <span>{c.full_name}<span className="block text-xs text-muted">{c.email}</span></span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {available.length > 0 && <Button type="button" variant="ghost" onClick={() => setPicked(new Set(available.map((c) => c.id)))}>Select all {available.length}</Button>}
        </div>
        <div className="space-y-5">
          <form onSubmit={addOne} className="space-y-2">
            <p className="label">Add one candidate</p>
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <input aria-label="Full name" className="field" placeholder="Full name" required value={name} onChange={(e) => setName(e.target.value)} />
              <input aria-label="Email" className="field" type="email" placeholder="Email" required value={email} onChange={(e) => setEmail(e.target.value)} />
              <Button type="submit" variant="secondary">Add</Button>
            </div>
          </form>
          <div className="space-y-2">
            <label className="label" htmlFor="cand-csv">Import a list (CSV with columns name, email, position)</label>
            <input id="cand-csv" type="file" accept=".csv,text/csv" className="field" onChange={(e) => void pickFile(e)} />
            {preview && (
              <div className="space-y-2 text-sm">
                <p role="status"><strong>{preview.new}</strong> new, <strong>{preview.existing}</strong> already candidates{preview.invalid > 0 && <>, <strong className="text-danger">{preview.invalid}</strong> with errors. Fix the file and choose it again.</>}</p>
                <ul className="max-h-48 overflow-auto rounded-lg border border-line text-xs">
                  {preview.rows.map((r) => (
                    <li key={r.row} className="flex gap-2 border-b border-line px-2 py-1 last:border-0">
                      <span className="tabular w-8 text-muted">{r.row}</span>
                      <span className="flex-1">{r.full_name} · {r.email}{r.errors.length > 0 && <span className="block text-danger">{r.errors.join("; ")}</span>}</span>
                      <Badge tone={r.status === "error" ? "danger" : r.status === "new" ? "ok" : "neutral"}>{r.status === "existing" ? "already a candidate" : r.status}</Badge>
                    </li>
                  ))}
                </ul>
                {preview.invalid === 0 && <Button variant="secondary" busy={busy} onClick={() => void confirmImport()}>Import and select these {preview.rows.length}</Button>}
              </div>
            )}
          </div>
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="accent-[var(--color-accent)]" checked={sendEmails} onChange={(e) => setSendEmails(e.target.checked)} />
        Email each candidate their private link now
      </label>
      <div className="flex gap-2">
        <Button busy={busy} disabled={picked.size === 0} onClick={() => void assign()}>Add {picked.size} to this exam</Button>
        <Button variant="secondary" onClick={() => setOpen(false)}>Close</Button>
      </div>
    </section>
  );
}
