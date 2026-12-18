/** Peer-to-peer media between everyone in the room (a small mesh). Media never passes
 * through Candor's server; it only relays offers, answers and ICE candidates.
 *
  * Glare-free rule: for each pair, the peer with the smaller id makes the first offer. Later
 * offers (screen sharing starting or stopping) can come from either side; if two offers
 * cross, the peer with the larger id gives way and offers again afterwards. */

import type { LiveSocket } from "./socket";
import type { PeerInfo, RtcPayload, ServerMessage } from "./protocol";

export interface RemoteMedia {
  peer: PeerInfo;
  stream: MediaStream;
  /** A second video the peer shares (the candidate's screen), if any. Live only. */
  screen: MediaStream | null;
  state: RTCPeerConnectionState;
}

export class Mesh {
  private pcs = new Map<string, RTCPeerConnection>();
  private peers = new Map<string, PeerInfo>();
  private streams = new Map<string, MediaStream>();
  // Per peer: the id of the first stream received (camera and microphone) and any other.
  private mainId = new Map<string, string>();
  private screens = new Map<string, MediaStream>();
  private screen: { track: MediaStreamTrack; stream: MediaStream } | null = null;
  private reoffer = new Set<string>();
  private pendingIce = new Map<string, RTCIceCandidateInit[]>();
  // Per peer: a pending ICE restart while the connection is down, and how many were tried.
  private restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private restartAttempts = new Map<string, number>();
  private off: () => void;
  onChange: (remotes: RemoteMedia[]) => void = () => {};

  constructor(
    private socket: LiveSocket,
    private self: PeerInfo,
    private iceServers: RTCIceServer[],
    private local: MediaStream | null,
  ) {
    this.off = socket.on((m) => void this.handle(m));
  }

  /** Call once with the peers already present at join time. */
  start(existing: PeerInfo[]) {
    for (const p of existing) this.addPeer(p);
  }

  private emit() {
    this.onChange(
      [...this.peers.values()].map((peer) => ({
        peer,
        stream: this.streams.get(peer.id) ?? new MediaStream(),
        screen: this.screens.get(peer.id) ?? null,
        state: this.pcs.get(peer.id)?.connectionState ?? "new",
      })),
    );
  }

  private addPeer(peer: PeerInfo) {
    this.peers.set(peer.id, peer);
    if (this.self.id < peer.id) void this.offer(peer.id);
    this.emit();
  }

