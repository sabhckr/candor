"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ConsentStep } from "@/components/candidate/consent-step";
import { CandidateFrame } from "@/components/candidate/frame";
import { AccommodationStep } from "@/components/candidate/waiting-room";
import { ExamRoom, monitoringSummary } from "@/components/exam/room";
import { Button, ErrorText, formatWhen } from "@/components/ui";
import { api, apiBlob, ApiError, type ExamPaper, type ExamPortal, type Portal } from "@/lib/api";
import { enterFullscreen } from "@/lib/exam/focus";
import { screenShareSupported, startScreenShare, type ScreenShare } from "@/lib/exam/screen";
import { captureStill } from "@/lib/exam/snapshots";

const STEP_LABEL: Record<string, string> = {
  conditions: "Conditions",
  email_approval: "Email approval",
  identity: "Identity",
  device_check: "Device check",
  screen: "Screen",
  exam: "Exam",
  received: "Received",
};

/** Which step of the indicator a state belongs to. */
function stepOf(state: string): string {
  if (["invited", "opened", "awaiting_consent", "declined", "withdrawn"].includes(state)) return "conditions";
  if (state === "awaiting_authorization") return "email_approval";
  if (state === "identity") return "identity";
  if (state === "device_check") return "device_check";
  if (state === "screen_share" || state === "ready") return "screen";
  if (state === "active" || state === "interrupted") return "exam";
  return "received";
}

const MISSING: Record<string, string> = {
  network: "Your computer appears to be offline.",
  secure_context: "This page is not on a secure connection.",
  fullscreen: "Your browser does not allow full screen for this page.",
  screen_share: "Your browser cannot share a screen. A current Chrome, Edge or Firefox on a computer can.",
  camera: "Your camera could not be used. Check that it is connected and that this page may use it.",
  microphone: "Your microphone could not be used. Check that it is connected and that this page may use it.",
};

// About 8 MB. On a slow connection it takes most of a minute, so it is fetched as soon as the
// candidate opens the link and is ready when the exam starts. next.config.ts keeps it cached.
const FACE_MODEL = [
  "/mediapipe/vision_wasm_module_internal.js",
  "/mediapipe/vision_wasm_module_internal.wasm",
  "/models/face_landmarker.task",
];

