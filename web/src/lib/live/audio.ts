/** Microphone measurement on the candidate's device: level, background sound, speech
 * activity and pauses (one summary per second), and utterances cut at pauses for
 * server-side transcription. Energy-based voice activity detection; approximate. */

import type { AudioSample } from "./protocol";

const FRAME_MS = 20;
const SPEECH_MARGIN_DB = 12;
const SPEECH_MIN_DB = -50;
const END_SILENCE_MS = 700;
const MAX_UTTERANCE_MS = 15_000;
const MIN_UTTERANCE_MS = 400;
const PREROLL_FRAMES = 15;

export interface AudioCallbacks {
  now: () => number;
  onSample?: (s: AudioSample) => void;
  onUtterance?: (startMs: number, endMs: number, pcm: Int16Array) => void;
}

export class AudioMeter {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private timer: number | null = null;
  private noise = -60;
  private frames: { db: number; peak: number; speech: boolean }[] = [];
  private speaking = false;
  private silenceStart: number | null = null;
  private lastSpeech = 0;
  private utter: Int16Array[] = [];
  private utterStart = 0;
  private preroll: Int16Array[] = [];
  private quietFor = 0;
  private paused = false;

  constructor(private stream: MediaStream, private cb: AudioCallbacks) {}

  async start() {
    const ctx = new AudioContext();
    this.ctx = ctx;
    await ctx.audioWorklet.addModule("/worklets/pcm-capture.js");
    this.source = ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(ctx, "pcm-capture");
    this.node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; rms_db: number; peak_db: number }>) =>
      this.frame(new Int16Array(e.data.pcm), e.data.rms_db, e.data.peak_db);
    this.source.connect(this.node);
    // The worklet must be pulled by the graph; route through a muted gain.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(ctx.destination);
    this.timer = window.setInterval(() => this.flush(), 1000);
  }

  /** Microphone switched off: stop measuring and close any open utterance. */
  setPaused(paused: boolean) {
    if (paused && this.speaking) this.endUtterance(this.cb.now());
    this.paused = paused;
    this.frames = [];
    this.preroll = [];
    this.silenceStart = null;
  }

  private frame(pcm: Int16Array, db: number, peak: number) {
    if (this.paused) return;
    // Noise floor: drops quickly, rises slowly (tracks the quietest recent level).
    this.noise = db < this.noise ? db : this.noise + 0.02;
    const speech = db > SPEECH_MIN_DB && db > this.noise + SPEECH_MARGIN_DB;
    this.frames.push({ db, peak, speech });
    const t = this.cb.now();

    if (speech) {
      this.lastSpeech = t;
      this.quietFor = 0;
      if (!this.speaking) {
        this.speaking = true;
        this.silenceStart = null;
        this.utter = [...this.preroll];
        this.utterStart = t - this.preroll.length * FRAME_MS;
      }
    } else if (this.speaking) {
      this.quietFor += FRAME_MS;
    }

    if (this.speaking) {
      this.utter.push(pcm);
      const length = this.utter.length * FRAME_MS;
      if (this.quietFor >= END_SILENCE_MS || length >= MAX_UTTERANCE_MS) this.endUtterance(t);
    } else {
      this.preroll.push(pcm);
      if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift();
      if (this.silenceStart === null) this.silenceStart = t;
    }
  }

  private endUtterance(t: number) {
    const length = this.utter.length * FRAME_MS;
    if (length >= MIN_UTTERANCE_MS && this.cb.onUtterance) {
      const total = this.utter.reduce((n, a) => n + a.length, 0);
      const pcm = new Int16Array(total);
      let off = 0;
      for (const a of this.utter) {
        pcm.set(a, off);
        off += a.length;
      }
      this.cb.onUtterance(Math.max(0, this.utterStart), t, pcm);
    }
    this.utter = [];
    this.preroll = [];
    this.speaking = false;
    this.quietFor = 0;
    this.silenceStart = this.lastSpeech || t;
  }

  private flush() {
    const fs = this.frames;
    this.frames = [];
    if (!fs.length || !this.cb.onSample) return;
    const toLin = (db: number) => 10 ** (db / 20);
    const meanDb = 20 * Math.log10(fs.reduce((a, f) => a + toLin(f.db), 0) / fs.length + 1e-9);
    const peak = Math.max(...fs.map((f) => f.peak));
    const clampDb = (v: number) => Math.max(-120, Math.min(0, v));
    const now = this.cb.now();
    this.cb.onSample({
      level_db: Math.round(clampDb(meanDb) * 10) / 10,
      peak_db: Math.round(clampDb(peak) * 10) / 10,
      noise_floor_db: Math.round(clampDb(this.noise) * 10) / 10,
      speech: Math.round((fs.filter((f) => f.speech).length / fs.length) * 100) / 100,
      clipping: peak > -0.5,
      silence_ms: this.speaking || this.silenceStart === null ? 0 : Math.max(0, Math.min(3_600_000, now - this.silenceStart)),
    });
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.node?.port.close();
    this.source?.disconnect();
    this.node?.disconnect();
    void this.ctx?.close();
    this.ctx = null;
  }
}

/** Frame a speech segment for the socket: <uint32 header length><JSON header><PCM>. */
export function speechFrame(startMs: number, endMs: number, pcm: Int16Array): ArrayBuffer {
  const header = new TextEncoder().encode(JSON.stringify({ t_ms: startMs, end_ms: endMs }));
  const buf = new ArrayBuffer(4 + header.length + pcm.byteLength);
  new DataView(buf).setUint32(0, header.length, true);
  new Uint8Array(buf, 4, header.length).set(header);
  new Uint8Array(buf, 4 + header.length).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return buf;
}
