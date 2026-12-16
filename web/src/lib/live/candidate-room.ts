/** Everything that runs on the candidate's device during the interview, owned in one
 * place so it can all be switched off together.
 *
 * Nothing starts until the candidate presses Join, and each measurement starts only if
 * the agreement in force covers it (the server re-checks every message). Leaving,
 * withdrawing, the interviewer ending the session, the agreement changing or the page
 * closing stops every device, tracker and upload.
 *
 * Camera lifecycle: the room owns one hidden processing <video> for the whole session, so
 * measurement never depends on what React renders. The visible self-view binds to the
 * current stream separately. If the camera disconnects, the room tries to reconnect it and
 * swaps the new track into the call and the trackers. */

import { api } from "@/lib/api";
import { AcousticTracker, type AcousticInfo } from "./acoustic";
import { AudioMeter, speechFrame } from "./audio";
import type { DeviceReport, FocusEvent, GazeCheck, Overlay, PipelineInfo, Scopes, ScreenEvent, ServerMessage, TrackerState, TrackingEvent } from "./protocol";
import { SessionRecorder } from "./recorder";
import { Mesh, type RemoteMedia } from "./rtc";
import { LiveSocket } from "./socket";
import { gpuSupport, VisionTracker } from "./vision";

export interface CandidateLive {
  session_id: string | null;
  open: boolean;
  scopes: Scopes;
  ice_servers: RTCIceServer[];
}

export type Part = "face" | "eyes" | "hands" | "pose" | "audio" | "direction" | "recording" | "transcript";
export type PartState = TrackerState | "starting";

export interface RoomSnapshot {
  status: "connecting" | "live" | "ended" | "left" | "lost" | "error";
  error: string | null;
  endedReason: string | null;
  scopes: Scopes;
  remotes: RemoteMedia[];
  local: MediaStream | null;
  camera: boolean;
  mic: boolean;
  /** Set when the microphone is on but the system delivers no sound. */
  micSilent: boolean;
  cameraLost: boolean;
  parts: Partial<Record<Part, PartState>>;
  calibration: { state: "none" | "running" | "done" | "failed"; error: number | null };
  /** The optional guided gaze check (its result is also sent to the interviewers). */
  gazeCheck: { state: "none" | "running" | "scoring" | "done" | "failed"; result: GazeCheck | null };
  /** Setup checks this interview uses (only those the agreement covers). */
  setup: {
    /** Null when full screen isn't part of this interview. */
    fullscreen: boolean | null;
    screen: { state: "off" | "sharing" | "declined" | "unsupported"; surface: ScreenEvent["surface"] };
  };
}

const initial: RoomSnapshot = {
  status: "connecting",
  error: null,
  endedReason: null,
  scopes: {},
  remotes: [],
  local: null,
  camera: true,
  mic: true,
  micSilent: false,
  cameraLost: false,
  parts: {},
  calibration: { state: "none", error: null },
  gazeCheck: { state: "none", result: null },
  setup: { fullscreen: null, screen: { state: "off", surface: null } },
};

const VIDEO: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };
const OVERLAY_HZ = 12;

export class CandidateRoom {
  private snap: RoomSnapshot = initial;
  private socket: LiveSocket | null = null;
  private mesh: Mesh | null = null;
  private stream: MediaStream | null = null;
  private vision: VisionTracker | null = null;
  private audio: AudioMeter | null = null;
  private acoustic: AcousticTracker | null = null;
  private acousticInfo: AcousticInfo | null = null;
  private recorder: SessionRecorder | null = null;
  private timers: number[] = [];
  private stopped = false;
  private reconnecting = false;
  private overlaySentAt = -Infinity;
  private unwatchFocus: (() => void) | null = null;
  private screenTrack: MediaStreamTrack | null = null;

  constructor(
    private csrf: string,
    private onChange: (s: RoomSnapshot) => void,
  ) {}

  private set(patch: Partial<RoomSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.onChange(this.snap);
  }

  private part(p: Part, s: PartState | null) {
    const parts = { ...this.snap.parts };
    if (s === null) delete parts[p];
    else parts[p] = s;
    this.set({ parts });
  }

