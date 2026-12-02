"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorText, formatWhen, MODE_LABEL } from "@/components/ui";
import { JoinCard } from "@/components/candidate/interview-room";
import { api, type Portal, type Schemas } from "@/lib/api";

const ENABLED_LABEL: Record<string, string> = {
  live_video: "Live camera",
  live_audio: "Live microphone",
  transcription: "Transcript",
  visual_observation: "Visual observation",
  audio_observation: "Audio observation",
  ai_descriptions: "AI-written summaries",
  session_recording: "Recording",
};

function useCountdown(iso: string) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  const mins = Math.round((new Date(iso).getTime() - now) / 60000);
  if (mins > 120) return `in ${Math.round(mins / 60)} hours`;
  if (mins > 1) return `in ${mins} minutes`;
  if (mins >= -1) return "now";
  return `${-mins} minutes ago`;
}

export function WaitingRoom({ portal, onRecheck, onAccommodation, onJoin }: { portal: Portal; onRecheck: () => void; onAccommodation: () => void; onJoin: () => void }) {
  const when = useCountdown(portal.scheduled_start);
  const enabled = portal.mode === "alternative"
    ? []
    : Object.entries(portal.consent?.decisions ?? {}).filter(([, v]) => v).map(([k]) => k);
  // Video-only interviews carry live media and nothing else, whatever was agreed.
  const analyticsOff = portal.mode === "standard";
  const active = analyticsOff ? enabled.filter((k) => k === "live_video" || k === "live_audio") : enabled;

  return (
    <div className="space-y-6">
      <div className="card overflow-hidden">
        <div className="bg-ink px-6 py-8 text-paper">
          <p className="eyebrow !text-paper/60">Waiting room</p>
          <h1 className="mt-2 font-display text-4xl">You’re all set.</h1>
          <p className="mt-2 text-paper/80">
            Your interview starts <strong className="font-semibold text-paper">{when}</strong>,{" "}
            {formatWhen(portal.scheduled_start, { timeZoneName: "short" })}.
          </p>
        </div>
        <dl className="grid gap-4 p-6 sm:grid-cols-3">
          <div>
            <dt className="eyebrow">Role</dt>
            <dd className="mt-1">{portal.job_title}</dd>
          </div>
          <div>
            <dt className="eyebrow">Interviewers</dt>
            <dd className="mt-1">{portal.interviewer_names.join(", ") || "To be confirmed"}</dd>
          </div>
          <div>
            <dt className="eyebrow">Format</dt>
            <dd className="mt-1">{MODE_LABEL[portal.mode]}</dd>
          </div>
        </dl>
      </div>

      {portal.mode !== "alternative" && (
        <section className="card p-5">
          <h2 className="font-medium">What will be on during the interview</h2>
          <ul className="mt-3 flex flex-wrap gap-2">
            {active.map((k) => (
              <li key={k}><Badge tone="accent">{ENABLED_LABEL[k] ?? k}</Badge></li>
            ))}
          </ul>
          {analyticsOff && (
            <p className="mt-3 text-sm text-muted">
              This is a video-only interview: just the live call, with no observation,
              transcript, AI summaries or recording.
            </p>
          )}
          <p className="mt-3 text-sm text-ink-2">
            Your camera is off now. It turns on only when you join the interview.{" "}
            <Link href="/join/privacy" className="text-accent underline">Your agreement and privacy</Link>
          </p>
        </section>
      )}

      {portal.mode === "alternative" ? (
        <p className="card p-5 text-sm text-ink-2">
          You’ve agreed an alternative arrangement with the hiring team. They’ll contact you as
          agreed. You don’t need to keep this page open.
        </p>
      ) : portal.live_session_open ? (
        <JoinCard onJoin={onJoin} />
      ) : (
        <p className="card p-5 text-sm text-ink-2" aria-live="polite">
          The interview room opens when your interviewer starts the interview. This page
          updates on its own, and a <strong className="font-medium">Join interview</strong>{" "}
          button will appear here.
        </p>
      )}

      {portal.accommodations.some((a) => a.resolution_note) && (
        <section className="card p-5" aria-labelledby="replies">
          <h2 id="replies" className="font-medium">Replies from the hiring team</h2>
          <ul className="mt-2 space-y-2 text-sm">
            {portal.accommodations.filter((a) => a.resolution_note).map((a) => (
              <li key={a.id} className="rounded-lg bg-sunken px-3 py-2">
                {a.resolution_note}
                {a.resolved_at && <span className="ml-2 text-xs text-muted">{formatWhen(a.resolved_at)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex flex-wrap gap-3">
        {portal.mode !== "alternative" && <Button variant="secondary" onClick={onRecheck}>Re-run device check</Button>}
        <Button variant="ghost" onClick={onAccommodation}>Request an adjustment</Button>
      </div>
      <p className="text-xs text-muted" aria-live="polite">This page refreshes itself; there’s no need to reload.</p>
    </div>
  );
}

const KINDS = [
  { value: "decline_monitoring", label: "An alternative to a monitored video interview" },
  { value: "accessibility", label: "An accessibility adjustment" },
  { value: "reschedule", label: "A different time" },
  { value: "other", label: "Something else" },
] as const;

export function AccommodationStep({ portal, declined, onBack, onSubmitted, onReconsider }: {
  portal: Portal;
  declined: boolean;
  onBack?: () => void;
  onSubmitted: () => void;
  onReconsider?: () => void;
}) {
  const [kind, setKind] = useState<Schemas["AccommodationKind"]>(declined ? "decline_monitoring" : "accessibility");
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const open = portal.accommodations.filter((a) => a.status !== "resolved");
  const resolved = portal.accommodations.filter((a) => a.status === "resolved");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/api/candidate/accommodations", { method: "POST", body: { kind, details } });
      setDetails("");
      setSent(true);
      onSubmitted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send your request");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-4xl leading-tight">
          {declined ? "Let’s find another way" : "Request an adjustment"}
        </h1>
        <p className="mt-2 text-ink-2">
          {declined
            ? "You asked for an alternative to the monitored interview. That’s fine. Tell the hiring team what would work for you, for example a phone call, an in-person interview or a video call without any observation. Choosing this doesn’t count against you."
            : "Tell the hiring team what would help. Requests go only to the people organising your interview."}
        </p>
      </div>

      {(open.length > 0 || resolved.length > 0) && (
        <ul className="space-y-2">
          {[...open, ...resolved].map((a) => (
            <li key={a.id} className="card p-4 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{KINDS.find((k) => k.value === a.kind)?.label}</span>
                <Badge tone={a.status === "resolved" ? "ok" : "info"}>
                  {a.status === "open" ? "Sent" : a.status === "acknowledged" ? "Seen by the team" : "Answered"}
                </Badge>
              </div>
              {a.details && <p className="mt-1 text-ink-2">{a.details}</p>}
              {a.resolution_note && <p className="mt-2 rounded-lg bg-sunken px-3 py-2"><span className="text-muted">Reply: </span>{a.resolution_note}</p>}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={submit} className="card space-y-4 p-5">
        <fieldset>
          <legend className="label">What do you need?</legend>
          <div className="space-y-1.5">
            {KINDS.map((k) => (
              <label key={k.value} className="flex items-center gap-2 text-sm">
                <input type="radio" name="kind" value={k.value} checked={kind === k.value} onChange={() => setKind(k.value)} className="accent-[var(--color-accent)]" />
                {k.label}
              </label>
            ))}
          </div>
        </fieldset>
        <div>
          <label className="label" htmlFor="details">Details <span className="font-normal text-muted">(share only what you’re comfortable with)</span></label>
          <textarea id="details" className="field min-h-24" maxLength={2000} value={details} onChange={(e) => setDetails(e.target.value)} />
        </div>
        <ErrorText>{error}</ErrorText>
        {sent && (
          <p role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">
            Sent. The hiring team will reply here. This page updates on its own.
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" busy={busy}>Send request</Button>
          {onBack && <Button type="button" variant="ghost" onClick={onBack}>Back</Button>}
        </div>
      </form>

      {declined && onReconsider && (
        <p className="text-sm text-ink-2">
          Changed your mind?{" "}
          <button className="text-accent underline" onClick={onReconsider}>Review the monitoring agreement again</button>
        </p>
      )}
    </div>
  );
}
