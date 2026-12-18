"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, cx, ErrorText } from "@/components/ui";
import { api, type Portal } from "@/lib/api";
import { CandidateRoom, type CandidateLive, type Part, type PartState, type RoomSnapshot } from "@/lib/live/candidate-room";
import { CALIBRATION_TARGETS } from "@/lib/live/ocular";
import { borrowFullscreen, returnFullscreen } from "@/lib/fullscreen";
import { GazeCheckOverlay, type GazeCheckControls } from "./gaze-check-overlay";
import { FullscreenPrompt, SetupChecksCard } from "./setup-checks";
import { SCOPE_LABEL } from "@/lib/live/protocol";
import { connectionNotice } from "@/lib/live/connection";

const ORDER = ["live_video", "live_audio", "transcription", "visual_observation", "audio_observation", "ai_descriptions", "session_recording", "fullscreen", "screen_share", "app_check", "phone_companion"];

const WHAT: Record<string, string> = {
  live_video: "Your camera, sent live to the interviewers",
  live_audio: "Your microphone, sent live to the interviewers",
  transcription: "A written transcript of what you say",
  visual_observation: "Approximate measurements of face, eyes (eyelid opening, blinks, iris position and gaze direction), head angle, posture and hand movement, worked out in your browser. Eye, hand and body point positions are sent live to draw over the video and are not stored",
  audio_observation: "Sound level, speaking time, pauses and response timing, plus sound direction if your microphone has several channels",
  ai_descriptions: "Plain-language summaries of those measurements, written by AI for the interviewers to check",
  session_recording: "A recording of your camera and microphone",
  fullscreen: "The interview opens in full screen. Leaving full screen, hiding the tab or switching windows is noted with how long it lasted",
  screen_share: "You share your entire screen with the interviewers, live and not recorded",
  app_check: "A helper you start reports which apps on the published list are running",
  phone_companion: "A page on your phone notes when it is left and when the phone moves",
};

function activeScopes(scopes: Record<string, boolean>) {
  return ORDER.filter((k) => scopes[k]);
}

/** Shown in the waiting room once the interviewer opens the room. Nothing is switched on
 * until the candidate presses Join. */
export function JoinCard({ onJoin }: { onJoin: () => void }) {
  const [live, setLive] = useState<CandidateLive | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<CandidateLive>("/api/candidate/live").then(setLive, (e: Error) => setError(e.message));
  }, []);
  const active = live ? activeScopes(live.scopes) : [];
  return (
    <section className="card overflow-hidden" aria-labelledby="room-open">
      <div className="border-b border-line bg-accent-soft px-5 py-4">
        <h2 id="room-open" className="font-display text-2xl text-accent-strong">Your interview room is open</h2>
        <p className="mt-1 text-sm text-ink-2">Your interviewer is ready when you are.</p>
      </div>
      <div className="space-y-4 p-5">
        <ErrorText>{error}</ErrorText>
        {live && (
          <>
            <div>
              <p className="text-sm font-medium">When you join, these switch on, as your agreement describes:</p>
              <ul className="mt-2 space-y-1.5 text-sm">
                {active.map((k) => (
                  <li key={k} className="flex gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                    <span><strong className="font-medium">{SCOPE_LABEL[k]}.</strong> {WHAT[k]}</span>
                  </li>
                ))}
              </ul>
            </div>
            <p className="text-sm text-ink-2">
              They switch on only while you’re in the room, and you’ll see an indicator the whole
              time. Leaving the room switches everything off. You can withdraw your agreement at
              any point, including during the interview.
            </p>
          </>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => {
              // Full screen needs this click; the room itself starts right after.
              if (live?.scopes.fullscreen) void document.documentElement.requestFullscreen?.().catch(() => undefined);
              onJoin();
            }}
            disabled={!live}
          >
            Join interview
          </Button>
          <Link href="/join/privacy" className="text-sm text-accent underline">Your agreement and privacy</Link>
        </div>
      </div>
    </section>
  );
}