  /** Join the room: turn on the devices the agreement covers, connect, start measuring. */
  async join() {
    try {
      const live = await api<CandidateLive>("/api/candidate/live");
      if (!live.open || !live.session_id) throw new Error("The interview room isn’t open yet.");
      const scopes = live.scopes;
      if (!scopes.live_video && !scopes.live_audio) throw new Error("Your agreement doesn’t cover a video interview.");
      this.set({ scopes });

      this.stream = await navigator.mediaDevices.getUserMedia({
        video: scopes.live_video ? VIDEO : false,
        audio: scopes.live_audio
          ? {
              // Prefer the system's default input (e.g. a headset). Without this Chrome can
              // reuse a per-site choice, such as a built-in mic that is switched off.
              deviceId: { ideal: "default" },
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            }
          : false,
      });
      if (this.stopped) return this.teardown();
      this.watchTracks();
      this.set({ local: this.stream });

      const socket = new LiveSocket(live.session_id, "candidate", this.csrf);
      this.socket = socket;
      socket.onClose = () => {
        if (this.snap.status === "live") this.finish("lost");
      };
      const welcome = await socket.connect();
      if (this.stopped) return this.teardown();
      // Create the mesh before yielding so no offer from the interviewer is missed.
      const mesh = new Mesh(socket, welcome.peer, welcome.ice_servers, this.stream);
      this.mesh = mesh;
      mesh.onChange = (remotes) => this.set({ remotes });
      mesh.start(welcome.peers);
      socket.on((m) => this.handle(m));
      this.set({ status: "live", scopes: welcome.scopes });
      this.every(15_000, () => socket.ping());
      socket.ping();
      this.watchFocus(welcome.scopes);
      await this.startMeasurement(welcome.scopes);
    } catch (e) {
      const message =
        e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError")
          ? "Your browser blocked the camera or microphone. Allow access for this site and try again."
          : e instanceof Error
            ? e.message
            : "Could not join the interview.";
      this.teardown();
      this.set({ status: "error", error: message });
    }
  }

  private every(ms: number, fn: () => void) {
    this.timers.push(window.setInterval(fn, ms));
  }

  private watchTracks() {
    const stream = this.stream;
    if (!stream) return;
    for (const t of stream.getVideoTracks()) t.addEventListener("ended", () => void this.reconnectCamera(), { once: true });
    for (const t of stream.getAudioTracks()) {
      // The system muted the input (e.g. a hardware switch or another app took it).
      t.addEventListener("mute", () => {
        if (!this.snap.mic || this.stopped) return;
        this.set({ micSilent: true });
        this.signal("tracking", { tracker: "microphone", state: "unavailable", reason: "delivering no sound (muted by the system or device)" });
      });
      t.addEventListener("unmute", () => {
        if (!this.snap.micSilent || this.stopped) return;
        this.set({ micSilent: false });
        this.signal("tracking", { tracker: "microphone", state: "resumed" });
      });
      if (t.muted) queueMicrotask(() => t.dispatchEvent(new Event("mute")));
    }
  }

  private async reconnectCamera() {
    if (this.stopped || this.reconnecting || !this.stream) return;
    this.reconnecting = true;
    this.set({ cameraLost: true });
    this.signal("tracking", { tracker: "camera", state: "unavailable", reason: "the camera disconnected" });
    for (const wait of [500, 1500, 4000]) {
      await new Promise((r) => setTimeout(r, wait));
      if (this.stopped || !this.stream) break;
      try {
        const fresh = await navigator.mediaDevices.getUserMedia({ video: VIDEO });
        const track = fresh.getVideoTracks()[0];
        if (this.stopped) {
          track.stop();
          break;
        }
        for (const old of this.stream.getVideoTracks()) this.stream.removeTrack(old);
        this.stream.addTrack(track);
        track.enabled = this.snap.camera;
        track.addEventListener("ended", () => void this.reconnectCamera(), { once: true });
        await this.mesh?.replaceTrack(track);
        // A new MediaStream object so every view rebinds to the new track.
        const next: MediaStream = new MediaStream(this.stream.getTracks());
        this.stream = next;
        this.vision?.setTrack(track);
        this.set({ local: next, cameraLost: false });
        this.signal("tracking", { tracker: "camera", state: "resumed" });
        this.reconnecting = false;
        return;
      } catch {
        // try again after a longer wait
      }
    }
    this.reconnecting = false;
  }

