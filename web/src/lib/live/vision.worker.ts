/// <reference lib="webworker" />
/** Vision worker: runs every face, eye, hand and body model off the page's main thread.
 *
 * Frames arrive one of two ways:
 *   - a ReadableStream of VideoFrames straight from the camera track (Chrome, Edge), read
 *     as the camera delivers them, so no page timer or hidden <video> is involved;
 *   - ImageBitmaps posted by the page from its own video element (other browsers).
 *
 * Only the newest frame is processed: frames that arrive while a model is busy replace the
 * waiting one and are counted as skipped, so a slow frame never builds a backlog or delay.
 *
 * Clocks: the worker has its own performance.now(). Everything sent to the page carries
 * wall-clock (epoch) milliseconds, which the page converts to its own clock.
 */

import * as vision from "@mediapipe/tasks-vision";
import { VisionEngine } from "./vision-engine.ts";

export type ToWorker =
  | { type: "init"; wasmBase: string; faceOnly?: boolean; watchOthers?: boolean }
  | { type: "stream"; readable: ReadableStream<VideoFrame> }
  | { type: "frame"; image: ImageBitmap; captureEpoch: number; skipped: number }
  | { type: "pause"; paused: boolean }
  | { type: "calibration-target"; sx: number; sy: number }
  | { type: "calibration-finish"; id: number; aspect: number }
  | { type: "calibration-cancel" }
  | { type: "check-step"; id: string | null }
  | { type: "check-finish"; id: number }
  | { type: "check-cancel" }
  | { type: "stop" };

export type FromWorker =
  | { type: "ready"; ok: boolean; error?: string }
  | { type: "sample"; sample: import("./protocol").VisualSample; pipelines: import("./protocol").PipelineInfo[] }
  | { type: "tracking"; event: import("./protocol").TrackingEvent }
  | { type: "overlay"; data: import("./protocol").Overlay; captureEpoch: number }
  | { type: "gaze"; event: import("./protocol").GazeEvent; captureEpoch: number }
  | { type: "calibration-result"; id: number; error: number | null }
  | { type: "check-result"; id: number; result: import("./gaze-check").GazeCheckResult; calibrationCleared: boolean }
  | { type: "idle" };

const deg = (v: number | null) => (v === null ? null : Math.round(Math.max(-180, Math.min(180, v)) * 10) / 10);
const post = (m: FromWorker, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

// Bundlers may start this file as a classic worker (importScripts works) or as a module
// worker (importScripts throws). MediaPipe needs to know which loader to use.
const moduleWorker = (() => {
  try {
    (self as unknown as { importScripts: () => void }).importScripts();
    return false;
  } catch {
    return true;
  }
})();

// In module workers MediaPipe loads its WASM glue with `import(url)`, which bundlers replace
// with a stub. MediaPipe uses `self.import` first when present, so provide a real one the
// bundler leaves alone. Only this app's own /mediapipe files are loaded.
(self as unknown as { import?: (url: string) => Promise<unknown> }).import = (url: string) => {
  if (new URL(url, self.location.href).origin !== self.location.origin) {
    return Promise.reject(new Error("refusing to load tracking code from another origin"));
  }
  return import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url);
};
const origin = performance.timeOrigin;

let running = true;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let latest: { img: VideoFrame | ImageBitmap; cap: number; recv: number } | null = null;
let busy = false;
let flushTimer: ReturnType<typeof setInterval> | null = null;

const engine = new VisionEngine({
  onSample: (sample) => post({ type: "sample", sample, pipelines: engine.pipelines(performance.now()) }),
  onTracking: (event) => post({ type: "tracking", event }),
  onOverlay: (data, cap) => post({ type: "overlay", data, captureEpoch: origin + cap }),
  onGaze: (c) =>
    post({
      type: "gaze",
      captureEpoch: origin + c.atMs,
      event: {
        direction: c.direction,
        previous: c.previous,
        confidence: Math.round(Math.min(1, Math.max(0, c.confidence)) * 100) / 100,
        calibrated: c.calibrated,
        yaw: c.yaw === null ? null : Math.round(Math.max(-180, Math.min(180, c.yaw)) * 10) / 10,
        pitch: c.pitch === null ? null : Math.round(Math.max(-180, Math.min(180, c.pitch)) * 10) / 10,
        eye_yaw: deg(c.eyeYaw),
        eye_pitch: deg(c.eyePitch),
        head_yaw: deg(c.headYaw),
        head_pitch: deg(c.headPitch),
        reason: c.reason ? c.reason.slice(0, 120) : null,
      },
    }),
});

