/** Peer-to-peer media between everyone in the room (a small mesh). Media never passes
 * through Candor's server; it only relays offers, answers and ICE candidates.
 *
 * Glare-free rule: for each pair, the peer with the smaller id makes the offer. */

import type { LiveSocket } from "./socket";
import type { PeerInfo, RtcPayload, ServerMessage } from "./protocol";

export interface RemoteMedia {
  peer: PeerInfo;
  stream: MediaStream;
  state: RTCPeerConnectionState;
}

export class Mesh {
  private pcs = new Map<string, RTCPeerConnection>();
  private peers = new Map<string, PeerInfo>();
  private streams = new Map<string, MediaStream>();
  private pendingIce = new Map<string, RTCIceCandidateInit[]>();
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
    pc.ontrack = (e) => {
      const stream = this.streams.get(peerId) ?? new MediaStream();
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      this.streams.set(peerId, stream);
      this.emit();
    };
    pc.onconnectionstatechange = () => this.emit();
    return pc;
  }

  private relay(to: string, data: RtcPayload) {
    this.socket.send({ type: "rtc", to, data });
  }

  private async offer(peerId: string) {
    const pc = this.pc(peerId);
    await pc.setLocalDescription(await pc.createOffer());
    if (pc.localDescription) this.relay(peerId, { kind: "description", description: pc.localDescription.toJSON() });
  }

  private async handle(m: ServerMessage) {
    if (m.type === "peer_joined") this.addPeer(m.peer);
    else if (m.type === "peer_left") this.dropPeer(m.peer.id);
    else if (m.type === "rtc") {
      const pc = this.pc(m.from);
      if (m.data.kind === "description") {
        await pc.setRemoteDescription(m.data.description);
        for (const c of this.pendingIce.get(m.from) ?? []) await pc.addIceCandidate(c).catch(() => {});
        this.pendingIce.delete(m.from);
        if (m.data.description.type === "offer") {
          await pc.setLocalDescription(await pc.createAnswer());
          if (pc.localDescription) this.relay(m.from, { kind: "description", description: pc.localDescription.toJSON() });
        }
      } else if (pc.remoteDescription) {
        await pc.addIceCandidate(m.data.candidate).catch(() => {});
      } else {
        this.pendingIce.set(m.from, [...(this.pendingIce.get(m.from) ?? []), m.data.candidate]);
      }
    }
  }

  private dropPeer(peerId: string) {
    this.pcs.get(peerId)?.close();
    this.pcs.delete(peerId);
    this.peers.delete(peerId);
    this.streams.delete(peerId);
    this.pendingIce.delete(peerId);
    this.emit();
  }

  close() {
    this.off();
    for (const pc of this.pcs.values()) pc.close();
    this.pcs.clear();
    this.peers.clear();
    this.streams.clear();
  }
}
