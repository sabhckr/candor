"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Badge,
  Button,
  cx,
  ErrorText,
  formatWhen,
  MODE_LABEL,
  NotYetBuilt,
  Provenance,
  relativeFromNow,
  StatusBadge,
} from "@/components/ui";
import {
  api,
  type AuditEvent,
  type InterviewDetail,
  type InterviewMode,
  type Notice,
  type NoticeBody,
  type Schemas,
  type SetupCheck,
} from "@/lib/api";
import { SetupChecksPicker } from "@/components/setup-checks-picker";
import { clock } from "@/lib/live/series";
import { orderedChecks, SETUP_CHECK_LABEL } from "@/lib/setup-checks";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

export function InterviewDetailPage() {
  const { id } = useParams<{ id: string }>();
  const session = useStaffSession();
  const hr = canManageHiring(session);
  const [iv, setIv] = useState<InterviewDetail | null>(null);
  const [notice, setNotice] = useState<NoticeBody | null>(null);
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [error, setError] = useState("");

  const fetchAll = useCallback(async () => {
    const [detail, n] = await Promise.all([
      api<InterviewDetail>(`/api/interviews/${id}`),
      api<Notice>("/api/notice/current"),
    ]);
    const events = hr ? await api<AuditEvent[]>(`/api/interviews/${id}/audit`) : [];
    return { detail, notice: n.body as unknown as NoticeBody, events };
  }, [id, hr]);

  const load = useCallback(() => {
    fetchAll()
      .then(({ detail, notice, events }) => {
        setIv(detail);
        setNotice(notice);
        setAudit(events);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load interview"));
  }, [fetchAll]);

  useEffect(load, [load]);

  if (error && !iv) return <ErrorText>{error}</ErrorText>;
  if (!iv || !notice) return <p className="text-sm text-muted">Loading…</p>;

  const closed = iv.status === "completed" || iv.status === "cancelled";

  return (
    <div className="space-y-6">
      <Link href="/dashboard" className="text-sm text-muted hover:text-ink">← Interviews</Link>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="eyebrow">{iv.job.title}</p>
          <h1 className="mt-1 font-display text-4xl">{iv.candidate.full_name}</h1>
          <p className="mt-2 text-sm text-ink-2 tabular">
            {formatWhen(iv.scheduled_start, { year: "numeric" })} · {iv.duration_minutes} min ·{" "}
            {MODE_LABEL[iv.mode]}
            <span className="text-muted"> · {relativeFromNow(iv.scheduled_start)}</span>
          </p>
          <p className="mt-1 text-sm text-muted">
            Interviewers: {iv.interviewers.map((p) => p.full_name).join(", ") || "none assigned"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={iv.status} />
          {hr && !closed && <CancelButton id={iv.id} onDone={load} />}
        </div>
      </header>
      <ErrorText>{error}</ErrorText>

      <div className="grid gap-6 lg:grid-cols-[1.35fr_1fr]">
        <div className="space-y-6">
          <Panel title="Interview room">
            <RoomPanel iv={iv} closed={closed} />
          </Panel>
          {iv.mode === "monitored" && <SetupChecksPanel key={(iv.setup_checks ?? []).join(",")} iv={iv} hr={hr} closed={closed} onChange={load} />}
          <ConsentPanel iv={iv} notice={notice} />
          <DevicePanel iv={iv} />
          {hr && audit.length > 0 && <AuditPanel events={audit} />}
        </div>
        <div className="space-y-6">
          {hr && <AccessPanel iv={iv} onChange={load} disabled={closed} />}
          <RequestsPanel iv={iv} hr={hr} onChange={load} />
        </div>
      </div>
    </div>
  );
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="card p-5" aria-label={title}>
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="font-display text-xl">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function CancelButton({ id, onDone }: { id: string; onDone: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!confirming)
    return <Button variant="ghost" onClick={() => setConfirming(true)}>Cancel interview</Button>;
  return (
    <span className="flex items-center gap-2 text-sm">
      Cancel and revoke the candidate’s link?
      <Button
        variant="danger"
        busy={busy}
        onClick={async () => {
          setBusy(true);
          await api(`/api/interviews/${id}/cancel`, { method: "POST" }).catch(() => undefined);
          onDone();
        }}
      >
        Yes, cancel
      </Button>
      <Button variant="ghost" onClick={() => setConfirming(false)}>Keep</Button>
    </span>
  );
}

// ------------------------------------------------------------------ access

function AccessPanel({ iv, onChange, disabled }: { iv: InterviewDetail; onChange: () => void; disabled: boolean }) {
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const active = iv.invitations.filter((i) => !i.revoked_at);

  async function issue() {
    setBusy(true);
    setError("");
    try {
      const r = await api<Schemas["InvitationCreatedOut"]>(`/api/interviews/${iv.id}/invitations`, { method: "POST" });
      setLink(r.url);
      setCopied(false);
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create link");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Candidate access">
      {link ? (
        <div className="space-y-2">
          <p className="text-sm text-ink-2">
            Send this private link to {iv.candidate.full_name}. It’s shown only once. Issuing a
            new link revokes this one.
          </p>
          <div className="flex gap-2">
            <input readOnly aria-label="Invitation link" className="field font-mono text-xs" value={link} onFocus={(e) => e.currentTarget.select()} />
            <Button
              variant="secondary"
              onClick={async () => {
                await navigator.clipboard.writeText(link);
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-ink-2">
          {active.length
            ? `A link is active until ${formatWhen(active[active.length - 1].expires_at)}.`
            : "No active invitation link."}
        </p>
      )}
      <ErrorText>{error}</ErrorText>
      {!disabled && (
        <Button className="mt-3" variant={active.length ? "secondary" : "primary"} busy={busy} onClick={issue}>
          {active.length ? "Issue a new link" : "Create invitation link"}
        </Button>
      )}
      {iv.invitations.length > 0 && (
        <ul className="mt-4 space-y-1 border-t border-line pt-3 text-xs text-muted">
          {iv.invitations.map((i) => (
            <li key={i.id} className="flex justify-between gap-2 tabular">
              <span>Issued {formatWhen(i.created_at)}</span>
              <span>
                {i.revoked_at ? "revoked" : i.first_opened_at ? `opened ${formatWhen(i.first_opened_at)}` : "not opened"}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-muted">
        Candor doesn’t send email in this build. Share the link through your usual channel.
      </p>
    </Panel>
  );
}

// ------------------------------------------------------------------ consent

const CONSENT_SUMMARY: Record<string, { label: string; tone: "ok" | "neutral" | "warn" }> = {
  granted: { label: "Agreed", tone: "ok" },
  updated: { label: "Agreed", tone: "ok" },
  declined: { label: "Asked for an alternative", tone: "warn" },
  withdrawn: { label: "Withdrawn", tone: "warn" },
};

function ConsentPanel({ iv, notice }: { iv: InterviewDetail; notice: NoticeBody }) {
  const c = iv.consent;
  const summary = c && (c.is_current ? CONSENT_SUMMARY[c.action] : { label: "Agreed to an older version", tone: "warn" as const });
  const inForce = !!c && c.is_current && (c.action === "granted" || c.action === "updated");
  return (
    <Panel
      title="Monitoring agreement"
      aside={c && <span className="text-xs text-muted">v{c.notice_version}</span>}
    >
      {!c ? (
        <p className="text-sm text-muted">The candidate hasn’t read the monitoring agreement yet. Nothing is monitored.</p>
      ) : (
        <>
          <p className="flex flex-wrap items-center gap-2 text-sm">
            {summary && <Badge tone={summary.tone}>{summary.label}</Badge>}
            <span className="text-muted tabular">{formatWhen(c.recorded_at)}</span>
          </p>
          {inForce ? (
            <ul className="mt-3 grid gap-x-4 gap-y-1 text-sm text-ink-2 sm:grid-cols-2">
              {notice.categories.filter((cat) => !cat.setup_check || (iv.setup_checks ?? []).includes(cat.key)).map((cat) => {
                const off = iv.mode === "standard" && cat.key !== "live_video" && cat.key !== "live_audio";
                return (
                  <li key={cat.key} className={off ? "text-muted line-through" : undefined}>
                    {cat.title}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-ink-2">
              No monitoring will run.{" "}
              {c.is_current ? "Arrange an alternative with the candidate." : "The candidate must agree to the current version first."}
            </p>
          )}
          {inForce && iv.mode === "standard" && (
            <p className="mt-3 rounded-lg bg-sunken px-3 py-2 text-xs text-ink-2">
              Video-only interview: the live call runs, but no observation, transcript, AI
              summaries or recording.
            </p>
          )}
          <details className="mt-4 text-sm">
            <summary className="cursor-pointer text-muted">History ({iv.consent_history.length})</summary>
            <ol className="mt-2 space-y-1 text-xs text-ink-2">
              {iv.consent_history.map((h) => (
                <li key={h.id} className="tabular">
                  {formatWhen(h.created_at)}: <span className="font-medium">{h.action}</span>
                  <span className="ml-2 font-mono text-muted">notice {h.notice_sha256.slice(0, 10)}</span>
                </li>
              ))}
            </ol>
          </details>
        </>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ device check

type CheckResults = Schemas["DeviceCheckIn"];

function DevicePanel({ iv }: { iv: InterviewDetail }) {
  const last = iv.device_checks[iv.device_checks.length - 1];
  const r = last?.results as unknown as CheckResults | undefined;
  return (
    <Panel title="Device check" aside={<Provenance kind="measured" />}>
      {!last || !r ? (
        <p className="text-sm text-muted">Not run yet.</p>
      ) : (
        <>
          <p className="mb-3 text-sm">
            <Badge tone={last.ready ? "ok" : "warn"}>{last.ready ? "Ready to join" : "Needs attention"}</Badge>
            <span className="ml-2 text-xs text-muted">{formatWhen(last.created_at)}</span>
          </p>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm md:grid-cols-4">
            <Metric k="Camera" v={r.camera.status} sub={r.camera.width ? `${r.camera.width}×${r.camera.height}` : undefined} />
            <Metric k="Lighting" v={r.camera.lighting ?? "unknown"} sub={r.camera.mean_luminance != null ? `luma ${Math.round(r.camera.mean_luminance)}` : undefined} />
            <Metric k="Microphone" v={r.microphone.status} sub={r.microphone.noise_floor_dbfs != null ? `floor ${Math.round(r.microphone.noise_floor_dbfs)} dBFS` : undefined} />
            <Metric k="Network" v={r.network.status} sub={r.network.rtt_ms != null ? `${Math.round(r.network.rtt_ms)} ms` : undefined} />
          </dl>
          {r.accessibility_notes && (
            <p className="mt-4 rounded-lg bg-sunken px-3 py-2 text-sm">
              <span className="eyebrow mr-2">Candidate note</span>
              {r.accessibility_notes}
            </p>
          )}
        </>
      )}
    </Panel>
  );
}

function Metric({ k, v, sub }: { k: string; v: string; sub?: string }) {
  const good = v === "ok";
  return (
    <div>
      <dt className="text-xs text-muted">{k}</dt>
      <dd className={cx("font-medium capitalize", good ? "text-ok" : v === "unknown" ? "text-muted" : "text-warn")}>{v}</dd>
      {sub && <dd className="text-xs text-muted tabular">{sub}</dd>}
    </div>
  );
}

// ------------------------------------------------------------------ requests

const KIND_LABEL: Record<string, string> = {
  decline_monitoring: "Alternative to monitoring",
  accessibility: "Accessibility",
  reschedule: "Reschedule",
  other: "Other",
};

function RequestsPanel({ iv, hr, onChange }: { iv: InterviewDetail; hr: boolean; onChange: () => void }) {
  const items = iv.accommodations;
  return (
    <Panel title="Requests">
      {items.length === 0 && iv.data_requests.length === 0 ? (
        <p className="text-sm text-muted">No requests from the candidate.</p>
      ) : (
        <ul className="space-y-4">
          {items.map((a) => (
            <li key={a.id} className="rounded-xl border border-line p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{KIND_LABEL[a.kind]}</span>
                <Badge tone={a.status === "resolved" ? "ok" : a.status === "acknowledged" ? "info" : "warn"}>{a.status}</Badge>
              </div>
              {a.details && <p className="mt-1.5 whitespace-pre-wrap text-sm text-ink-2">{a.details}</p>}
              {a.resolution_note && (
                <p className="mt-2 text-sm"><Provenance kind="human" /> <span className="ml-1">{a.resolution_note}</span></p>
              )}
              {hr && a.status !== "resolved" && <ResolveForm id={a.id} currentMode={iv.mode} onDone={onChange} />}
            </li>
          ))}
          {iv.data_requests.map((d) => (
            <li key={d.id} className="rounded-xl border border-line p-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="font-medium">Data {d.kind} request</span>
                <Badge tone="warn">{d.status}</Badge>
              </div>
              <div className="mt-2">
                <NotYetBuilt title="Erasure and export workflow">
                  Requests are recorded and audited. The tooling to fulfil them is a Phase 2
                  follow-up; handle them manually until then.
                </NotYetBuilt>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ResolveForm({ id, currentMode, onDone }: { id: string; currentMode: InterviewMode; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<InterviewMode | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send(status: "acknowledged" | "resolved") {
    setBusy(true);
    setError("");
    try {
      await api(`/api/accommodations/${id}/resolve`, {
        method: "POST",
        body: { status, note, new_mode: mode || null },
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update");
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-2 border-t border-line pt-3">
      <label className="label" htmlFor={`note-${id}`}>Reply to candidate</label>
      <textarea id={`note-${id}`} className="field min-h-16 text-sm" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Happy to do this by phone. We’ll call you at the scheduled time." />
      <label className="label" htmlFor={`mode-${id}`}>Change format</label>
      <select id={`mode-${id}`} className="field text-sm" value={mode} onChange={(e) => setMode(e.target.value as InterviewMode | "")}>
        <option value="">Keep {MODE_LABEL[currentMode].toLowerCase()}</option>
        {(["monitored", "standard", "alternative"] as const).filter((m) => m !== currentMode).map((m) => (
          <option key={m} value={m}>{MODE_LABEL[m]}</option>
        ))}
      </select>
      <ErrorText>{error}</ErrorText>
      <div className="flex gap-2">
        <Button busy={busy} onClick={() => send("resolved")}>Resolve</Button>
        <Button variant="secondary" disabled={busy} onClick={() => send("acknowledged")}>Acknowledge</Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ audit

function AuditPanel({ events }: { events: AuditEvent[] }) {
  return (
    <Panel title="Audit trail" aside={<span className="text-xs text-muted">hash-chained</span>}>
      <ol className="space-y-1.5 text-xs">
        {events.map((e) => (
          <li key={e.seq} className="grid grid-cols-[3rem_9rem_1fr] gap-2 tabular">
            <span className="text-muted">#{e.seq}</span>
            <span className="text-muted">{formatWhen(e.created_at)}</span>
            <span>
              <span className="font-mono">{e.action}</span>
              <span className="ml-2 text-muted">by {e.actor_type}</span>
            </span>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

type LiveSessionOut = Schemas["LiveSessionOut"];

const END_TEXT: Record<string, string> = {
  completed: "Ended by an interviewer",
  consent_withdrawn: "Ended: the candidate withdrew their agreement",
  abandoned: "Closed without finishing",
};

function RoomPanel({ iv, closed }: { iv: InterviewDetail; closed: boolean }) {
  const router = useRouter();
  const [rooms, setRooms] = useState<LiveSessionOut[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<LiveSessionOut[]>(`/api/interviews/${iv.id}/live`).then(setRooms, (e: Error) => setError(e.message));
  }, [iv.id, iv.status]);

  const open = rooms?.find((r) => r.status === "open");
  const past = (rooms ?? []).filter((r) => r.status === "ended").reverse();
  const blocked =
    iv.mode === "alternative"
      ? "This interview uses an alternative arrangement, so there’s no monitored room."
      : !iv.consent || iv.status === "consent_declined"
        ? "The room can open once the candidate has agreed to the monitoring agreement."
        : null;

  async function openRoom() {
    setBusy(true);
    setError("");
    try {
      const r = await api<LiveSessionOut>(`/api/interviews/${iv.id}/live`, { method: "POST" });
      router.push(`/dashboard/live/${r.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open the room");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      {open ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg bg-accent-soft px-3 py-2.5">
          <span className="font-medium text-accent-strong">The room is open</span>
          <span className="text-ink-2">{open.candidate_joined_at ? "The candidate has joined." : "Waiting for the candidate."}</span>
          <Link href={`/dashboard/live/${open.id}`} className="ml-auto inline-flex items-center rounded-[10px] bg-accent px-4 py-2 font-medium text-white hover:bg-accent-strong">Join the room</Link>
        </div>
      ) : closed ? (
        <p className="text-muted">This interview is closed.</p>
      ) : blocked ? (
        <p className="text-muted">{blocked}</p>
      ) : (
        <div className="space-y-2">
          <p className="text-ink-2">
            Opening the room lets the candidate join from their waiting room. Nothing on their
            device switches on until they press Join, and only what their agreement covers.
          </p>
          <Button onClick={() => void openRoom()} busy={busy}>Open the interview room</Button>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      {past.length > 0 && (
        <div>
          <h3 className="eyebrow mb-1.5">Past sessions</h3>
          <ul className="divide-y divide-line rounded-lg border border-line">
            {past.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span>{formatWhen(r.started_at)}</span>
                {r.ended_at && <span className="text-muted tabular-nums">{clock(new Date(r.ended_at).getTime() - new Date(r.started_at).getTime())}</span>}
                <span className="text-xs text-muted">{END_TEXT[r.end_reason ?? ""] ?? ""}</span>
                <Link href={`/dashboard/live/${r.id}/replay`} className="ml-auto text-accent hover:underline">Replay and review</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ setup checks

function SetupChecksPanel({ iv, hr, closed, onChange }: { iv: InterviewDetail; hr: boolean; closed: boolean; onChange: () => void }) {
  const saved = orderedChecks(iv.setup_checks ?? []);
  const [draft, setDraft] = useState<SetupCheck[]>(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const savedKey = saved.join(",");
  const changed = draft.join(",") !== savedKey;
  const agreed = !!iv.consent && iv.consent.is_current && (iv.consent.action === "granted" || iv.consent.action === "updated");

  async function save() {
    setBusy(true);
    setError("");
    try {
      await api(`/api/interviews/${iv.id}/setup-checks`, { method: "PUT", body: { setup_checks: draft } });
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    } finally {
      setBusy(false);
    }
  }

  if (!hr || closed) {
    return (
      <Panel title="Setup checks">
        <p className="text-sm text-ink-2">
          {saved.length ? saved.map((k) => SETUP_CHECK_LABEL[k]).join(", ") : "None. Only the standard monitoring runs."}
        </p>
      </Panel>
    );
  }
  return (
    <Panel title="Setup checks" aside={<span className="text-xs text-muted">optional</span>}>
      <div className="space-y-3 text-sm">
        <p className="text-muted">
          Each check you turn on is added to the candidate’s agreement and produces events
          with durations, never a judgement.
        </p>
        <SetupChecksPicker value={draft} onChange={setDraft} disabled={busy} />
        {changed && agreed && (
          <p role="status" className="rounded-lg bg-warn-soft px-3 py-2 text-ink">
            The candidate has already agreed. Saving asks them to read and agree to the
            updated agreement before the room can open.
          </p>
        )}
        <ErrorText>{error}</ErrorText>
        {changed && (
          <div className="flex gap-2">
            <Button onClick={() => void save()} busy={busy}>Save setup checks</Button>
            <Button variant="secondary" disabled={busy} onClick={() => setDraft(saved)}>Undo</Button>
          </div>
        )}
      </div>
    </Panel>
  );
}