// Camera capture times (VideoFrame.timestamp) use their own time base. Map them onto this
// worker's clock with the smallest observed capture-to-arrival gap over the last frames,
// which keeps their spacing exact and places each frame no later than it arrived.
const offsets: number[] = [];
let lastCap = -Infinity;
function captureTime(frame: VideoFrame, recv: number): number {
  const raw = frame.timestamp / 1000;
  if (!Number.isFinite(raw) || raw <= 0) return recv;
  offsets.push(recv - raw);
  if (offsets.length > 150) offsets.shift();
  let cap = raw + Math.min(...offsets);
  if (cap <= lastCap) cap = lastCap + 0.01;
  lastCap = cap;
  return Math.min(cap, recv);
}

// Yield to pending stream reads before processing, so the newest frame is the one used.
const yielder = new MessageChannel();
yielder.port1.onmessage = () => runOne();
function kick() {
  if (busy || !latest || !running) return;
  busy = true;
  yielder.port2.postMessage(0);
}

function runOne() {
  const f = latest;
  latest = null;
  if (f) {
    try {
      engine.process(f.img, f.cap, f.recv);
    } catch {
      // a frame the models could not read (e.g. the camera switched mid-frame): skip it
    } finally {
      f.img.close();
    }
  }
  busy = false;
  if (latest) kick();
  else post({ type: "idle" });
}

function offer(img: VideoFrame | ImageBitmap, cap: number, recv: number) {
  if (!running || engine.paused) {
    img.close();
    return;
  }
  if (latest) {
    latest.img.close();
    engine.skipped();
  }
  latest = { img, cap, recv };
  kick();
}

async function readFrames(readable: ReadableStream<VideoFrame>) {
  await reader?.cancel().catch(() => undefined);
  const r = readable.getReader();
  reader = r;
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done || !value) break;
      if (reader !== r) {
        value.close();
        break;
      }
      const recv = performance.now();
      offer(value, captureTime(value, recv), recv);
    }
  } catch {
    // the track ended or the stream was cancelled (camera reconnect, leave)
  }
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.type === "init") {
    try {
      await engine.load(vision, m.wasmBase, moduleWorker, m.faceOnly, m.watchOthers);
      if (!running) return engine.close();
      if (!engine.loaded) throw new Error("no tracking model could load");
      flushTimer = setInterval(() => engine.flush(), 1000);
      post({ type: "ready", ok: true });
    } catch (err) {
      post({ type: "ready", ok: false, error: err instanceof Error ? err.message : "tracking could not start" });
    }
  } else if (m.type === "stream") {
    void readFrames(m.readable);
  } else if (m.type === "frame") {
    const recv = performance.now();
    if (m.skipped > 0) engine.skipped(m.skipped);
    offer(m.image, Math.min(recv, m.captureEpoch - origin), recv);
  } else if (m.type === "pause") {
    engine.paused = m.paused;
    if (m.paused && latest) {
      latest.img.close();
      latest = null;
    }
  } else if (m.type === "calibration-target") {
    engine.calibrationTarget(m.sx, m.sy);
  } else if (m.type === "calibration-finish") {
    const fit = engine.finishCalibration(m.aspect);
    post({ type: "calibration-result", id: m.id, error: fit ? fit.error : null });
  } else if (m.type === "calibration-cancel") {
    engine.cancelCalibration();
  } else if (m.type === "check-step") {
    engine.checkStep(m.id);
  } else if (m.type === "check-finish") {
    const { result, calibrationCleared } = engine.finishCheck();
    post({ type: "check-result", id: m.id, result, calibrationCleared });
  } else if (m.type === "check-cancel") {
    engine.cancelCheck();
  } else if (m.type === "stop") {
    running = false;
    if (flushTimer !== null) clearInterval(flushTimer);
    await reader?.cancel().catch(() => undefined);
    latest?.img.close();
    latest = null;
    engine.close();
    self.close();
  }
};