export function ExamJourney({ portal: me, refreshMe }: { portal: Portal; refreshMe: () => Promise<unknown> }) {
  const [p, setP] = useState<ExamPortal | null>(null);
  const [error, setError] = useState("");
  const [paper, setPaper] = useState<ExamPaper | null>(null);
  const [reading, setReading] = useState(false);
  const [asking, setAsking] = useState(false);
  const share = useRef<ScreenShare | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api<ExamPortal>("/api/candidate/exam");
      setP(next);
      return next;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your exam");
      return null;
    }
  }, []);

  useEffect(() => {
    api<ExamPortal>("/api/candidate/exam")
      .then(setP)
      .catch((e: Error) => setError(e.message));
  }, []);

  const running = p?.state === "active" || p?.state === "interrupted";

  const needsFaceModel = Boolean(p?.safeguards.look_away) && p?.state !== "completed";
  useEffect(() => {
    if (!needsFaceModel) return;
    for (const f of FACE_MODEL) void fetch(f).then((r) => r.arrayBuffer()).catch(() => undefined);
  }, [needsFaceModel]);

  // Keep waiting screens current (email approved on another device, an exception allowed).
  useEffect(() => {
    if (!p || running) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 4000);
    return () => clearInterval(t);
  }, [p, running, load]);

  // A page reload during the exam: fetch the paper again; answers come back with it.
  useEffect(() => {
    if (running && paper === null) {
      api<ExamPaper>("/api/candidate/exam/paper").then(setPaper).catch(() => void load());
    }
  }, [running, paper, load]);

  // If the candidate leaves before starting, a screen shared during setup is switched off.
  useEffect(() => () => share.current?.stop(), []);

  // Sharing stopped before the exam started (from the browser's own "Stop sharing", or the
  // page was reloaded or left): go back to the sharing step rather than start without it.
  const setupShareEnded = useCallback(async () => {
    share.current = null;
    try {
      setP(await api<ExamPortal>("/api/candidate/exam/screen/stopped", { method: "POST" }));
    } catch {
      void load();
    }
  }, [load]);
  const screenNeeded = Boolean(p?.safeguards.screen_share) && !(p?.waived ?? []).includes("screen_share");
  useEffect(() => {
    if (p?.state === "ready" && screenNeeded && (share.current === null || share.current.ended())) {
      void setupShareEnded();
    }
  }, [p?.state, screenNeeded, setupShareEnded]);

  if (!p) {
    return (
      <CandidateFrame org={me.org_name}>
        {error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted" aria-busy="true">Opening your exam…</p>}
      </CandidateFrame>
    );
  }

  const steps = p.steps.map((s) => STEP_LABEL[s] ?? s);
  const step = Math.max(0, p.steps.indexOf(stepOf(p.state)));
  // No "Your privacy" link while the exam runs: leaving this page would switch off
  // everything the exam watches. It is there before the exam and afterwards.
  const frame = (children: React.ReactNode, wide = false) => (
    <CandidateFrame org={p.org_name} steps={steps} step={step} wide={wide} showPrivacyLink={!running}>
      {children}
    </CandidateFrame>
  );
  const after = async () => {
    setReading(false);
    await refreshMe();
    await load();
  };

  if (running) {
    if (!paper) return frame(<p className="text-sm text-muted" aria-busy="true">Loading your exam…</p>, true);
    return frame(
      <ExamRoom
        portal={p}
        csrf={me.csrf_token}
        initialPaper={paper}
        shareRef={share}
        onEnded={() => {
          share.current = null;
          setPaper(null);
          void load();
        }}
      />,
      true,
    );
  }

  if (asking) {
    return frame(
      <AccommodationStep portal={me} declined={false} onBack={() => setAsking(false)} onSubmitted={() => void refreshMe()} onReconsider={() => setAsking(false)} />,
    );
  }

  switch (p.state) {
    case "invited":
    case "opened":
    case "awaiting_consent":
      if (reading || me.consent) return frame(<ConsentStep exam renewal={Boolean(me.consent)} onDone={after} />);
      return frame(<Welcome p={p} onNext={() => setReading(true)} />);
    case "declined":
    case "withdrawn":
      if (reading) return frame(<ConsentStep exam onDone={after} />);
      return frame(
        <AccommodationStep portal={me} declined onSubmitted={() => void refreshMe()} onReconsider={() => setReading(true)} />,
      );
    case "awaiting_authorization":
      return frame(<EmailApproval p={p} onChange={setP} />);
    case "identity":
      return frame(<IdentityStep onDone={setP} onHelp={() => setAsking(true)} />);
    case "device_check":
      return frame(<DeviceCheck p={p} onDone={setP} onHelp={() => setAsking(true)} />);
    case "screen_share":
      return frame(<ScreenStep p={p} onShared={(s, next) => { share.current = s; setP(next); }} onEnded={() => void setupShareEnded()} />);
    case "ready":
      return frame(
        <ReadyStep
          p={p}
          onStarted={(started) => {
            setPaper(started);
            void load();
          }}
          onChange={setP}
        />,
      );
    default:
      return frame(<Ended p={p} />);
  }
}

function Welcome({ p, onNext }: { p: ExamPortal; onNext: () => void }) {
  return (
    <div className="space-y-6">
      <div>
        <p className="eyebrow">Written exam for {p.org_name}</p>
        <h1 className="mt-1 font-display text-4xl leading-tight">Hello {p.candidate_name}</h1>
        <p className="mt-3 text-lg text-ink-2">
          {p.org_name} invites you to take “{p.exam_title}”: {p.question_count} multiple-choice questions
          in {p.duration_minutes} minutes.
        </p>
      </div>
      <dl className="card grid gap-4 p-5 sm:grid-cols-2">
        <div><dt className="eyebrow">Time limit</dt><dd className="mt-1">{p.duration_minutes} minutes, kept by Candor’s server</dd></div>
        <div><dt className="eyebrow">When</dt><dd className="mt-1">{p.opens_at ? `From ${formatWhen(p.opens_at)}` : "Open now"}{p.closes_at ? ` until ${formatWhen(p.closes_at)}` : ""}</dd></div>
      </dl>
      <p className="text-ink-2">
        Next you will read exactly what this exam records and why. Nothing is recorded until you have agreed,
        and you can decline and ask for another arrangement.
      </p>
      <Button onClick={onNext}>Read the conditions</Button>
    </div>
  );
}

