/** The interviewer's side of the live room: their own camera (optional), the candidate's
 * video, and the stream of measurements, transcript and observations. Joining loads what
 * happened so far from the replay endpoint, then follows the socket. */

import { api, type Schemas } from "@/lib/api";
import type {
  AudioSample,
  Capabilities,
  Category,
  Observation,
  PeerInfo,
  Scopes,
  ServerMessage,
  TrackingEvent,
  TranscriptSegment,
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
  private stopped = false;

  constructor(
    private sessionId: string,
    private csrf: string,
    private onChange: (s: StaffSnapshot) => void,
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

  private async loadBacklog() {
    const r = await api<Replay>(`/api/live/${this.sessionId}/replay`);
    this.set((s) => {
      let visual = s.visual;
      let audio = s.audio;
      let tracking = s.tracking;
      for (const sig of r.signals) {
        const item: Timed<unknown> = { t: sig.t_ms, d: sig.data };
        if (sig.kind === "visual") visual = insertSorted(visual, item as Timed<VisualSample>, MAX_SAMPLES);
        else if (sig.kind === "audio") audio = insertSorted(audio, item as Timed<AudioSample>, MAX_SAMPLES);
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
        else this.set((s) => ({ tracking: insertSorted(s.tracking, { t, d: m.data }, MAX_SAMPLES) }));
        break;
      }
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
  }

  teardown() {
    this.stopped = true;
    if (this.pinger !== null) clearInterval(this.pinger);
    this.pinger = null;
    this.mesh?.close();
    this.mesh = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    this.socket?.close();
    this.socket = null;
  }
}