  private pc(peerId: string): RTCPeerConnection {
    let pc = this.pcs.get(peerId);
    if (pc) return pc;
    pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pcs.set(peerId, pc);
    if (this.local) for (const track of this.local.getTracks()) pc.addTrack(track, this.local);
    else {
      // Receive-only (e.g. an observer without a camera).
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) this.relay(peerId, { kind: "candidate", candidate: e.candidate.toJSON() });
    };
    if (this.screen) pc.addTrack(this.screen.track, this.screen.stream);
    pc.ontrack = (e) => {
      const sid = e.streams[0]?.id ?? "";
      if (!this.mainId.has(peerId)) this.mainId.set(peerId, sid);
      if (sid && sid !== this.mainId.get(peerId)) {
        // A second stream: the shared screen. Dropped when the sender removes it.
        const screen = new MediaStream([e.track]);
        this.screens.set(peerId, screen);
        const drop = () => {
          if (this.screens.get(peerId) === screen) this.screens.delete(peerId);
          this.emit();
        };
        e.streams[0].addEventListener("removetrack", drop, { once: true });
        e.track.addEventListener("ended", drop, { once: true });
        this.emit();
        return;
      }
      const stream = this.streams.get(peerId) ?? new MediaStream();
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      this.streams.set(peerId, stream);
      this.emit();
    };
    pc.onconnectionstatechange = () => {
      this.emit();
      this.watchConnection(peerId, pc);
    };
    return pc;
  }

  /** A connection that drops or fails is restarted (new ICE candidates, same call) instead
   * of leaving a frozen or black video. The peer that made the first offer restarts it, so
   * the two sides do not both try; it keeps trying, less often, until it connects. */
  private watchConnection(peerId: string, pc: RTCPeerConnection) {
    const state = pc.connectionState;
    if (state === "connected") {
      this.clearRestart(peerId);
      this.restartAttempts.delete(peerId);
      return;
    }
    if ((state !== "failed" && state !== "disconnected") || this.restartTimers.has(peerId)) return;
    if (this.self.id >= peerId) return;
    const attempts = this.restartAttempts.get(peerId) ?? 0;
    // A drop often recovers by itself within a few seconds; a failure does not.
    const wait = state === "failed" ? Math.min(30_000, 1000 * 2 ** attempts) : 5000;
    this.restartTimers.set(
      peerId,
      setTimeout(() => {
        this.restartTimers.delete(peerId);
        // Recovered, closed, or already reconnecting: nothing to do (a later drop or
        // failure schedules again).
        if (this.pcs.get(peerId) !== pc || (pc.connectionState !== "failed" && pc.connectionState !== "disconnected")) return;
        this.restartAttempts.set(peerId, attempts + 1);
        if (pc.signalingState === "stable") void this.offer(peerId, true).catch(() => undefined);
        // Still down after this attempt: try again (the state may not change to tell us).
        this.watchConnection(peerId, pc);
      }, wait),
    );
  }

  private clearRestart(peerId: string) {
    const t = this.restartTimers.get(peerId);
    if (t) clearTimeout(t);
    this.restartTimers.delete(peerId);
  }

  private relay(to: string, data: RtcPayload) {
    this.socket.send({ type: "rtc", to, data });
  }

  private async offer(peerId: string, iceRestart = false) {
    const pc = this.pc(peerId);
    await pc.setLocalDescription(await pc.createOffer(iceRestart ? { iceRestart: true } : undefined));
    if (pc.localDescription) this.relay(peerId, { kind: "description", description: pc.localDescription.toJSON() });
  }

  private async handle(m: ServerMessage) {
    if (m.type === "peer_joined") this.addPeer(m.peer);
    else if (m.type === "peer_left") this.dropPeer(m.peer.id);
    else if (m.type === "rtc") {
      const pc = this.pc(m.from);
      if (m.data.kind === "description") {
        const desc = m.data.description;
        if (desc.type === "offer" && pc.signalingState !== "stable") {
          // Offers crossed. The smaller id wins; the other side rolls back and re-offers.
          if (this.self.id < m.from) return;
          await pc.setLocalDescription({ type: "rollback" });
          this.reoffer.add(m.from);
        }
        await pc.setRemoteDescription(desc);
        for (const c of this.pendingIce.get(m.from) ?? []) await pc.addIceCandidate(c).catch(() => {});
        this.pendingIce.delete(m.from);
        if (m.data.description.type === "offer") {
          await pc.setLocalDescription(await pc.createAnswer());
          if (pc.localDescription) this.relay(m.from, { kind: "description", description: pc.localDescription.toJSON() });
        }
        if (pc.signalingState === "stable" && this.reoffer.delete(m.from)) void this.offer(m.from);
      } else if (pc.remoteDescription) {
        await pc.addIceCandidate(m.data.candidate).catch(() => {});
      } else {
        this.pendingIce.set(m.from, [...(this.pendingIce.get(m.from) ?? []), m.data.candidate]);
      }
    }
  }

  private dropPeer(peerId: string) {
    this.clearRestart(peerId);
    this.restartAttempts.delete(peerId);
    this.mainId.delete(peerId);
    this.screens.delete(peerId);
    this.reoffer.delete(peerId);
    this.pcs.get(peerId)?.close();
    this.pcs.delete(peerId);
    this.peers.delete(peerId);
    this.streams.delete(peerId);
    this.pendingIce.delete(peerId);
    this.emit();
  }

  /** Start or stop sending a shared screen to every peer (renegotiates each connection). */
  async setScreen(track: MediaStreamTrack | null) {
    const old = this.screen;
    this.screen = track ? { track, stream: new MediaStream([track]) } : null;
    for (const [peerId, pc] of this.pcs) {
      if (old) {
        const sender = pc.getSenders().find((s) => s.track === old.track);
        if (sender) pc.removeTrack(sender);
      }
      if (this.screen) pc.addTrack(this.screen.track, this.screen.stream);
      if (pc.signalingState === "stable") await this.offer(peerId).catch(() => undefined);
      else this.reoffer.add(peerId);
    }
  }

  /** Swap a local track (e.g. a camera reconnected) without renegotiating. */
  async replaceTrack(track: MediaStreamTrack) {
    for (const pc of this.pcs.values()) {
      const sender = pc.getSenders().find((x) => (x.track !== this.screen?.track && x.track?.kind === track.kind) || (!x.track && x.dtmf === null && track.kind === "video"));
      await sender?.replaceTrack(track).catch(() => undefined);
    }
  }

  /** Estimated delay between capture and display of a peer's video: jitter buffer plus
   * half the round trip. Null when the browser doesn't report it yet. */
  private prevVideo = new Map<string, { buffer: number; emitted: number; frames: number; t: number }>();

  /** Received video from a peer, measured between this call and the previous one:
   * frames rendered per second, and how far the displayed video lags capture (jitter buffer
   * plus half the round trip). Null fields were not measurable. */
  async videoStats(peerId: string): Promise<{ delayMs: number | null; fps: number | null }> {
    const pc = this.pcs.get(peerId);
    if (!pc) return { delayMs: null, fps: null };
    const stats = await pc.getStats();
    let inbound: { buffer: number; emitted: number; frames: number; t: number } | null = null;
    let rtt: number | null = null;
    stats.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "video") {
        inbound = { buffer: r.jitterBufferDelay ?? 0, emitted: r.jitterBufferEmittedCount ?? 0, frames: r.framesDecoded ?? 0, t: r.timestamp };
      }
      if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated && typeof r.currentRoundTripTime === "number") {
        rtt = r.currentRoundTripTime * 1000;
      }
    });
    if (!inbound) return { delayMs: null, fps: null };
    const now = inbound as { buffer: number; emitted: number; frames: number; t: number };
    const prev = this.prevVideo.get(peerId);
    this.prevVideo.set(peerId, now);
    if (!prev || now.t <= prev.t) return { delayMs: null, fps: null };
    const emitted = now.emitted - prev.emitted;
    const delayMs = emitted > 0 ? Math.round(((now.buffer - prev.buffer) / emitted) * 1000 + (rtt ?? 0) / 2) : null;
    const fps = Math.round(((now.frames - prev.frames) * 1000 * 10) / (now.t - prev.t)) / 10;
    return { delayMs, fps };
  }

  close() {
    this.off();
    for (const t of this.restartTimers.values()) clearTimeout(t);
    this.restartTimers.clear();
    for (const pc of this.pcs.values()) pc.close();
    this.pcs.clear();
    this.peers.clear();
    this.streams.clear();
    this.screens.clear();
    this.screen = null;
  }
}
