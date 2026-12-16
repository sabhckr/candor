/** The interviewer's side of the live room: their own camera (optional), the candidate's
 * video, and the stream of measurements, transcript and observations. Joining loads what
 * happened so far from the replay endpoint, then follows the socket. */

import { api, type Companions, type Schemas } from "@/lib/api";
import { AudioMeter } from "./audio";
import { OverlayBuffer } from "./overlay-buffer";
import type {
  AudioSample,
  AppsEvent,
  FocusEvent,
  PhoneEvent,
  ScreenEvent,
  Capabilities,
  Category,
  DeviceReport,
  Observation,
  PeerInfo,
  Scopes,
  ServerMessage,
  TrackingEvent,
  TranscriptSegment,
  TurnEvent,
  GazeEvent,
  GazeCheck,
  VisualSample,
} from "./protocol";
import { Mesh, type RemoteMedia } from "./rtc";
import { insertSorted, type Timed } from "./series";
import { LiveSocket } from "./socket";

export type Replay = Schemas["SessionReplayOut"];

/** Keep about two hours of per-second samples in memory. */
const MAX_SAMPLES = 7200;

export interface StaffSnapshot {
  status: "connecting" | "live" | "ended" | "lost" | "error";
  error: string | null;
  endedReason: string | null;
  meta: Pick<Replay, "candidate_name" | "mode" | "session"> | null;
  scopes: Scopes;
  peers: PeerInfo[];
  remotes: RemoteMedia[];
  local: MediaStream | null;
  capabilities: Capabilities | null;
  categories: Category[];
  visual: Timed<VisualSample>[];
  audio: Timed<AudioSample>[];
  tracking: Timed<TrackingEvent>[];
  devices: Timed<DeviceReport>[];
  turns: Timed<TurnEvent>[];
  /** Approximate gaze-direction changes, timed by the frame that first showed them. */
  gaze: Timed<GazeEvent>[];
  /** Results of the guided gaze checks the candidate chose to run. */
  gazeChecks: Timed<GazeCheck>[];
  /** Setup checks, when the interview uses them. */
  focus: Timed<FocusEvent>[];
  screen: Timed<ScreenEvent>[];
  apps: Timed<AppsEvent>[];
  phone: Timed<PhoneEvent>[];
  /** What the paired app check helper and phone report now (the candidate sees the same). */
  companions: Companions | null;
  /** Whether this interviewer's own speech timing is measured (needs their microphone). */
  ownTurns: "measuring" | "no-mic" | "not-agreed";
  /** The candidate's video as received here, measured from WebRTC statistics (live only). */
  video: { fps: number | null; delayMs: number | null } | null;
  observations: Observation[];
  transcript: TranscriptSegment[];
}

const empty: StaffSnapshot = {
  status: "connecting",
  error: null,
  endedReason: null,
  meta: null,
  scopes: {},
  peers: [],
  remotes: [],
  local: null,
  capabilities: null,
  categories: [],
  visual: [],
  audio: [],
  tracking: [],
  devices: [],
  turns: [],
  gaze: [],
  gazeChecks: [],
  focus: [],
  screen: [],
  apps: [],
  phone: [],
  companions: null,
  ownTurns: "no-mic",
  video: null,
  observations: [],
  transcript: [],
};

function upsertObs(list: Observation[], o: Observation): Observation[] {
  const i = list.findIndex((x) => x.id === o.id);
  if (i < 0) return [...list, o];
  const next = list.slice();
  next[i] = o;
  return next;
}

export class StaffRoom {
  private snap: StaffSnapshot = empty;
  private socket: LiveSocket | null = null;
  private mesh: Mesh | null = null;
  private stream: MediaStream | null = null;
  private pinger: number | null = null;
  private delayTimer: number | null = null;
  private companionTimer: number | null = null;
  private meter: AudioMeter | null = null;
  private stopped = false;

  constructor(
    private sessionId: string,
    private csrf: string,
    private onChange: (s: StaffSnapshot) => void,
    /** Landmark overlay frames, outside React state (12 per second). */
    readonly overlay: OverlayBuffer = new OverlayBuffer(),
  ) {}

  private set(patch: Partial<StaffSnapshot> | ((s: StaffSnapshot) => Partial<StaffSnapshot>)) {
    const p = typeof patch === "function" ? patch(this.snap) : patch;
    this.snap = { ...this.snap, ...p };
    this.onChange(this.snap);
  }

  now(): number {
    return this.socket?.now() ?? 0;
  }