  private async startMeasurement(scopes: Scopes) {
    const socket = this.socket;
    const stream = this.stream;
    if (!socket || !stream) return;
    const tracking = (e: TrackingEvent) => this.signal("tracking", e);
    let visionReady: Promise<void> = Promise.resolve();

    const camera = stream.getVideoTracks()[0];
    if (scopes.visual_observation && camera) {
      for (const p of ["face", "eyes", "hands", "pose"] as const) this.part(p, "starting");
      const vision = new VisionTracker(camera, {
        onSample: (s) => {
          this.signal("visual", s);
          this.set({
            parts: {
              ...this.snap.parts,
              face: s.trackers.face,
              hands: s.trackers.hands,
              pose: s.trackers.pose,
              eyes: s.eyes ? (s.eyes.state === "ok" ? "ok" : "unavailable") : this.snap.parts.eyes,
            },
          });
        },
        onTracking: tracking,
        // Landmark positions for the interviewer's overlay: relayed, never stored. Sent as
        // the worker produces them (not on a page timer, which background tabs throttle).
        onOverlay: (data, at) => this.relayOverlay(data, at),
        // Timed by the frame that first showed the new direction, on the server's clock.
        onGaze: (event, at) => {
          if (!this.socket || !this.snap.camera) return;
          this.signal("gaze", event, Math.max(0, Math.round(this.socket.now() - (performance.now() - at))));
        },
      });
      this.vision = vision;
      visionReady = vision.start().catch(() => {
        for (const p of ["face", "eyes", "hands", "pose"] as const) this.part(p, "unavailable");
        tracking({ tracker: "face", state: "unavailable", reason: "tracking could not start in this browser" });
      });
    }

    const mic = stream.getAudioTracks()[0];
    const wantAudio = scopes.audio_observation || scopes.transcription;
    if (wantAudio && mic) {
      if (scopes.audio_observation) {
        this.part("direction", "starting");
        const acoustic = new AcousticTracker(mic);
        this.acoustic = acoustic;
        try {
          this.acousticInfo = await acoustic.start();
          this.part("direction", this.acousticInfo.state === "unavailable" ? "unavailable" : "ok");
          if (this.acousticInfo.state === "unavailable") {
            tracking({ tracker: "direction", state: "unavailable", reason: (this.acousticInfo.reason ?? "").slice(0, 120) });
          } else {
            tracking({ tracker: "direction", state: "started" });
          }
        } catch {
          this.acoustic = null;
          this.part("direction", "unavailable");
          tracking({ tracker: "direction", state: "unavailable", reason: "sound direction could not start" });
        }
      }
      const audio = new AudioMeter(stream, {
        now: () => socket.now(),
        onSample: scopes.audio_observation
          ? (s) => {
              const direction = this.acoustic?.summary();
              this.signal("audio", direction ? { ...s, direction } : s);
            }
          : undefined,
        onUtterance: scopes.transcription ? (a, b, pcm) => socket.sendBinary(speechFrame(a, b, pcm)) : undefined,
        onTurn: scopes.audio_observation ? (speaking, t) => this.signal("turn", { speaking }, t) : undefined,
      });
      this.audio = audio;
      if (scopes.audio_observation) this.part("audio", "starting");
      if (scopes.transcription) this.part("transcript", "ok");
      try {
        await audio.start();
        if (scopes.audio_observation) this.part("audio", "ok");
      } catch {
        this.audio = null;
        this.part("audio", scopes.audio_observation ? "unavailable" : null);
        this.part("transcript", scopes.transcription ? "unavailable" : null);
        tracking({ tracker: "audio", state: "unavailable", reason: "audio measurement could not start" });
      }
    }

    if (scopes.session_recording && SessionRecorder.supported()) {
      this.part("recording", "starting");
      const rec = new SessionRecorder(stream, this.csrf);
      this.recorder = rec;
      try {
        await rec.start(socket.now());
        this.part("recording", "ok");
      } catch {
        this.recorder = null;
        this.part("recording", "unavailable");
      }
    }

    // Report the measurement setup once a few seconds of measured rates exist.
    await visionReady;
    window.setTimeout(() => this.reportDevice(), 6000);
  }

