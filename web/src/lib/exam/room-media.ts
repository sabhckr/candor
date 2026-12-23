/** The candidate's side of the live exam room: send camera, microphone and the shared
 * screen to the media server. Publish only: the token the server hands out does not allow
 * receiving anything, so this page never sees or hears other candidates or examiners.
 * Nothing is recorded here; an exam that records the camera uses `recorder.ts`. */

import {
  ConnectionState,
  createLocalTracks,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  type LocalTrack,
} from "livekit-client";

/** Publishing problems go to the console (no personal data), and the page carries on. */
const warn = (what: string) => (e: unknown) => {
  console.warn(`[candor] could not send the ${what} to the exam room:`, e instanceof Error ? e.message : e);
};

export type RoomStatus = "connecting" | "live" | "reconnecting" | "offline";

export interface RoomCallbacks {
  /** Fetch a fresh, short-lived token. Throws when the room cannot be joined now. */
  token: () => Promise<{ url: string; token: string }>;
  onStatus: (s: RoomStatus) => void;
  /** Camera or microphone stopped or started (device unplugged, permission withdrawn). */
  onDevices: (d: { camera: boolean; microphone: boolean }) => void;
  onEvent: (type: "room_connected" | "room_disconnected") => void;
}

export class CandidateRoom {
  private room: Room | null = null;
  private camera: LocalVideoTrack | null = null;
  private microphone: LocalAudioTrack | null = null;
  private screen: MediaStreamTrack | null = null;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private wasLive = false;

  constructor(private cb: RoomCallbacks) {}

  get cameraTrack(): LocalVideoTrack | null {
    return this.camera;
  }

  get microphoneTrack(): LocalAudioTrack | null {
    return this.microphone;
  }

  /** Turn on the camera and microphone (asking the browser if needed) and join. */
  async start(): Promise<void> {
    await this.openDevices();
    await this.connect();
  }

  /** Camera and microphone, opened again after they stopped. Must run from a click when the
   * browser needs to ask. */
  async openDevices(): Promise<void> {
    this.camera?.stop();
    this.microphone?.stop();
    this.camera = null;
    this.microphone = null;
    let tracks: LocalTrack[] = [];
    try {
      tracks = await createLocalTracks({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: { resolution: VideoPresets.h360.resolution },
      });
    } catch {
      // Refused or no device: reported as stopped, and the page explains what to do.
    }
    if (this.stopped) {
      // The exam ended while the browser was still opening the devices: switch them off.
      for (const t of tracks) t.stop();
      return;
    }
    for (const t of tracks) {
      if (t instanceof LocalVideoTrack) this.camera = t;
      if (t instanceof LocalAudioTrack) this.microphone = t;
      t.mediaStreamTrack.addEventListener("ended", () => this.devicesChanged());
    }
    this.devicesChanged();
    if (this.room?.state === ConnectionState.Connected) await this.publishAll();
  }

  /** The shared screen: published now if connected, and again after every reconnect. */
  async setScreen(track: MediaStreamTrack | null): Promise<void> {
    const old = this.screen;
    this.screen = track;
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    if (old && old !== track) await room.localParticipant.unpublishTrack(old, false).catch(() => undefined);
    if (track && track.readyState === "live") await this.publishScreen(room, track);
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    void this.room?.disconnect();
    this.room = null;
    this.camera?.stop();
    this.microphone?.stop();
    this.camera = null;
    this.microphone = null;
  }

  private live(t: LocalTrack | null): boolean {
    return t !== null && t.mediaStreamTrack.readyState === "live";
  }

  private devicesChanged(): void {
    this.cb.onDevices({ camera: this.live(this.camera), microphone: this.live(this.microphone) });
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.cb.onStatus(this.wasLive ? "reconnecting" : "connecting");
    let grant: { url: string; token: string };
    try {
      grant = await this.cb.token();
    } catch {
      this.later();
      return;
    }
    const room = new Room({ adaptiveStream: false, dynacast: true, disconnectOnPageLeave: true });
    room.on(RoomEvent.Reconnecting, () => this.cb.onStatus("reconnecting"));
    room.on(RoomEvent.Reconnected, () => this.cb.onStatus("live"));
    room.on(RoomEvent.Disconnected, () => {
      if (this.room !== room) return;
      this.room = null;
      if (this.wasLive) this.cb.onEvent("room_disconnected");
      this.later();
    });
    try {
      await room.connect(grant.url, grant.token, { autoSubscribe: false });
    } catch {
      this.later();
      return;
    }
    if (this.stopped) {
      void room.disconnect();
      return;
    }
    this.room = room;
    await this.publishAll();
    this.wasLive = true;
    this.cb.onStatus("live");
    this.cb.onEvent("room_connected");
  }

  private later(): void {
    if (this.stopped) return;
    this.cb.onStatus("offline");
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.connect(), 4000);
  }

  private async publishAll(): Promise<void> {
    const room = this.room;
    if (!room) return;
    const p = room.localParticipant;
    for (const pub of [...p.trackPublications.values()]) {
      if (pub.track) await p.unpublishTrack(pub.track, false).catch(() => undefined);
    }
    if (this.live(this.camera)) {
      await p.publishTrack(this.camera as LocalVideoTrack, { source: Track.Source.Camera, simulcast: true }).catch(warn("camera"));
    }
    if (this.live(this.microphone)) {
      await p.publishTrack(this.microphone as LocalAudioTrack, { source: Track.Source.Microphone }).catch(warn("microphone"));
    }
    if (this.screen && this.screen.readyState === "live") await this.publishScreen(room, this.screen);
  }

  private async publishScreen(room: Room, track: MediaStreamTrack): Promise<void> {
    await room.localParticipant
      .publishTrack(track, { source: Track.Source.ScreenShare, simulcast: true, name: "screen" })
      .catch(warn("screen"));
  }
}