function EmailApproval({ p, onChange }: { p: ExamPortal; onChange: (p: ExamPortal) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  // One email per minute at most: a newer email stops the link in the earlier one working.
  const [wait, setWait] = useState(60);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function resend() {
    setBusy(true);
    setError("");
    try {
      onChange(await api<ExamPortal>("/api/candidate/exam/approval/send", { method: "POST" }));
      setSent(true);
      setWait(60);
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 429
          ? "You have asked for several emails already. Please wait a while before asking again."
          : e instanceof Error ? e.message : "Could not send the email",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="font-display text-4xl leading-tight">We’ve sent you an email</h1>
      <p className="text-lg text-ink-2">
        Open the email from Candor in the inbox {p.org_name} has for you and press the button in it. It shows
        these conditions again and an Approve button. This page continues by itself when you have approved.
      </p>
      <ul className="card space-y-2 p-5 text-sm text-ink-2">
        <li>• It can take a minute to arrive. Please also check your spam folder.</li>
        <li>• The link works once and expires after 30 minutes.</li>
        <li>• Candor never asks for your email password or for access to your mailbox.</li>
        <li>• You can open the email on your phone; the exam continues here.</li>
      </ul>
      {p.approval_email === "bounced" && <ErrorText>The email could not be delivered to your address. Please contact {p.org_name}.</ErrorText>}
      {p.approval_email === "failed" && <ErrorText>The email could not be sent. Please press “Send a new link”.</ErrorText>}
      <ErrorText>{error}</ErrorText>
      {sent && <p role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-sm text-ok">A new link is on its way. Earlier links no longer work.</p>}
      <div className="flex items-center gap-3">
        <Button variant="secondary" busy={busy} disabled={wait > 0 && p.approval_email !== "failed"} onClick={() => void resend()}>{wait > 0 && p.approval_email !== "failed" ? `Send a new link (in ${wait} s)` : "Send a new link"}</Button>
        <span className="text-sm text-muted" aria-busy="true">Waiting for your approval…</span>
      </div>
    </div>
  );
}

function IdentityStep({ onDone, onHelp }: { onDone: (p: ExamPortal) => void; onHelp: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [on, setOn] = useState(false);
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const off = useCallback(() => {
    for (const t of stream.current?.getTracks() ?? []) t.stop();
    stream.current = null;
    setOn(false);
  }, []);
  useEffect(() => off, [off]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  async function turnOn() {
    setError("");
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 } }, audio: false });
      setOn(true);
      if (video.current) {
        video.current.srcObject = stream.current;
        await video.current.play().catch(() => undefined);
      }
    } catch {
      setError("Your camera could not be used. Check that it is connected and that this page may use it.");
    }
  }

  async function take() {
    if (!video.current) return;
    const blob = await captureStill(video.current);
    if (!blob) return setError("The camera picture is not ready yet. Please try again.");
    setPhoto(blob);
    setPreview(URL.createObjectURL(blob));
    off(); // one photo: the camera stops as soon as it is taken
  }

  async function send() {
    if (!photo) return;
    setBusy(true);
    setError("");
    try {
      onDone(await apiBlob<ExamPortal>("/api/candidate/exam/identity", photo));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send the photo");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="font-display text-4xl leading-tight">Identity photo</h1>
      <p className="text-lg text-ink-2">
        Hold a photo ID next to your face and take one photo. A person at the hiring organisation compares
        the two; nothing is matched automatically. You may cover the ID number. The photo is encrypted and
        deleted after 7 days.
      </p>
      <div className="card overflow-hidden">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="The photo you took" className="w-full" />
        ) : (
          <video ref={video} muted playsInline className={on ? "w-full" : "hidden"} aria-label="Your camera" />
        )}
        {!on && !preview && <p className="p-8 text-center text-sm text-muted">Your camera is off. It turns on only when you press the button.</p>}
      </div>
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap gap-2">
        {!on && !photo && <Button onClick={() => void turnOn()}>Turn on camera</Button>}
        {on && <Button onClick={() => void take()}>Take photo</Button>}
        {photo && <Button busy={busy} onClick={() => void send()}>Use this photo</Button>}
        {photo && <Button variant="secondary" disabled={busy} onClick={() => { setPhoto(null); setPreview(""); void turnOn(); }}>Retake</Button>}
        <Button variant="ghost" onClick={onHelp}>I can’t do this step</Button>
      </div>
    </div>
  );
}