  private relayOverlay(data: Overlay, at: number) {
    if (!this.socket || !this.snap.camera || !this.snap.scopes.visual_observation) return;
    const now = performance.now();
    if (now - this.overlaySentAt < 1000 / OVERLAY_HZ) return;
    this.overlaySentAt = now;
    // Capture time of the frame, on the server's clock, so it lines up with the video.
    const t = Math.max(0, Math.round(this.socket.now() - (now - at)));
    this.socket.send({ type: "overlay", t_ms: t, data });
  }

  private reportDevice() {
    if (this.stopped || !this.stream) return;
    const s = this.snap.scopes;
    if (!s.visual_observation && !s.audio_observation) return;
    const cam = this.stream.getVideoTracks()[0]?.getSettings() ?? {};
    const mic = this.stream.getAudioTracks()[0]?.getSettings() ?? {};
    const ac = this.acousticInfo;
    const gpu = gpuSupport();
    const pipelines: PipelineInfo[] = [...(this.vision?.pipelines() ?? [])];
    if (this.audio) pipelines.push({ name: "audio", state: "ok", runs_on: "audio-thread", target_fps: 50, measured_fps: this.audio.framesPerSecond() });
    if (ac) pipelines.push({ name: "direction", state: ac.state === "unavailable" ? "unavailable" : "ok", runs_on: ac.state === "unavailable" ? "none" : "worker", target_fps: ac.state === "unavailable" ? 0 : 23 });
    if (s.transcription) pipelines.push({ name: "transcription", state: "ok", runs_on: "server", target_fps: 0 });

    const limits: string[] = ["A webcam cannot measure pupil size; the pupil centre is estimated from the iris."];
    const w = cam.width ?? 0;
    // Measured eye-tracking rate (counted in the worker), not the camera's nominal rate.
    const eyeFps = pipelines.find((p) => p.name === "eyes")?.measured_fps ?? null;
    if (w && w < 640) limits.push(`Camera resolution ${w}×${cam.height ?? 0} limits eye detail.`);
    if (eyeFps !== null && eyeFps > 0 && eyeFps < 20) {
      limits.push(`Eyes measured at about ${Math.round(eyeFps)} frames per second: blink durations are accurate to about ±${Math.round(500 / eyeFps)} ms.`);
    }
    if (gpu === "none") limits.push("No GPU acceleration in this browser, so tracking runs on the CPU at lower rates.");
    else if (pipelines.some((p) => p.runs_on === "cpu")) limits.push("Some tracking fell back to the CPU, so it runs at a lower rate.");
    if (ac?.reason) limits.push(ac.reason);

    const report: DeviceReport = {
      camera_width: cam.width ?? 0,
      camera_height: cam.height ?? 0,
      camera_fps: Math.round((cam.frameRate ?? 0) * 10) / 10,
      mic_channels: ac?.channels ?? mic.channelCount ?? (this.stream.getAudioTracks().length ? 1 : 0),
      mic_sample_rate: mic.sampleRate ?? ac?.sampleRate ?? 0,
      mic_array: ac?.array ?? null,
      gpu,
      pipelines: pipelines.slice(0, 10),
      limits: limits.slice(0, 8).map((l) => l.slice(0, 200)),
    };
    this.signal("device", report);
  }

  private signal(kind: "visual" | "audio" | "tracking" | "device" | "turn" | "gaze" | "gaze_check" | "focus" | "screen", data: unknown, at?: number) {
    if (this.stopped) return;
    const s = this.snap.scopes;
    if (kind === "focus" && !s.fullscreen) return;
    if (kind === "screen" && !s.screen_share) return;
    if ((kind === "tracking" || kind === "device") && !s.visual_observation && !s.audio_observation) return;
    if (kind === "turn" && !s.audio_observation) return;
    this.socket?.send({ type: "signal", kind, t_ms: at ?? this.socket.now(), data });
  }

  private handle(m: ServerMessage) {
    if (m.type === "session_ended") this.finish("ended", m.reason);
    else if (m.type === "scopes") this.applyScopes(m.scopes);
    else if (m.type === "rejected") this.applyScopes({ ...this.snap.scopes, [m.scope]: false });
  }

