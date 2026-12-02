/** Everything that runs on the candidate's device during the interview, owned in one
 * place so it can all be switched off together.
 *
 * Nothing starts until the candidate presses Join, and each measurement starts only if
 * the agreement in force covers it (the server re-checks every message). Leaving,
 * withdrawing, the interviewer ending the session, the agreement changing or the page
 * closing stops every device, tracker and upload. */

import { api } from "@/lib/api";
import { AudioMeter, speechFrame } from "./audio";
import type { Scopes, ServerMessage, TrackerState, TrackingEvent } from "./protocol";
import { SessionRecorder } from "./recorder";
import { Mesh, type RemoteMedia } from "./rtc";
import { LiveSocket } from "./socket";
import { VisionTracker } from "./vision";

export interface CandidateLive {
  session_id: string | null;
  open: boolean;
  scopes: Scopes;
  ice_servers: RTCIceServer[];
}

export type Part = "face" | "hands" | "pose" | "audio" | "recording" | "transcript";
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
  parts: Partial<Record<Part, PartState>>;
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
  parts: {},
};

export class CandidateRoom {
  private snap: RoomSnapshot = initial;
  private socket: LiveSocket | null = null;
  private mesh: Mesh | null = null;
  private stream: MediaStream | null = null;
  private vision: VisionTracker | null = null;
  private audio: AudioMeter | null = null;
  private recorder: SessionRecorder | null = null;
  private pinger: number | null = null;
  private stopped = false;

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
  async join(selfView: HTMLVideoElement) {
    try {
      const live = await api<CandidateLive>("/api/candidate/live");
      if (!live.open || !live.session_id) throw new Error("The interview room isn’t open yet.");
      const scopes = live.scopes;
      if (!scopes.live_video && !scopes.live_audio) throw new Error("Your agreement doesn’t cover a video interview.");
      this.set({ scopes });

      this.stream = await navigator.mediaDevices.getUserMedia({
        video: scopes.live_video ? { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } } : false,
        audio: scopes.live_audio ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false,
      });
      if (this.stopped) return this.teardown();
      selfView.srcObject = this.stream;
      await selfView.play().catch(() => undefined);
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
      this.pinger = window.setInterval(() => socket.ping(), 15_000);
      socket.ping();
      await this.startMeasurement(welcome.scopes, selfView);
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

  private async startMeasurement(scopes: Scopes, selfView: HTMLVideoElement) {
    const socket = this.socket;
    const stream = this.stream;
    if (!socket || !stream) return;
    const tracking = (e: TrackingEvent) => this.signal("tracking", e);

    if (scopes.visual_observation && stream.getVideoTracks().length) {
      for (const p of ["face", "hands", "pose"] as const) this.part(p, "starting");
      const vision = new VisionTracker(selfView, {
        onSample: (s) => {
          this.signal("visual", s);
          this.set({ parts: { ...this.snap.parts, face: s.trackers.face, hands: s.trackers.hands, pose: s.trackers.pose } });
        },
        onTracking: tracking,
      });
      this.vision = vision;
      vision.start().catch(() => {
        for (const p of ["face", "hands", "pose"] as const) this.part(p, "unavailable");
        tracking({ tracker: "face", state: "unavailable", reason: "tracking could not start in this browser" });
      });
    }

    const wantAudio = scopes.audio_observation || scopes.transcription;
    if (wantAudio && stream.getAudioTracks().length) {
      const audio = new AudioMeter(stream, {
        now: () => socket.now(),
        onSample: scopes.audio_observation ? (s) => this.signal("audio", s) : undefined,
        onUtterance: scopes.transcription ? (a, b, pcm) => socket.sendBinary(speechFrame(a, b, pcm)) : undefined,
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
  }

  private signal(kind: "visual" | "audio" | "tracking", data: unknown) {
    if (this.stopped) return;
    const s = this.snap.scopes;
    if (kind === "tracking" && !s.visual_observation && !s.audio_observation) return;
    this.socket?.send({ type: "signal", kind, t_ms: this.socket.now(), data });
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
      for (const p of ["face", "hands", "pose"] as const) this.part(p, null);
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
  }

  setCamera(on: boolean) {
    for (const t of this.stream?.getVideoTracks() ?? []) t.enabled = on;
    if (this.vision) this.vision.paused = !on;
    this.signal("tracking", { tracker: "camera", state: on ? "resumed" : "stopped" } satisfies TrackingEvent);
    this.set({ camera: on });
  }

  setMic(on: boolean) {
    for (const t of this.stream?.getAudioTracks() ?? []) t.enabled = on;
    this.audio?.setPaused(!on);
    this.signal("tracking", { tracker: "microphone", state: on ? "resumed" : "stopped" } satisfies TrackingEvent);
    this.set({ mic: on });
  }

  leave() {
    this.finish("left");
  }

  private finish(status: "ended" | "left" | "lost", reason: string | null = null) {
    if (this.stopped && this.snap.status !== "live") return;
    this.teardown();
    this.set({ status, endedReason: reason, remotes: [], local: null, parts: {} });
  }

  /** Switch every device, tracker, upload and connection off. Idempotent. */
  teardown() {
    this.stopped = true;
    if (this.pinger !== null) clearInterval(this.pinger);
    this.pinger = null;
    this.vision?.stop();
    this.vision = null;
    this.audio?.stop();
    this.audio = null;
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
