/// <reference lib="webworker" />
/** Sound-direction pipeline: receives multichannel blocks straight from the audio thread
 * and runs GCC-PHAT / SRP-PHAT here, off the page's main thread. Posts one summary per
 * second. Audio is analysed and discarded; nothing is kept or sent anywhere else. */

import { DirectionEstimator, PROFILES } from "./dsp.ts";

let est: DirectionEstimator | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

self.onmessage = (e: MessageEvent) => {
  const m = e.data as { type: "init"; sampleRate: number; channels: number; profile: string | null; port: MessagePort } | { type: "stop" };
  if (m.type === "stop") {
    if (timer) clearInterval(timer);
    est = null;
    self.close();
    return;
  }
  const profile = PROFILES.find((p) => p.name === m.profile) ?? null;
  est = new DirectionEstimator(m.sampleRate, m.channels, profile);
  m.port.onmessage = (ev: MessageEvent<{ channels: number; size: number; data: Float32Array }>) => {
    const { channels, size, data } = ev.data;
    const frame = Array.from({ length: channels }, (_, c) => data.subarray(c * size, (c + 1) * size));
    est?.push(frame);
  };
  timer = setInterval(() => {
    if (est) self.postMessage({ type: "summary", summary: est.summary() });
  }, 1000);
};