function DeviceCheck({ p, onDone, onHelp }: { p: ExamPortal; onDone: (p: ExamPortal) => void; onHelp: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const room = Boolean(p.safeguards.group_room);
  const needsCamera = p.safeguards.camera_evidence !== "none" || room;

  async function run() {
    setBusy(true);
    setError("");
    const browser = {
      fullscreen: Boolean(document.fullscreenEnabled),
      display_capture: screenShareSupported(),
      secure_context: window.isSecureContext,
    };
    const started = performance.now();
    let network: Record<string, string | number> = { status: navigator.onLine ? "ok" : "offline" };
    try {
      await fetch("/api/health/probe?kb=16", { cache: "no-store" });
      network = { status: "ok", rtt_ms: Math.round(performance.now() - started) };
    } catch {
      network = { status: "offline" };
    }
    let camera: Record<string, string> | undefined;
    let microphone: Record<string, string> | undefined;
    if (needsCamera) {
      // Opened only because this exam uses the camera, and closed again straight away.
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        for (const t of s.getTracks()) t.stop();
        camera = { status: "ok" };
      } catch {
        camera = { status: "unavailable" };
      }
    }
    if (room) {
      // The live exam room sends the microphone to examiners: checked the same way.
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
        for (const t of s.getTracks()) t.stop();
        microphone = { status: "ok" };
      } catch {
        microphone = { status: "unavailable" };
      }
    }
    try {
      onDone(
        await api<ExamPortal>("/api/candidate/exam/device-check", {
          method: "POST",
          body: { browser, network, ...(camera ? { camera } : {}), ...(microphone ? { microphone } : {}) },
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not run the check");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="font-display text-4xl leading-tight">Device check</h1>
      <p className="text-lg text-ink-2">
        A quick check that your browser and internet connection can run this exam
        {room
          ? ", and that your camera and microphone work. Each is opened for a moment and closed again."
          : needsCamera
            ? ", and that your camera works. The camera is opened for a moment and closed again."
            : ". Your camera and microphone are not used."}
      </p>
      {p.device_missing.length > 0 && (
        <div role="alert" className="card space-y-2 p-5">
          <p className="font-medium">Something needs fixing before you can continue:</p>
          <ul className="space-y-1 text-sm text-ink-2">{p.device_missing.map((m) => <li key={m}>• {MISSING[m] ?? m}</li>)}</ul>
          <p className="text-sm text-muted">Fix it and run the check again. If you cannot, tell the hiring team: they can allow an exception.</p>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap gap-2">
        <Button busy={busy} onClick={() => void run()}>{p.device_missing.length > 0 ? "Run the check again" : "Run the check"}</Button>
        <Button variant="ghost" onClick={onHelp}>Ask the hiring team for help</Button>
      </div>
    </div>
  );
}

function ScreenStep({ p, onShared, onEnded }: { p: ExamPortal; onShared: (s: ScreenShare, p: ExamPortal) => void; onEnded: () => void }) {
  const rule = Boolean(p.safeguards.exit_rule);
  const room = Boolean(p.safeguards.group_room);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function shareScreen() {
    setBusy(true);
    setError("");
    let s: ScreenShare;
    try {
      s = await startScreenShare(onEnded);
    } catch {
      setError("Your browser did not start sharing. Press the button again and choose your entire screen.");
      setBusy(false);
      return;
    }
    try {
      onShared(s, await api<ExamPortal>("/api/candidate/exam/screen", { method: "POST", body: { surface: s.surface } }));
    } catch (e) {
      s.stop();
      setError(e instanceof Error ? e.message : "Could not continue");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="font-display text-4xl leading-tight">Share your screen</h1>
      <p className="text-lg text-ink-2">
        This exam asks you to share your entire screen while you take it. Your browser will ask which screen
        to share: choose “Entire screen”.{" "}
        {room
          ? "During the exam, examiners see it live together with your camera and hear your microphone, as in a video call."
          : "An examiner may watch it live during the exam."}{" "}
        It is not recorded.
      </p>
      <ul className="card space-y-2 p-5 text-sm text-ink-2">
        <li>• Only your browser can start sharing, and it always asks you first.</li>
        {rule ? (
          <li>
            • If sharing stops during the exam, the questions are hidden and you have {p.exit_grace_seconds ?? 10} seconds
            to share again, or your exam ends.
          </li>
        ) : (
          <li>• If sharing stops during the exam, the exam pauses, your answers stay saved, and you can share again.</li>
        )}
        <li>• Sharing ends by itself when you submit.</li>
      </ul>
      <ErrorText>{error}</ErrorText>
      <Button busy={busy} onClick={() => void shareScreen()}>Share my screen</Button>
    </div>
  );
}

function ReadyStep({ p, onStarted, onChange }: { p: ExamPortal; onStarted: (paper: ExamPaper) => void; onChange: (p: ExamPortal) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notOpen = p.opens_at !== null && p.opens_at !== undefined && new Date(p.opens_at) > new Date();

  async function start() {
    setBusy(true);
    setError("");
    // Full screen has to be asked for inside this click.
    if (p.safeguards.fullscreen) await enterFullscreen();
    try {
      onStarted(await api<ExamPaper>("/api/candidate/exam/start", { method: "POST" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the exam");
      setBusy(false);
      if (e instanceof ApiError && e.status === 409) onChange(await api<ExamPortal>("/api/candidate/exam"));
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="font-display text-4xl leading-tight">Ready to start</h1>
      <p className="text-lg text-ink-2">
        {p.question_count} questions, {p.duration_minutes} minutes. The clock starts when you press Start and
        is kept by Candor’s server. Your answers are saved as you choose them.
      </p>
      <div className="card space-y-2 p-5 text-sm">
        <p className="font-medium">From Start until you submit, this exam records:</p>
        <ul className="space-y-1 text-ink-2">{monitoringSummary(p).map((m) => <li key={m}>• {m}</li>)}</ul>
        <p className="text-muted">Nothing else, and nothing after you submit or the time runs out.</p>
      </div>
      {p.safeguards.exit_rule && (
        <div role="note" className="rounded-xl border border-warn/30 bg-warn-soft px-4 py-3 text-sm">
          <p className="font-medium">The 10-second return rule applies.</p>
          <p className="mt-1 text-ink-2">
            Stay in full screen with the exam in front until you submit. If you leave full screen, switch to
            another window, minimise the browser or stop sharing{p.safeguards.group_room ? " your screen, camera or microphone" : ""}, the
            questions are hidden and you have {p.exit_grace_seconds ?? 10} seconds to come back. Otherwise your exam ends
            and you cannot restart it yourself. Close other programs and silence notifications before you start.
          </p>
        </div>
      )}
      {notOpen && <p role="status" className="rounded-lg bg-warn-soft px-3 py-2 text-sm">This exam opens {formatWhen(p.opens_at as string)}.</p>}
      <ErrorText>{error}</ErrorText>
      <Button busy={busy} disabled={notOpen} onClick={() => void start()}>Start exam</Button>
    </div>
  );
}

function Ended({ p }: { p: ExamPortal }) {
  if (p.ended_reason === "left_exam") return <LeftExam p={p} />;
  const text: Record<string, [string, string]> = {
    submitted: ["Your exam was received", `Thank you. ${p.org_name} will review it and contact you.`],
    time_up: ["Your exam was received", `The time ran out, so your exam was handed in as it stood. Every answer you had chosen was saved. ${p.org_name} will review it and contact you.`],
    not_started: ["This exam has closed", `It was not started in time. If you still want to take it, please contact ${p.org_name}.`],
    withdrawn: ["You withdrew your agreement", `The exam has ended and nothing more is recorded. ${p.org_name} will contact you about another arrangement.`],
    revoked: ["This exam was closed by the hiring team", `Please contact ${p.org_name} if you have questions.`],
  };
  const [title, body] = text[p.ended_reason ?? "submitted"] ?? text.submitted;
  return (
    <div className="space-y-4">
      <h1 className="font-display text-4xl leading-tight">{title}</h1>
      <p className="text-lg text-ink-2">{body}</p>
      {p.received && (
        <p role="status" className="rounded-lg bg-ok-soft px-4 py-3 text-ok">
          All monitoring for this exam has stopped: the activity record, the camera and screen sharing are off.
        </p>
      )}
      <p className="text-sm text-muted">From “Your privacy” above you can see what you agreed to and ask for a copy or deletion of your data.</p>
    </div>
  );
}

const LEFT_HOW: Record<string, string> = {
  fullscreen: "you left full screen",
  hidden: "the exam was hidden or minimised",
  focus: "another window was in front of the exam",
  screen_share: "your screen was no longer shared",
  camera: "your camera stopped",
  microphone: "your microphone stopped",
};

/** The 10-second return rule ended this sitting: what happened, when, what it means, and
 * how to ask for a new sitting. Asking decides nothing; a person at the hiring team does. */
function LeftExam({ p }: { p: ExamPortal }) {
  const [me, setMe] = useState(p);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const t = (me.termination ?? {}) as { reason?: string; left_at?: string; ended_at?: string; grace_s?: number };
  const at = (iso?: string) => (iso ? formatWhen(iso, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "–");

  async function ask() {
    setBusy(true);
    setError("");
    try {
      setMe(await api<ExamPortal>("/api/candidate/exam/resit-request", { method: "POST", body: { note } }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send your request");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-5 py-4">
        <p className="eyebrow !text-danger">Exam ended · re-entry blocked</p>
        <h1 className="mt-1 font-display text-3xl leading-tight">Your exam has ended</h1>
        <p className="mt-2 text-ink-2">
          At {at(t.left_at)}, {LEFT_HOW[t.reason ?? ""] ?? "the exam was no longer in front"}, and you did not return within{" "}
          {t.grace_s ?? me.exit_grace_seconds ?? 10} seconds. Under the 10-second return rule you agreed to, the exam ended at{" "}
          {at(t.ended_at)}. You cannot continue or restart this exam yourself.
        </p>
      </div>
      <ul className="card space-y-2 p-5 text-sm text-ink-2">
        <li>• Every answer you chose before that moment was saved and will be reviewed.</li>
        <li>• Ending the exam is not a hiring decision. People at {me.org_name} review every sitting.</li>
        <li>• All monitoring for this exam has stopped: the camera, the microphone and screen sharing are off.</li>
      </ul>
      {me.resit_given ? (
        <p role="status" className="rounded-lg bg-ok-soft px-4 py-3 text-ok">
          {me.org_name} has given you a new sitting. Look for a new invitation link in your email.
        </p>
      ) : me.resit_requested_at ? (
        <p role="status" className="rounded-lg bg-ok-soft px-4 py-3 text-ok">
          Your request for a new sitting was sent on {formatWhen(me.resit_requested_at)}. {me.org_name} will decide and
          contact you.
        </p>
      ) : (
        <section aria-labelledby="resit-title" className="card space-y-3 p-5">
          <h2 id="resit-title" className="font-display text-xl">Ask for a new sitting</h2>
          <p className="text-sm text-ink-2">
            If something outside your control happened (a notification, a crash, a power or connection problem), you can
            ask {me.org_name} for a new sitting. A person decides; asking once is enough.
          </p>
          <label className="label" htmlFor="resit-note">What happened (optional)</label>
          <textarea id="resit-note" className="field min-h-24" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          <ErrorText>{error}</ErrorText>
          <Button busy={busy} onClick={() => void ask()}>Send my request</Button>
        </section>
      )}
      <p className="text-sm text-muted">From “Your privacy” above you can see what you agreed to and ask for a copy or deletion of your data.</p>
    </div>
  );
}
