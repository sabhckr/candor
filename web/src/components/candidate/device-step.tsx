"use client";

import { useEffect, useRef, useState } from "react";
import { Button, cx, ErrorText, NotYetBuilt } from "@/components/ui";
import { api, type Schemas } from "@/lib/api";
import {
  checkBrowser,
  measureCamera,
  measureMicrophone,
  measureNetwork,
  mediaErrorStatus,
  requestMedia,
  stopStream,
  type BrowserResult,
  type CameraResult,
  type MicResult,
  type NetworkResult,
} from "@/lib/device-check";

type Phase = "idle" | "permission" | "camera" | "microphone" | "network" | "done";

const mediaHelp = (device: "camera" | "microphone"): Record<string, string> => ({
  denied: `Your browser blocked the ${device}. Use the camera/microphone icon in the address bar to allow it for this site, then run the check again.`,
  unavailable: `No ${device} was found, or another app is using it. Close other call apps and try again.`,
  error: `The ${device} couldn’t be started. Try again, or use a different browser.`,
});
const CAMERA_HELP = mediaHelp("camera");
const MIC_HELP = mediaHelp("microphone");

export function DeviceStep({ onDone, onAccommodation }: { onDone: () => void; onAccommodation: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [browser, setBrowser] = useState<BrowserResult | null>(null);
  const [camera, setCamera] = useState<CameraResult | null>(null);
  const [mic, setMic] = useState<MicResult | null>(null);
  const [net, setNet] = useState<NetworkResult | null>(null);
  const [level, setLevel] = useState(0);
  const [notes, setNotes] = useState("");
  const [saved, setSaved] = useState<Schemas["DeviceCheckOut"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Always release the camera when this step is hidden or left.
  useEffect(() => () => stopStream(streamRef.current), []);

  async function run() {
    setError("");
    setSaved(null);
    setCamera(null);
    setMic(null);
    setNet(null);
    setBrowser(checkBrowser());
    setPhase("permission");
    let stream: MediaStream | null = null;
    try {
      stream = await requestMedia();
      streamRef.current = stream;
    } catch (e) {
      const status = mediaErrorStatus(e);
      setCamera({ status, lighting: "unknown" });
      setMic({ status });
    }
    try {
      if (stream) {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
        setPhase("camera");
        setCamera(await measureCamera(stream, videoRef.current!));
        setPhase("microphone");
        setMic(await measureMicrophone(stream, setLevel));
      }
      setPhase("network");
      setNet(await measureNetwork());
    } finally {
      stopStream(stream);
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setPhase("done");
    }
  }

  async function submit() {
    if (!camera || !mic || !net || !browser) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<Schemas["DeviceCheckOut"]>("/api/candidate/device-check", {
        method: "POST",
        body: { camera, microphone: mic, network: net, browser, accessibility_notes: notes },
      });
      setSaved(r);
      if (r.ready) onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the check");
    } finally {
      setBusy(false);
    }
  }

  const running = phase !== "idle" && phase !== "done";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-4xl leading-tight">Check your setup</h1>
        <p className="mt-2 text-ink-2">
          Your browser will ask to use your camera and microphone. They’re used for about five
          seconds, then switched off. Nothing is recorded or uploaded except the results below.
        </p>
      </div>

      <div className="grid gap-5 md:grid-cols-[1.2fr_1fr]">
        <div className="relative aspect-video overflow-hidden rounded-xl bg-ink">
          <video ref={videoRef} muted playsInline className={cx("size-full -scale-x-100 object-cover", phase === "camera" || phase === "microphone" ? "opacity-100" : "opacity-0")} aria-label="Camera preview" />
          {!(phase === "camera" || phase === "microphone") && (
            <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-paper/70">
              {phase === "permission" ? "Waiting for your permission…" : camera?.status === "ok" ? "Camera off: check complete" : "Camera off"}
            </div>
          )}
          {phase === "microphone" && (
            <div className="absolute inset-x-4 bottom-4 rounded-lg bg-ink/70 p-3 text-xs text-paper">
              <p>Say a few words at your normal volume…</p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-paper/20" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}>
                <div className="h-full bg-[#9cc7c2] transition-[width] duration-75" style={{ width: `${level * 100}%` }} />
              </div>
            </div>
          )}
        </div>

        <ul className="space-y-2.5" aria-live="polite">
          <Row label="Browser" state={browser ? (browser.webrtc && browser.media_devices ? "ok" : "fail") : "pending"} detail={browser ? `${browser.family}${browser.webrtc ? "" : " · no video-call support"}${browser.secure_context ? "" : " · insecure page"}` : undefined} />
          <Row label="Camera" state={camera ? (camera.status === "ok" && !camera.frozen ? "ok" : "fail") : phase === "camera" || phase === "permission" ? "running" : "pending"} detail={camera?.status === "ok" ? `${camera.width}×${camera.height}${camera.frozen ? " · image isn’t updating" : ""}` : camera ? CAMERA_HELP[camera.status] : undefined} />
          <Row label="Lighting" state={camera?.status === "ok" ? (camera.lighting === "ok" ? "ok" : "warn") : "pending"} detail={camera?.lighting === "dim" ? "A bit dark. A light in front of you helps your interviewer see you." : camera?.lighting === "bright" ? "Very bright. Try moving away from a window behind or beside you." : undefined} />
          <Row label="Microphone" state={mic ? (mic.status === "ok" ? ((mic.peak_level ?? 0) < 0.02 ? "warn" : "ok") : "fail") : phase === "microphone" ? "running" : "pending"} detail={mic?.status === "ok" && (mic.peak_level ?? 0) < 0.02 ? "We didn’t hear much. Check the right microphone is selected." : mic && mic.status !== "ok" ? MIC_HELP[mic.status] : undefined} />
          <Row label="Connection" state={net ? (net.status === "ok" ? "ok" : net.status === "slow" ? "warn" : "fail") : phase === "network" ? "running" : "pending"} detail={net?.rtt_ms != null ? `${net.rtt_ms} ms · ~${net.downlink_mbps} Mbps${net.status === "slow" ? " · video may be lower quality" : ""}` : net?.status === "offline" ? "You appear to be offline." : undefined} />
          <li className="pt-1">
            <NotYetBuilt title="Face framing check">
              Checking that your face is centred and in frame arrives with the vision module.
            </NotYetBuilt>
          </li>
        </ul>
      </div>

      <div>
        <label className="label" htmlFor="notes">
          Anything your interviewer should know about your setup? <span className="font-normal text-muted">(optional)</span>
        </label>
        <textarea id="notes" className="field min-h-16" maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. I use a screen reader, or I’ll be on a shared connection" />
      </div>

      <ErrorText>{error}</ErrorText>
      {saved && !saved.ready && (
        <p role="status" className="rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">
          Saved, but your camera, microphone or connection still needs attention before a video
          interview. Fix the items above and run the check again, or ask for an alternative.
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        {phase === "done" ? (
          <>
            <Button busy={busy} onClick={submit}>Save and continue</Button>
            <Button variant="secondary" onClick={run}>Run again</Button>
          </>
        ) : (
          <Button busy={running} onClick={run}>{running ? "Checking…" : "Start check"}</Button>
        )}
        <Button variant="ghost" onClick={onAccommodation}>I need an adjustment</Button>
      </div>
    </div>
  );
}

function Row({ label, state, detail }: { label: string; state: "pending" | "running" | "ok" | "warn" | "fail"; detail?: string }) {
  const icon = { pending: "○", running: "◌", ok: "✓", warn: "!", fail: "✕" }[state];
  const tone = { pending: "text-muted", running: "text-accent animate-pulse", ok: "text-ok", warn: "text-warn", fail: "text-danger" }[state];
  const sr = { pending: "not checked yet", running: "checking", ok: "OK", warn: "needs attention", fail: "problem" }[state];
  return (
    <li className="flex gap-3 text-sm">
      <span aria-hidden="true" className={cx("mt-px w-4 text-center font-semibold", tone)}>{icon}</span>
      <span>
        <span className="font-medium">{label}</span>
        <span className="sr-only">: {sr}</span>
        {detail && <span className="block text-ink-2">{detail}</span>}
      </span>
    </li>
  );
}
