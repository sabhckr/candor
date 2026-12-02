"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ApproximateBanner } from "@/components/live/badges";
import { ObservationFeed, NoteComposer } from "@/components/live/feed";
import { AudioPanel, GazePanel, HandsPanel, HeadPosturePanel, TranscriptPanel, VisibilityPanel, type SignalView } from "@/components/live/panels";
import { Timeline } from "@/components/live/timeline";
import { Badge, Button, cx, ErrorText } from "@/components/ui";
import { SCOPE_LABEL } from "@/lib/live/protocol";
import { clock } from "@/lib/live/series";
import { StaffRoom, type StaffSnapshot } from "@/lib/live/staff-room";
import { useStaffSession } from "@/lib/staff-session";

function Video({ stream, muted, mirrored, className, label }: { stream: MediaStream; muted?: boolean; mirrored?: boolean; className?: string; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (v && v.srcObject !== stream) {
      v.srcObject = stream;
      void v.play().catch(() => undefined);
    }
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted={muted} aria-label={label} className={cx("bg-ink object-contain", mirrored && "-scale-x-100", className)} />;
}

export function LiveRoomPage() {
  const { sid } = useParams<{ sid: string }>();
  const session = useStaffSession();
  const roomRef = useRef<StaffRoom | null>(null);
  const [snap, setSnap] = useState<StaffSnapshot | null>(null);
  const [joinWith, setJoinWith] = useState<null | "media" | "observe">(null);
  const [now, setNow] = useState(0);
  const [range, setRange] = useState<"5m" | "all">("5m");
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState("");
  const [camOn, setCamOn] = useState(true);
  const [micOn, setMicOn] = useState(true);

  useEffect(() => {
    if (!joinWith) return;
    const room = new StaffRoom(sid, session.csrf_token, setSnap);
    roomRef.current = room;
    void room.join(joinWith === "media");
    const tick = window.setInterval(() => setNow(room.now()), 500);
    return () => {
      clearInterval(tick);
      room.teardown();
      roomRef.current = null;
    };
  }, [joinWith, sid, session.csrf_token]);

  if (!joinWith || !snap) {
    return (
      <div className="mx-auto max-w-xl space-y-5">
        <Link href="/dashboard" className="text-sm text-accent hover:underline">← Interviews</Link>
        <div className="card space-y-4 p-6">
          <h1 className="font-display text-3xl">Join the interview room</h1>
          <p className="text-ink-2">
            You’ll see the candidate’s video alongside the measurements, transcript and
            observations their agreement allows. Your own camera and microphone are sent to
            the candidate only if you join with them.
          </p>
          <ApproximateBanner />
          <div className="flex flex-wrap gap-3">
            <Button onClick={() => setJoinWith("media")} busy={joinWith === "media"}>Join with camera and microphone</Button>
            <Button variant="secondary" onClick={() => setJoinWith("observe")} busy={joinWith === "observe"}>Join to observe only</Button>
          </div>
        </div>
      </div>
    );
  }

  const room = roomRef.current;
  const candidatePeer = snap.peers.find((p) => p.role === "candidate");
  const candidate = snap.remotes.find((r) => r.peer.role === "candidate");
  const others = snap.remotes.filter((r) => r.peer.role !== "candidate");
  const at = now;
  const view: SignalView = { scopes: snap.scopes, visual: snap.visual, audio: snap.audio, tracking: snap.tracking, at, live: true };
  const start = range === "5m" ? Math.max(0, at - 300_000) : 0;
  const active = Object.entries(snap.scopes).filter(([, v]) => v).map(([k]) => SCOPE_LABEL[k] ?? k);

  if (snap.status === "error" || snap.status === "ended" || snap.status === "lost") {
    return (
      <div className="mx-auto max-w-xl space-y-4">
        <div className="card space-y-3 p-6" role="status">
          <h1 className="font-display text-3xl">
            {snap.status === "ended" ? (snap.endedReason === "consent_withdrawn" ? "The candidate withdrew their agreement" : "The interview has ended") : snap.status === "lost" ? "Connection lost" : "Could not join"}
          </h1>
          <p className="text-ink-2">
            {snap.status === "ended" && snap.endedReason === "consent_withdrawn"
              ? "All monitoring stopped at once. Please arrange an alternative interview with the candidate; withdrawing must not count against them."
              : snap.status === "ended"
                ? "Everything has stopped. You can review the session in the replay."
                : snap.error ?? "The connection to the room was lost."}
          </p>
          <div className="flex flex-wrap gap-3">
            {(snap.status === "lost" || snap.status === "error") && <Button onClick={() => { setSnap(null); setJoinWith(null); }}>Try again</Button>}
            <Link href={`/dashboard/live/${sid}/replay`} className="inline-flex items-center rounded-[10px] border border-line-strong bg-surface px-4 py-2 text-sm font-medium hover:bg-sunken">Open replay</Link>
            {snap.meta && <Link href={`/dashboard/interviews/${snap.meta.session.interview_id}`} className="inline-flex items-center px-2 text-sm text-accent hover:underline">Back to the interview</Link>}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {snap.meta && <Link href={`/dashboard/interviews/${snap.meta.session.interview_id}`} className="text-sm text-accent hover:underline">← Interview</Link>}
        <h1 className="font-display text-2xl">{snap.meta?.candidate_name ?? "Interview room"}</h1>
        <Badge tone={candidatePeer ? "ok" : "neutral"}>
          <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
          {candidatePeer ? "Candidate in the room" : "Candidate not connected"}
        </Badge>
        <span className="font-mono text-sm tabular-nums text-ink-2" title="Time since the room opened">{clock(at)}</span>
        <span className="text-xs text-muted">Agreed: {active.join(" · ") || "nothing"}</span>
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {confirmEnd ? (
            <>
              <span className="text-sm">End for everyone?</span>
              <Button
                variant="danger"
                busy={ending}
                onClick={async () => {
                  setEnding(true);
                  setEndError("");
                  try {
                    await room?.end();
                  } catch (e) {
                    setEndError(e instanceof Error ? e.message : "Could not end the interview");
                  } finally {
                    setEnding(false);
                    setConfirmEnd(false);
                  }
                }}
              >
                End interview
              </Button>
              <Button variant="ghost" onClick={() => setConfirmEnd(false)}>Cancel</Button>
            </>
          ) : (
            <Button variant="danger" onClick={() => setConfirmEnd(true)}>End interview</Button>
          )}
        </span>
      </header>
      <ErrorText>{endError}</ErrorText>
      <ApproximateBanner />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-4">
          <div className="relative overflow-hidden rounded-2xl bg-ink">
            <div className="aspect-video w-full">
              {candidate && candidate.stream.getTracks().length > 0 ? (
                <Video stream={candidate.stream} label="Candidate’s video" className="size-full" />
              ) : (
                <div className="flex size-full items-center justify-center p-6 text-center text-paper/80">
                  {snap.status === "connecting" ? "Joining…" : candidatePeer ? "Connecting to the candidate’s video…" : "Waiting for the candidate to join. They’ll see a Join button in their waiting room."}
                </div>
              )}
            </div>
            {candidatePeer && <span className="absolute left-3 top-3 rounded bg-ink/70 px-2 py-0.5 text-xs text-paper">{candidatePeer.name}</span>}
            <div className="absolute bottom-3 right-3 flex gap-2">
              {others.map((o) => (
                <div key={o.peer.id} className="relative w-32 overflow-hidden rounded-lg border border-paper/30">
                  <Video stream={o.stream} label={`${o.peer.name}’s video`} className="aspect-[4/3] w-full object-cover" />
                  <span className="absolute bottom-1 left-1 rounded bg-ink/70 px-1 text-[0.625rem] text-paper">{o.peer.name}</span>
                </div>
              ))}
              {snap.local && (
                <div className="relative w-32 overflow-hidden rounded-lg border border-paper/30">
                  <Video stream={snap.local} muted mirrored label="Your camera" className={cx("aspect-[4/3] w-full object-cover", !camOn && "opacity-0")} />
                  <span className="absolute bottom-1 left-1 rounded bg-ink/70 px-1 text-[0.625rem] text-paper">You</span>
                </div>
              )}
            </div>
          </div>
          {snap.local && (
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => { room?.setMedia("video", !camOn); setCamOn(!camOn); }}>{camOn ? "Turn camera off" : "Turn camera on"}</Button>
              <Button variant="secondary" onClick={() => { room?.setMedia("audio", !micOn); setMicOn(!micOn); }}>{micOn ? "Mute" : "Unmute"}</Button>
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            <VisibilityPanel v={view} />
            <GazePanel v={view} />
            <HeadPosturePanel v={view} />
            <HandsPanel v={view} />
            <AudioPanel v={view} />
            <TranscriptPanel
              segments={snap.transcript}
              scopes={snap.scopes}
              capability={snap.capabilities ? { status: snap.capabilities.transcription, detail: snap.capabilities.transcription_detail } : null}
              at={at}
              live
            />
          </div>

          <section className="card p-4" aria-labelledby="tl">
            <div className="mb-3 flex items-center justify-between">
              <h2 id="tl" className="text-sm font-semibold">Synchronized timeline</h2>
              <div className="flex gap-1 text-xs" role="group" aria-label="Timeline range">
                {(["5m", "all"] as const).map((r) => (
                  <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)} className={cx("rounded px-2 py-0.5", range === r ? "bg-ink text-paper" : "text-ink-2 hover:bg-sunken")}>
                    {r === "5m" ? "Last 5 min" : "Whole session"}
                  </button>
                ))}
              </div>
            </div>
            <Timeline visual={snap.visual} audio={snap.audio} transcript={snap.transcript} observations={snap.observations} start={start} end={Math.max(at, start + 60_000)} cursor={at} />
          </section>
        </div>

        <aside className="xl:sticky xl:top-4 xl:self-start">
          <section className="card flex max-h-[calc(100vh-2rem)] flex-col p-4" aria-labelledby="feed">
            <h2 id="feed" className="text-sm font-semibold">Observation feed</h2>
            <p className="mb-3 text-[0.6875rem] text-muted">
              Newest first. AI descriptions:{" "}
              {snap.capabilities?.ai_descriptions === "available" ? "on (every minute, from measurements and transcript only)" : (snap.capabilities?.ai_detail ?? "unknown")}
              {!snap.scopes.ai_descriptions && " Not covered by this candidate’s agreement."}
            </p>
            <NoteComposer categories={snap.categories} now={() => room?.now() ?? at} onSubmit={(n) => room ? room.note(n) : Promise.resolve()} />
            <div className="mt-4 flex min-h-0 flex-1 flex-col border-t border-line pt-3">
              <ObservationFeed observations={snap.observations} categories={snap.categories} onReview={(o, s) => room ? room.review(o, s) : Promise.resolve()} />
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