function VideoView({ stream, muted, mirrored, className, label }: { stream: MediaStream; muted?: boolean; mirrored?: boolean; className?: string; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (v && v.srcObject !== stream) {
      v.srcObject = stream;
      void v.play().catch(() => undefined);
    }
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted={muted} aria-label={label} className={cx("bg-ink object-cover", mirrored && "-scale-x-100", className)} />;
}

const PART_LABEL: Record<Part, string> = {
  face: "Face and gaze",
  eyes: "Eyes",
  direction: "Sound direction",
  hands: "Hands",
  pose: "Posture",
  audio: "Audio",
  transcript: "Transcript",
  recording: "Recording",
};

function partTone(s: PartState) {
  return s === "ok" ? "ok" : s === "starting" ? "neutral" : "warn";
}

function partText(s: PartState) {
  return s === "ok" ? "on" : s === "starting" ? "starting" : s === "off" ? "off" : "unavailable";
}

/** Optional gaze calibration: five dots, about two seconds each. Gaze estimates are
 * mapped to screen positions afterwards. Everything stays on the candidate's device. */
interface CalibrationControls {
  start: () => void;
  target: (x: number, y: number) => void;
  finish: (aspect: number) => void;
  cancel: () => void;
}

function CalibrationOverlay({ room, onClose }: { room: CalibrationControls; onClose: () => void }) {
  const [step, setStep] = useState(-1);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        room.cancel();
        close.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      returnFullscreen();
    };
  }, [room]);

  useEffect(() => {
    if (step < 0) return;
    if (step >= CALIBRATION_TARGETS.length) {
      room.finish(window.innerHeight / window.innerWidth);
      close.current();
      return;
    }
    const [x, y] = CALIBRATION_TARGETS[step];
    room.target(x, y);
    const t = window.setTimeout(() => setStep((s) => s + 1), 2200);
    return () => clearTimeout(t);
  }, [step, room]);

  function begin() {
    room.start();
    borrowFullscreen();
    setStep(0);
  }

  const target = step >= 0 && step < CALIBRATION_TARGETS.length ? CALIBRATION_TARGETS[step] : null;
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="cal-title" className="fixed inset-0 z-50 bg-ink text-paper">
      {target ? (
        <>
          <span
            className="absolute size-10 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-paper/70 motion-safe:animate-ping"
            style={{ left: `${target[0] * 100}%`, top: `${target[1] * 100}%` }}
            aria-hidden="true"
          />
          <span
            className="absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#e0533f]"
            style={{ left: `${target[0] * 100}%`, top: `${target[1] * 100}%` }}
            aria-hidden="true"
          />
          <p className="sr-only" aria-live="assertive">Look at dot {step + 1} of {CALIBRATION_TARGETS.length}.</p>
          <p className="absolute bottom-4 left-1/2 -translate-x-1/2 text-sm text-paper/70">
            Look at the red dot · {step + 1} of {CALIBRATION_TARGETS.length} · Esc to stop
          </p>
        </>
      ) : (
        <div className="mx-auto flex h-full max-w-lg flex-col justify-center gap-4 p-6">
          <h2 id="cal-title" className="font-display text-3xl">Calibrate eye measurement</h2>
          <p className="text-paper/80">
            Five dots will appear one after another. Look at each one, keeping your head
            roughly where it is now. It takes about 12 seconds.
          </p>
          <p className="text-sm text-paper/70">
            This is optional. It lets the approximate gaze estimate be expressed as a position
            on your screen; without it the estimate stays in degrees. The calibration stays on
            your device.
          </p>
          <div className="flex gap-3">
            <Button onClick={begin}>Start</Button>
            <Button variant="secondary" onClick={() => { room.cancel(); onClose(); }}>Not now</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The candidate's side of the live interview. */
export function InterviewRoom({ portal, onDone }: { portal: Portal; onDone: () => void }) {
  const roomRef = useRef<CandidateRoom | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const calibration = useMemo<CalibrationControls>(
    () => ({
      start: () => roomRef.current?.startCalibration(),
      target: (x, y) => roomRef.current?.calibrationTarget(x, y),
      finish: (aspect) => roomRef.current?.finishCalibration(aspect),
      cancel: () => roomRef.current?.cancelCalibration(),
    }),
    [],
  );
  const [checking, setChecking] = useState(false);
  const gazeCheck = useMemo<GazeCheckControls>(
    () => ({
      start: () => roomRef.current?.startGazeCheck(),
      step: (id) => roomRef.current?.gazeCheckStep(id),
      finish: () => void roomRef.current?.finishGazeCheck(),
      cancel: () => roomRef.current?.cancelGazeCheck(),
    }),
    [],
  );
  const [snap, setSnap] = useState<RoomSnapshot | null>(null);
  const setupControls = useMemo(
    () => ({
      enterFullscreen: () => roomRef.current?.enterFullscreen(),
      shareScreen: () => void roomRef.current?.shareScreen(),
      stopScreen: () => roomRef.current?.stopScreen(),
    }),
    [],
  );
  const [attempt, setAttempt] = useState(0);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawError, setWithdrawError] = useState("");

  useEffect(() => {
    const room = new CandidateRoom(portal.csrf_token, setSnap);
    roomRef.current = room;
    void room.join();
    const stop = () => room.teardown();
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      room.teardown();
      roomRef.current = null;
    };
    // portal.csrf_token is stable for the session; rejoining is driven by `attempt`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  async function withdraw() {
    setWithdrawing(true);
    setWithdrawError("");
    // Stop locally first: nothing should keep running while the request is in flight.
    roomRef.current?.leave();
    try {
      await api("/api/candidate/consent/withdraw", { method: "POST" });
      setSnap((s) => (s ? { ...s, status: "ended", endedReason: "consent_withdrawn" } : s));
    } catch (e) {
      setWithdrawError(e instanceof Error ? e.message : "Could not withdraw. Please try again.");
    } finally {
      setWithdrawing(false);
      setConfirmWithdraw(false);
    }
  }

  const status = snap?.status ?? "connecting";
  const inRoom = status === "connecting" || status === "live";
  const remote = snap?.remotes.find((r) => r.stream.getVideoTracks().length > 0) ?? snap?.remotes[0];
  const active = snap ? activeScopes(snap.scopes) : [];

  if (!inRoom) {
    const title =
      status === "ended"
        ? snap?.endedReason === "consent_withdrawn"
          ? "You withdrew your agreement"
          : "The interview has ended"
        : status === "left"
          ? "You left the interview"
          : status === "lost"
            ? "The connection was lost"
            : "We couldn’t start the interview";
    const body =
      status === "ended" && snap?.endedReason === "consent_withdrawn"
        ? "Everything stopped: your camera, microphone and all measurement are off. The hiring team will arrange an alternative with you, and choosing this doesn’t count against you."
        : status === "ended"
          ? "Your camera, microphone and all measurement are off. Thank you."
          : status === "error"
            ? snap?.error
            : "Your camera, microphone and all measurement are off. You can rejoin while the room is open.";
    return (
      <div className="card mx-auto max-w-xl space-y-4 p-6" role="status">
        <h1 className="font-display text-3xl">{title}</h1>
        <p className="text-ink-2">{body}</p>
        <ErrorText>{withdrawError}</ErrorText>
        <div className="flex flex-wrap gap-3">
          {(status === "left" || status === "lost" || status === "error") && (
            <Button onClick={() => { setSnap(null); setAttempt((a) => a + 1); }}>Rejoin</Button>
          )}
          <Button variant={status === "ended" ? "primary" : "secondary"} onClick={onDone}>
            {status === "ended" ? "Continue" : "Back to the waiting room"}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-ink px-4 py-3 text-paper">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <span className="relative flex size-2.5">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-danger opacity-60" />
            <span className="relative inline-flex size-2.5 rounded-full bg-[#e0533f]" />
          </span>
          {status === "connecting" ? "Connecting…" : "Monitoring active"}
        </span>
        <span className="text-sm text-paper/75">{active.map((k) => SCOPE_LABEL[k]).join(" · ")}</span>
        <Link href="/join/privacy" target="_blank" className="ml-auto text-sm text-paper underline underline-offset-2">
          What’s measured
        </Link>
      </div>

      {snap?.status === "live" && snap.scopes.fullscreen && snap.setup.fullscreen === false && (
        <FullscreenPrompt onReturn={() => roomRef.current?.enterFullscreen()} />
      )}

      <div className="relative overflow-hidden rounded-2xl bg-ink">
        <div className="aspect-video w-full">
          {remote && remote.stream.getTracks().length > 0 ? (
            <>
              <VideoView stream={remote.stream} label={`${remote.peer.name}’s video`} className="size-full" />
              {connectionNotice(remote.state) && (
                <p role="status" className="absolute inset-0 flex items-center justify-center bg-ink/75 p-6 text-center text-paper">
                  {connectionNotice(remote.state)}
                </p>
              )}
            </>
          ) : (
            <div className="flex size-full items-center justify-center p-6 text-center text-paper/80">
              {status === "connecting"
                ? "Joining the interview…"
                : remote?.state === "connected"
                  ? `${remote.peer.name} is here, without a camera.`
                  : remote
                    ? `Connecting to ${remote.peer.name}…`
                    : "Waiting for your interviewer to connect…"}
            </div>
          )}
        </div>
        {remote && <span className="absolute left-3 top-3 rounded bg-ink/70 px-2 py-0.5 text-xs text-paper">{remote.peer.name}</span>}
        <div className="absolute bottom-3 right-3 w-36 overflow-hidden rounded-lg border border-paper/30 shadow-lg sm:w-48">
          {snap?.local ? (
            <VideoView stream={snap.local} muted mirrored label="Your camera" className={cx("aspect-[4/3] w-full", !snap.camera && "opacity-0")} />
          ) : (
            <div className="aspect-[4/3] w-full bg-ink" />
          )}
          {snap && !snap.camera && <span className="absolute inset-0 flex items-center justify-center text-xs text-paper">Camera off</span>}
          {snap?.cameraLost && <span className="absolute inset-0 flex items-center justify-center bg-ink/80 p-2 text-center text-xs text-paper">Camera disconnected. Reconnecting…</span>}
          <span className="absolute bottom-1 left-1 rounded bg-ink/70 px-1.5 text-[0.6875rem] text-paper">You</span>
        </div>
      </div>

      {snap?.micSilent && (
        <p role="alert" className="rounded-xl border border-warn/40 bg-warn-soft px-4 py-3 text-sm">
          Your microphone is switched on in Candor but isn’t delivering any sound. Check for a
          mute switch on your headset or microphone, or your computer’s sound input settings.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" disabled={status !== "live"} onClick={() => roomRef.current?.setCamera(!snap?.camera)} aria-pressed={!snap?.camera}>
          {snap?.camera === false ? "Turn camera on" : "Turn camera off"}
        </Button>
        <Button variant="secondary" disabled={status !== "live"} onClick={() => roomRef.current?.setMic(!snap?.mic)} aria-pressed={!snap?.mic}>
          {snap?.mic === false ? "Unmute" : "Mute"}
        </Button>
        <Button variant="secondary" onClick={() => roomRef.current?.leave()}>Leave</Button>
        <span className="ml-auto">
          {confirmWithdraw ? (
            <span className="flex flex-wrap items-center gap-2 text-sm">
              Withdraw your agreement? Everything stops now and an alternative is arranged.
              <Button variant="danger" busy={withdrawing} onClick={() => void withdraw()}>Withdraw</Button>
              <Button variant="ghost" onClick={() => setConfirmWithdraw(false)}>Cancel</Button>
            </span>
          ) : (
            <Button variant="danger" onClick={() => setConfirmWithdraw(true)}>Withdraw agreement</Button>
          )}
        </span>
      </div>

      {snap && <SetupChecksCard snap={snap} room={setupControls} />}

      {snap && Object.keys(snap.parts).length > 0 && (
        <section aria-labelledby="running" className="card p-4">
          <h2 id="running" className="text-sm font-medium">Running on your device now</h2>
          <ul className="mt-2 flex flex-wrap gap-2">
            {(Object.entries(snap.parts) as [Part, PartState][]).map(([p, s]) => (
              <li key={p}><Badge tone={partTone(s)}>{PART_LABEL[p]}: {partText(s)}</Badge></li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">
            Measurements are approximate and are shown to your interviewers as observations
            for them to check, never as conclusions about you. Turning your camera or
            microphone off pauses the measurements that use it.
          </p>
          {snap.parts.eyes && snap.parts.eyes !== "starting" && (
            <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-line pt-3 text-sm">
              <Button variant="secondary" disabled={!snap.camera} onClick={() => setCalibrating(true)}>
                {snap.calibration.state === "done" ? "Calibrate again" : "Calibrate eye measurement (optional)"}
              </Button>
              <span className="text-ink-2" role="status">
                {snap.calibration.state === "done"
                  ? `Calibrated: typical error about ${Math.round((snap.calibration.error ?? 0) * 100)}% of your screen width.`
                  : snap.calibration.state === "failed"
                    ? "That calibration wasn’t reliable enough to use, so gaze stays uncalibrated. That’s fine."
                    : "Not calibrated. Gaze is estimated in degrees, which is fine."}
              </span>
              <Button variant="secondary" disabled={!snap.camera} onClick={() => setChecking(true)}>
                {snap.gazeCheck.state === "done" ? "Check gaze tracking again" : "Check gaze tracking (optional)"}
              </Button>
            </div>
          )}
        </section>
      )}
      {calibrating && <CalibrationOverlay room={calibration} onClose={() => setCalibrating(false)} />}
      {checking && <GazeCheckOverlay room={gazeCheck} state={snap?.gazeCheck ?? { state: "none", result: null }} onClose={() => setChecking(false)} />}
    </div>
  );
}