  /** The agreement changed (or a message was refused): stop whatever it no longer covers.
   * Nothing new is started mid-interview. */
  private applyScopes(scopes: Scopes) {
    this.set({ scopes });
    if (!scopes.live_video && !scopes.live_audio) return this.finish("ended", "consent_withdrawn");
    if (!scopes.visual_observation && this.vision) {
      this.vision.stop();
      this.vision = null;
      for (const p of ["face", "eyes", "hands", "pose"] as const) this.part(p, null);
    }
    if (!scopes.audio_observation && this.acoustic) {
      this.acoustic.stop();
      this.acoustic = null;
      this.part("direction", null);
    }
    if (!scopes.audio_observation && !scopes.transcription && this.audio) {
      this.audio.stop();
      this.audio = null;
    }
    if (!scopes.audio_observation) this.part("audio", null);
    if (!scopes.transcription) this.part("transcript", null);
    if (!scopes.session_recording && this.recorder) {
      void this.recorder.stop();
      this.recorder = null;
      this.part("recording", null);
    }
    if (!scopes.fullscreen && this.unwatchFocus) {
      this.unwatchFocus();
      this.unwatchFocus = null;
      this.set({ setup: { ...this.snap.setup, fullscreen: null } });
    }
    if (!scopes.screen_share && this.screenTrack) this.stopScreen();
  }

  // ---------------------------------------------------------------- calibration

  get canCalibrate(): boolean {
    return this.vision !== null && this.snap.camera;
  }

  startCalibration() {
    this.set({ calibration: { state: "running", error: null } });
  }

  calibrationTarget(sx: number, sy: number) {
    this.vision?.calibrationTarget(sx, sy);
  }

  async finishCalibration(aspect: number) {
    const fit = (await this.vision?.finishCalibration(aspect)) ?? null;
    if (this.stopped) return;
    this.set({ calibration: fit ? { state: "done", error: fit.error } : { state: "failed", error: null } });
  }

  cancelCalibration() {
    this.vision?.cancelCalibration();
    this.set({ calibration: { state: this.vision?.calibrated ? "done" : "none", error: this.snap.calibration.error } });
  }

  // ---------------------------------------------------------------- guided gaze check

  startGazeCheck() {
    this.set({ gazeCheck: { state: "running", result: null } });
  }

  /** The step the candidate is following now (null between steps, while the next prompt shows). */
  gazeCheckStep(id: string | null) {
    this.vision?.checkStep(id);
  }

  async finishGazeCheck() {
    this.set({ gazeCheck: { state: "scoring", result: null } });
    const out = (await this.vision?.finishCheck()) ?? null;
    if (this.stopped) return;
    if (!out) return this.set({ gazeCheck: { state: "failed", result: null } });
    // A new eye correction makes an earlier screen calibration out of date: it was cleared.
    if (out.calibrationCleared) this.set({ calibration: { state: "none", error: null } });
    this.set({ gazeCheck: { state: "done", result: out.result } });
    this.signal("gaze_check", out.result);
  }

  cancelGazeCheck() {
    this.vision?.cancelCheck();
    this.set({ gazeCheck: { state: "none", result: null } });
  }

  // ---------------------------------------------------------------- setup checks