  async join(withMedia: boolean) {
    try {
      if (withMedia) {
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 } },
          audio: { echoCancellation: true, noiseSuppression: true },
        });
        if (this.stopped) return this.teardown();
        this.set({ local: this.stream });
      }
      const socket = new LiveSocket(this.sessionId, "staff", this.csrf);
      this.socket = socket;
      socket.onClose = () => {
        if (this.snap.status === "live") {
          this.teardown();
          this.set({ status: "lost", remotes: [], local: null });
        }
      };
      const welcome = await socket.connect();
      if (this.stopped) return this.teardown();
      const mesh = new Mesh(socket, welcome.peer, welcome.ice_servers, this.stream);
      this.mesh = mesh;
      mesh.onChange = (remotes) => this.set({ remotes });
      mesh.start(welcome.peers);
      socket.on((m) => this.handle(m));
      this.set({
        status: "live",
        scopes: welcome.scopes,
        peers: welcome.peers,
        capabilities: welcome.capabilities ?? null,
        categories: welcome.categories ?? [],
      });
      this.pinger = window.setInterval(() => socket.ping(), 15_000);
      socket.ping();
      this.delayTimer = window.setInterval(() => void this.measureVideoDelay(), 2000);
      if (welcome.scopes.app_check || welcome.scopes.phone_companion) {
        void this.loadCompanions();
        this.companionTimer = window.setInterval(() => void this.loadCompanions(), 5000);
      }
      await this.startTurns(welcome.scopes);
      await this.loadBacklog();
    } catch (e) {
      this.teardown();
      const message =
        e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "NotFoundError")
          ? "Your camera or microphone isn’t available. You can join without them to observe."
          : e instanceof Error
            ? e.message
            : "Could not join the room.";
      this.set({ status: "error", error: message });
    }
  }

  /** Measure when this interviewer starts and stops speaking (voice activity only, no
   * audio leaves the device), so answer timing can be shown. */
  private async startTurns(scopes: Scopes) {
    const socket = this.socket;
    const stream = this.stream;
    if (!scopes.audio_observation) return this.set({ ownTurns: "not-agreed" });
    if (!socket || !stream?.getAudioTracks().length) return this.set({ ownTurns: "no-mic" });
    const meter = new AudioMeter(stream, {
      now: () => socket.now(),
      onTurn: (speaking, t) => socket.send({ type: "signal", kind: "turn", t_ms: t, data: { speaking } }),
    });
    try {
      await meter.start();
      this.meter = meter;
      this.set({ ownTurns: "measuring" });
    } catch {
      this.set({ ownTurns: "no-mic" });
    }
  }

  private async measureVideoDelay() {
    const candidate = this.snap.peers.find((p) => p.role === "candidate");
    if (!candidate || !this.mesh) return;
    const v = await this.mesh.videoStats(candidate.id).catch(() => ({ delayMs: null, fps: null }));
    if (v.delayMs !== null) this.overlay.videoDelayMs = v.delayMs;
    if (v.fps !== null || v.delayMs !== null) this.set({ video: v });
  }

  private async loadCompanions() {
    const c = await api<Companions>(`/api/live/${this.sessionId}/companions`).catch(() => null);
    if (c && !this.stopped) this.set({ companions: c });
  }

  private async loadBacklog() {
    const r = await api<Replay>(`/api/live/${this.sessionId}/replay`);
    this.set((s) => {
      let visual = s.visual;
      let audio = s.audio;
      let tracking = s.tracking;
      let devices = s.devices;
      let turns = s.turns;
      let gaze = s.gaze;
      let gazeChecks = s.gazeChecks;
      let focus = s.focus;
      let screen = s.screen;
      let apps = s.apps;
      let phone = s.phone;
      for (const sig of r.signals) {
        const item: Timed<unknown> = { t: sig.t_ms, d: sig.data };
        if (sig.kind === "visual") visual = insertSorted(visual, item as Timed<VisualSample>, MAX_SAMPLES);
        else if (sig.kind === "audio") audio = insertSorted(audio, item as Timed<AudioSample>, MAX_SAMPLES);
        else if (sig.kind === "device") devices = insertSorted(devices, item as Timed<DeviceReport>, MAX_SAMPLES);
        else if (sig.kind === "turn") turns = insertSorted(turns, item as Timed<TurnEvent>, MAX_SAMPLES);
        else if (sig.kind === "gaze") gaze = insertSorted(gaze, item as Timed<GazeEvent>, MAX_SAMPLES);
        else if (sig.kind === "gaze_check") gazeChecks = insertSorted(gazeChecks, item as Timed<GazeCheck>, MAX_SAMPLES);
        else if (sig.kind === "focus") focus = insertSorted(focus, item as Timed<FocusEvent>, MAX_SAMPLES);
        else if (sig.kind === "screen") screen = insertSorted(screen, item as Timed<ScreenEvent>, MAX_SAMPLES);
        else if (sig.kind === "apps") apps = insertSorted(apps, item as Timed<AppsEvent>, MAX_SAMPLES);
        else if (sig.kind === "phone") phone = insertSorted(phone, item as Timed<PhoneEvent>, MAX_SAMPLES);
        else tracking = insertSorted(tracking, item as Timed<TrackingEvent>, MAX_SAMPLES);
      }
      let observations = s.observations;
      for (const o of r.observations) observations = upsertObs(observations, o);
      const seen = new Set(s.transcript.map((t) => t.id));
      const transcript = [...r.transcript.filter((t) => !seen.has(t.id)), ...s.transcript].sort((a, b) => a.start_ms - b.start_ms);
      return {
        meta: { candidate_name: r.candidate_name, mode: r.mode, session: r.session },
        visual,
        audio,
        tracking,
        devices,
        turns,
        gaze,
        gazeChecks,
        focus,
        screen,
        apps,
        phone,
        observations,
        transcript,
        categories: r.categories.filter((c) => c.enabled),
      };
    });
  }

  private handle(m: ServerMessage) {
    switch (m.type) {
      case "signal": {
        const t = m.t_ms;
        if (m.kind === "visual") this.set((s) => ({ visual: insertSorted(s.visual, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "audio") this.set((s) => ({ audio: insertSorted(s.audio, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "device") this.set((s) => ({ devices: insertSorted(s.devices, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "turn") this.set((s) => ({ turns: insertSorted(s.turns, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "gaze") this.set((s) => ({ gaze: insertSorted(s.gaze, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "gaze_check") this.set((s) => ({ gazeChecks: insertSorted(s.gazeChecks, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "focus") this.set((s) => ({ focus: insertSorted(s.focus, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "screen") this.set((s) => ({ screen: insertSorted(s.screen, { t, d: m.data }, MAX_SAMPLES) }));
        else if (m.kind === "apps") {
          this.set((s) => ({ apps: insertSorted(s.apps, { t, d: m.data }, MAX_SAMPLES) }));
          void this.loadCompanions();
        } else if (m.kind === "phone") {
          this.set((s) => ({ phone: insertSorted(s.phone, { t, d: m.data }, MAX_SAMPLES) }));
          void this.loadCompanions();
        }
        else this.set((s) => ({ tracking: insertSorted(s.tracking, { t, d: m.data }, MAX_SAMPLES) }));
        break;
      }
      case "overlay":
        this.overlay.push(m.t_ms, m.data);
        break;
      case "observation":
      case "observation_updated":
        this.set((s) => ({ observations: upsertObs(s.observations, m.observation) }));
        break;
      case "transcript":
        this.set((s) => (s.transcript.some((x) => x.id === m.segment.id) ? {} : { transcript: [...s.transcript, m.segment] }));
        break;
      case "scopes":
        this.set({ scopes: m.scopes });
        break;
      case "capability":
        this.set((s) => ({
          capabilities: s.capabilities ? { ...s.capabilities, transcription: m.transcription, transcription_detail: m.detail } : s.capabilities,
        }));
        break;
      case "peer_joined":
        this.set((s) => ({ peers: [...s.peers.filter((p) => p.id !== m.peer.id), m.peer] }));
        break;
      case "peer_left":
        this.set((s) => ({ peers: s.peers.filter((p) => p.id !== m.peer.id) }));
        break;
      case "session_ended":
        this.teardown();
        this.set({ status: "ended", endedReason: m.reason, remotes: [], local: null, peers: [] });
        break;
    }
  }

  async review(o: Observation, status: "noted" | "dismissed" | "unreviewed") {
    const updated = await api<Observation>(`/api/observations/${o.id}/review`, { method: "POST", body: { status } });
    this.set((s) => ({ observations: upsertObs(s.observations, updated) }));
  }

  async note(n: { t_ms: number; category_key: string; title: string; detail: string }) {
    const created = await api<Observation>(`/api/live/${this.sessionId}/observations`, { method: "POST", body: n });
    this.set((s) => ({ observations: upsertObs(s.observations, created) }));
  }

  async end() {
    await api(`/api/live/${this.sessionId}/end`, { method: "POST", body: { reason: "completed" } });
  }

  setMedia(kind: "video" | "audio", on: boolean) {
    for (const t of kind === "video" ? (this.stream?.getVideoTracks() ?? []) : (this.stream?.getAudioTracks() ?? [])) t.enabled = on;
    if (kind === "audio") this.meter?.setPaused(!on);
  }

  teardown() {
    this.stopped = true;
    if (this.pinger !== null) clearInterval(this.pinger);
    this.pinger = null;
    if (this.delayTimer !== null) clearInterval(this.delayTimer);
    this.delayTimer = null;
    if (this.companionTimer !== null) clearInterval(this.companionTimer);
    this.companionTimer = null;
    this.meter?.stop();
    this.meter = null;
    this.overlay.clear();
    this.mesh?.close();
    this.mesh = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    this.socket?.close();
    this.socket = null;
  }
}
