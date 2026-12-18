"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { DevicePanel, EyeCloseups, EyesPanel, GazeCheckPanel, GazeDirectionPanel, SoundDirectionPanel, TurnTakingPanel, VideoOverlay, type Layers } from "@/components/live/advanced";
import { ApproximateBanner } from "@/components/live/badges";
import { SetupChecksPanel } from "@/components/live/setup-panel";
import { ObservationFeed, NoteComposer } from "@/components/live/feed";
import { AudioPanel, HandsPanel, HeadPosturePanel, TranscriptPanel, VisibilityPanel, type SignalView } from "@/components/live/panels";
import { Timeline } from "@/components/live/timeline";
import { Badge, Button, cx, ErrorText } from "@/components/ui";
import { SCOPE_LABEL } from "@/lib/live/protocol";
import { clock } from "@/lib/live/series";
import { OverlayBuffer } from "@/lib/live/overlay-buffer";
import { connectionNotice } from "@/lib/live/connection";
import { StaffRoom, type StaffSnapshot } from "@/lib/live/staff-room";
import { useStaffSession } from "@/lib/staff-session";

function Video({ stream, muted, mirrored, className, label, videoRef }: { stream: MediaStream; muted?: boolean; mirrored?: boolean; className?: string; label: string; videoRef?: RefObject<HTMLVideoElement | null> }) {
  const own = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? own;
  useEffect(() => {
    const v = ref.current;
    if (v && v.srcObject !== stream) {
      v.srcObject = stream;
      void v.play().catch(() => undefined);
    }
  }, [stream, ref]);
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
  const [layers, setLayers] = useState<Layers>({ eyes: true, gaze: true, hands: true, body: true });
  const candidateVideo = useRef<HTMLVideoElement>(null);
  // Landmark frames arrive 12 times a second: kept outside React state, owned by the page.
  const [overlay] = useState(() => new OverlayBuffer());
  const sessionNow = useCallback(() => roomRef.current?.now() ?? 0, []);

  useEffect(() => {
    if (!joinWith) return;
    const room = new StaffRoom(sid, session.csrf_token, setSnap, overlay);
    roomRef.current = room;
    void room.join(joinWith === "media");
    const tick = window.setInterval(() => setNow(room.now()), 500);
    return () => {
      clearInterval(tick);
      room.teardown();
      roomRef.current = null;
    };
  }, [joinWith, sid, session.csrf_token, overlay]);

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
                    await roomRef.current?.end();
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
                <>
                  <Video stream={candidate.stream} label="Candidate’s video" className="size-full" videoRef={candidateVideo} />
                  {snap.scopes.visual_observation && (layers.eyes || layers.gaze || layers.hands || layers.body) && (
                    <VideoOverlay buffer={overlay} videoRef={candidateVideo} now={sessionNow} layers={layers} />
                  )}
                  {connectionNotice(candidate.state) && (
                    <p role="status" className="absolute inset-0 flex items-center justify-center bg-ink/75 p-6 text-center text-paper">
                      {connectionNotice(candidate.state)}
                    </p>
                  )}
                </>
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
          {candidate?.screen && (
            <section className="overflow-hidden rounded-2xl border border-line bg-ink" aria-label="Candidate’s shared screen">
              <p className="flex items-center justify-between px-3 py-1.5 text-xs text-paper/80">
                <span>Candidate’s shared screen</span>
                <span>Live only, not recorded</span>
              </p>
              <Video stream={candidate.screen} label="Candidate’s shared screen" className="max-h-[70vh] w-full object-contain" />
            </section>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {snap.local && (
              <>
                <Button variant="secondary" onClick={() => { roomRef.current?.setMedia("video", !camOn); setCamOn(!camOn); }}>{camOn ? "Turn camera off" : "Turn camera on"}</Button>
                <Button variant="secondary" onClick={() => { roomRef.current?.setMedia("audio", !micOn); setMicOn(!micOn); }}>{micOn ? "Mute" : "Unmute"}</Button>
              </>
            )}
            {snap.scopes.visual_observation && (
              <fieldset className="ml-auto flex flex-wrap items-center gap-3 text-sm">
                <legend className="sr-only">Overlay on the candidate’s video</legend>
                <span className="text-xs text-muted">Overlay (measured points, approximate):</span>
                {(["eyes", "gaze", "hands", "body"] as const).map((k) => (
                  <label key={k} className="flex items-center gap-1.5">
                    <input type="checkbox" checked={layers[k]} onChange={(e) => setLayers((l) => ({ ...l, [k]: e.target.checked }))} />
                    {k === "eyes" ? "Eye landmarks" : k === "gaze" ? "Gaze direction" : k === "hands" ? "Hand skeletons" : "Body skeleton"}
                  </label>
                ))}
              </fieldset>
            )}
          </div>

          <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            <SetupChecksPanel v={{ scopes: snap.scopes, focus: snap.focus, screen: snap.screen, apps: snap.apps, phone: snap.phone, companions: snap.companions, at, live: true }} />
            <VisibilityPanel v={view} />
            <GazeDirectionPanel v={view} events={snap.gaze} buffer={candidate ? overlay : undefined} now={sessionNow} />
            <GazeCheckPanel checks={snap.gazeChecks} />
            <HeadPosturePanel v={view} />
            <HandsPanel v={view} />
            <EyesPanel
              v={view}
              closeups={candidate && snap.scopes.visual_observation ? <EyeCloseups buffer={overlay} videoRef={candidateVideo} now={sessionNow} /> : null}
            />
            <AudioPanel v={view} />
            <SoundDirectionPanel v={view} />
            <TurnTakingPanel turns={snap.turns} at={at} ownTurns={snap.ownTurns} scopes={snap.scopes} live />
            <DevicePanel devices={snap.devices} visual={snap.visual} video={snap.video} at={at} />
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
            <Timeline visual={snap.visual} audio={snap.audio} transcript={snap.transcript} observations={snap.observations} turns={snap.turns} gaze={snap.gaze} start={start} end={Math.max(at, start + 60_000)} cursor={at} />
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
            <NoteComposer categories={snap.categories} now={() => roomRef.current?.now() ?? at} onSubmit={(n) => roomRef.current?.note(n) ?? Promise.resolve()} />
            <div className="mt-4 flex min-h-0 flex-1 flex-col border-t border-line pt-3">
              <ObservationFeed observations={snap.observations} categories={snap.categories} onReview={(o, s) => roomRef.current?.review(o, s) ?? Promise.resolve()} />
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