  /** Full screen, tab visibility and window focus, reported when they change and every few
   * seconds while not normal. Nothing about what else is on screen is read. */
  private watchFocus(scopes: Scopes) {
    if (!scopes.fullscreen) return;
    const state = (cause: FocusEvent["cause"]): FocusEvent => ({
      fullscreen: document.fullscreenEnabled ? document.fullscreenElement !== null : null,
      visible: document.visibilityState === "visible",
      focused: document.hasFocus(),
      cause,
    });
    const report = (cause: FocusEvent["cause"]) => {
      const s = state(cause);
      this.set({ setup: { ...this.snap.setup, fullscreen: s.fullscreen } });
      this.signal("focus", s);
    };
    const onFull = () => report(document.fullscreenElement ? "fullscreen_enter" : "fullscreen_exit");
    const onVis = () => report(document.visibilityState === "visible" ? "visible" : "hidden");
    const onBlur = () => report("blur");
    const onFocus = () => report("focus");
    document.addEventListener("fullscreenchange", onFull);
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      const s = state("state");
      if (s.fullscreen === false || !s.visible || !s.focused) this.signal("focus", s);
    }, 10_000);
    this.unwatchFocus = () => {
      document.removeEventListener("fullscreenchange", onFull);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
    report("state");
  }

  /** Must run from a click: browsers only allow full screen after a user gesture. */
  enterFullscreen() {
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
  }

  /** Ask the browser to share a screen. Must run from a click. */
  async shareScreen() {
    if (!this.snap.scopes.screen_share || this.stopped) return;
    const displays = displaysReported();
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.set({ setup: { ...this.snap.setup, screen: { state: "unsupported", surface: null } } });
      return this.signal("screen", { state: "unsupported", surface: null, displays } satisfies ScreenEvent);
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "monitor" },
        audio: false,
        // Chromium hints: offer whole screens first and leave this tab out of the list.
        ...({ monitorTypeSurfaces: "include", selfBrowserSurface: "exclude", surfaceSwitching: "include" } as object),
      } as DisplayMediaStreamOptions);
    } catch {
      this.set({ setup: { ...this.snap.setup, screen: { state: "declined", surface: null } } });
      return this.signal("screen", { state: "declined", surface: null, displays } satisfies ScreenEvent);
    }
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    if (this.stopped) return track.stop();
    this.screenTrack?.stop();
    this.screenTrack = track;
    const raw = (track.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface;
    const surface: ScreenEvent["surface"] = raw === "monitor" || raw === "window" || raw === "browser" ? raw : "unknown";
    track.addEventListener("ended", () => this.stopScreen(), { once: true });
    this.set({ setup: { ...this.snap.setup, screen: { state: "sharing", surface } } });
    this.signal("screen", { state: "sharing", surface, displays } satisfies ScreenEvent);
    await this.mesh?.setScreen(track);
  }

  stopScreen() {
    const track = this.screenTrack;
    if (!track) return;
    this.screenTrack = null;
    track.stop();
    void this.mesh?.setScreen(null);
    this.set({ setup: { ...this.snap.setup, screen: { state: "off", surface: null } } });
    this.signal("screen", { state: "stopped", surface: null, displays: displaysReported() } satisfies ScreenEvent);
  }

  // ---------------------------------------------------------------- controls

  setCamera(on: boolean) {
    for (const t of this.stream?.getVideoTracks() ?? []) t.enabled = on;
    if (this.vision) this.vision.paused = !on;
    this.signal("tracking", { tracker: "camera", state: on ? "resumed" : "stopped" } satisfies TrackingEvent);
    this.set({ camera: on });
  }

  setMic(on: boolean) {
    for (const t of this.stream?.getAudioTracks() ?? []) t.enabled = on;
    this.audio?.setPaused(!on);
    this.acoustic?.setPaused(!on);
    this.signal("tracking", { tracker: "microphone", state: on ? "resumed" : "stopped" } satisfies TrackingEvent);
    this.set({ mic: on, micSilent: on ? this.snap.micSilent : false });
  }

  leave() {
    this.finish("left");
  }

  private finish(status: "ended" | "left" | "lost", reason: string | null = null) {
    if (this.stopped && this.snap.status !== "live") return;
    this.teardown();
    // Only when the interview itself finishes: a remount (or React's development double
    // mount) tears the room down too, and must not take the candidate out of full screen.
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    this.set({ status, endedReason: reason, remotes: [], local: null, parts: {} });
  }

  /** Switch every device, tracker, upload and connection off. Idempotent. */
  teardown() {
    this.stopped = true;
    this.unwatchFocus?.();
    this.unwatchFocus = null;
    this.screenTrack?.stop();
    this.screenTrack = null;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.vision?.stop();
    this.vision = null;
    this.audio?.stop();
    this.audio = null;
    this.acoustic?.stop();
    this.acoustic = null;
    void this.recorder?.stop();
    this.recorder = null;
    this.mesh?.close();
    this.mesh = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    this.socket?.close();
    this.socket = null;
  }
}

/** Whether the computer reports more than one display (Window Management API, Chromium). */
function displaysReported(): ScreenEvent["displays"] {
  const extended = (window.screen as Screen & { isExtended?: boolean }).isExtended;
  return extended === true ? "several" : extended === false ? "one" : "unknown";
}
