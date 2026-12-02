/** Sound-direction measurement on the candidate's device.
 *
 * Hardware detection first: most laptop and headset microphones expose one channel to the
 * browser, and then nothing extra is opened and the reason is reported. Only when the
 * microphone offers two or more channels is a second capture of the *same* microphone
 * opened, with echo cancellation and downmixing off so the channels stay separate. It is
 * analysed in a worker (GCC-PHAT / SRP-PHAT) and summarised once a second. */

import { DirectionEstimator, FRAME, matchProfile, type DirectionSummary } from "./dsp.ts";

export interface AcousticInfo {
  channels: number;
  sampleRate: number;
  array: string | null;
  arrayVerified: boolean;
  state: "ok" | "lateral" | "unavailable";
  reason: string | null;
}

export class AcousticTracker {
  private raw: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private worker: Worker | null = null;
  private node: AudioWorkletNode | null = null;
  latest: DirectionSummary | null = null;
  info: AcousticInfo = { channels: 0, sampleRate: 0, array: null, arrayVerified: false, state: "unavailable", reason: "not started" };
  private paused = false;

  constructor(private mic: MediaStreamTrack) {}

  async start(): Promise<AcousticInfo> {
    const caps = typeof this.mic.getCapabilities === "function" ? this.mic.getCapabilities() : {};
    const settings = this.mic.getSettings();
    const offered = Math.max(settings.channelCount ?? 1, (caps as MediaTrackCapabilities).channelCount?.max ?? 1);
    const sampleRate = settings.sampleRate ?? 0;
    if (offered < 2) {
      return this.unavailable(offered, sampleRate, DirectionEstimator.unavailableReason(offered) ?? "");
    }
    try {
      this.raw = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: settings.deviceId ? { exact: settings.deviceId } : undefined,
          channelCount: { ideal: Math.min(8, offered) },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch {
      return this.unavailable(offered, sampleRate, "The browser would not open the microphone's separate channels.");
    }
    const track = this.raw.getAudioTracks()[0];
    const channels = track?.getSettings().channelCount ?? 1;
    if (!track || channels < 2) {
      this.stopRaw();
      return this.unavailable(channels, sampleRate, DirectionEstimator.unavailableReason(channels) ?? "The browser delivered one channel.");
    }
    const profile = matchProfile(track.label, channels);
    const ctx = new AudioContext();
    this.ctx = ctx;
    await ctx.audioWorklet.addModule("/worklets/multichannel-capture.js");
    const source = ctx.createMediaStreamSource(this.raw);
    const node = new AudioWorkletNode(ctx, "multichannel-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: channels,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
      processorOptions: { frame: FRAME, channels },
    });
    this.node = node;
    const worker = new Worker(new URL("./acoustic.worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;
    const pipe = new MessageChannel();
    node.port.postMessage({ port: pipe.port1 }, [pipe.port1]);
    worker.postMessage(
      { type: "init", sampleRate: ctx.sampleRate, channels, profile: profile?.name ?? null, port: pipe.port2 },
      [pipe.port2],
    );
    worker.onmessage = (e: MessageEvent<{ type: "summary"; summary: DirectionSummary }>) => {
      if (!this.paused) this.latest = e.data.summary;
    };
    source.connect(node);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);
    this.info = {
      channels,
      sampleRate: ctx.sampleRate,
      array: profile?.name ?? null,
      arrayVerified: profile?.verified ?? false,
      state: profile ? "ok" : "lateral",
      reason: profile
        ? profile.verified
          ? null
          : "Array geometry is taken from the manufacturer's drawing and has not been checked on this hardware."
        : "Microphone spacing is unknown, so only the side sound comes from is estimated.",
    };
    return this.info;
  }

  private unavailable(channels: number, sampleRate: number, reason: string): AcousticInfo {
    this.info = { channels, sampleRate, array: null, arrayVerified: false, state: "unavailable", reason };
    this.latest = null;
    return this.info;
  }

  /** The summary to attach to this second's audio sample (or the hardware reason). */
  summary(): DirectionSummary | null {
    if (this.paused) return null;
    if (this.info.state === "unavailable") {
      return {
        state: "unavailable",
        reason: this.info.reason,
        method: "none",
        channels: this.info.channels,
        sample_rate: this.info.sampleRate,
        array: null,
        bearing: null,
        spread: null,
        confidence: 0,
        active: 0,
        side: null,
        tdoa_us: null,
        level_diff_db: null,
        bins: [],
        field_deg: 180,
      };
    }
    return this.latest;
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    for (const t of this.raw?.getTracks() ?? []) t.enabled = !paused;
    if (paused) this.latest = null;
  }

  private stopRaw() {
    for (const t of this.raw?.getTracks() ?? []) t.stop();
    this.raw = null;
  }

  stop() {
    this.worker?.postMessage({ type: "stop" });
    this.worker?.terminate();
    this.worker = null;
    this.node?.disconnect();
    this.node = null;
    void this.ctx?.close();
    this.ctx = null;
    this.stopRaw();
  }
}
