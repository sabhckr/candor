/** Page side of on-device visual measurement.
 *
 * All model work happens in a dedicated worker (vision.worker.ts → vision-engine.ts), so the
 * page's main thread only renders video and the interface; inference can never stall it,
 * and Chrome's throttling of background-tab timers does not slow it.
 *
 * Frames reach the worker without a second camera stream:
 *   - Chrome and Edge: a MediaStreamTrackProcessor on the existing camera track, whose frame
 *     stream is transferred to the worker. No extra <video> element, canvas or timer.
 *   - Other browsers: one hidden <video> on the same stream, sampled with
 *     requestVideoFrameCallback; a frame is only sent when the worker is free.
 *
 * Timestamps cross threads as wall-clock (epoch) milliseconds and are converted to this
 * page's performance.now() here, so the overlay lines up with the video it was measured on.
 */

import type { GazeEvent, Overlay, PipelineInfo, TrackingEvent, VisionRates, VisualSample } from "./protocol";
import type { GazeCheckResult } from "./gaze-check";
import type { FromWorker, ToWorker } from "./vision.worker";

export interface VisionCallbacks {
  onSample: (s: VisualSample) => void;
  onTracking: (e: TrackingEvent) => void;
  /** New landmarks (at = capture time of their frame on this page's clock). */
  onOverlay?: (data: Overlay, at: number) => void;
  /** The approximate gaze direction changed (at = when, on this page's clock). */
  onGaze?: (event: GazeEvent, at: number) => void;
}

type TrackProcessor = { readable: ReadableStream<VideoFrame> };
type TrackProcessorCtor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => TrackProcessor;

const processorCtor = (): TrackProcessorCtor | null => {
  const c = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorCtor }).MediaStreamTrackProcessor;
  return typeof c === "function" ? c : null;
};

export class VisionTracker {
  private worker: Worker | null = null;
  private video: HTMLVideoElement | null = null;
  private frameCb: number | null = null;
  private inFlight = false;
  private pendingSkips = 0;
  private _paused = false;
  private running = false;
  private lastOverlay: { data: Overlay; at: number; received: number } | null = null;
  private lastPipelines: PipelineInfo[] = [];
  private lastRates: VisionRates[] = [];
  private calibrationCalls = new Map<number, (error: number | null) => void>();
  private checkCalls = new Map<number, (r: { result: GazeCheckResult; calibrationCleared: boolean } | null) => void>();
  private nextCall = 1;
  private _calibrated = false;
  /** How frames reach the worker: "track" (no page work per frame) or "video" (fallback). */
  transport: "track" | "video" | "none" = "none";

  constructor(
    private track: MediaStreamTrack,
    private cb: VisionCallbacks,
    /** Load the face model only (exams): less to download and less work. */
    private faceOnly = false,
    /** Also look for objects that do not belong in front of someone sitting an exam. Off
     * unless asked for: it is another model to download and more work every second. */
    private watchOthers = false,
  ) {}

  async start(): Promise<void> {
    this.running = true;
    const worker = new Worker(new URL("./vision.worker.ts", import.meta.url), { type: "module", name: "candor-vision" });
    this.worker = worker;
    const ready = new Promise<void>((resolve, reject) => {
      worker.onerror = () => reject(new Error("tracking could not start in this browser"));
      worker.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        if (m.type === "ready") {
          if (m.ok) resolve();
          else reject(new Error(m.error ?? "tracking could not start"));
        } else this.handle(m);
      };
    });
    this.send({
      type: "init",
      wasmBase: new URL("/mediapipe", location.origin).toString(),
      faceOnly: this.faceOnly,
      watchOthers: this.watchOthers,
    });
    await ready;
    if (!this.running) return;
    this.attach(this.track);
  }

  private send(m: ToWorker, transfer: Transferable[] = []) {
    this.worker?.postMessage(m, transfer);
  }

  private handle(m: FromWorker) {
    if (m.type === "sample") {
      this.lastPipelines = m.pipelines;
      if (m.sample.rates) this.lastRates = [...this.lastRates.slice(-4), m.sample.rates];
      this.cb.onSample(m.sample);
    } else if (m.type === "tracking") {
      if (m.event.tracker === "eyes" && m.event.state === "calibrated") this._calibrated = true;
      this.cb.onTracking(m.event);
    } else if (m.type === "overlay") {
      const at = m.captureEpoch - performance.timeOrigin;
      this.lastOverlay = { data: m.data, at, received: performance.now() };
      this.cb.onOverlay?.(m.data, at);
    } else if (m.type === "gaze") {
      this.cb.onGaze?.(m.event, m.captureEpoch - performance.timeOrigin);
    } else if (m.type === "calibration-result") {
      this.calibrationCalls.get(m.id)?.(m.error);
      this.calibrationCalls.delete(m.id);
    } else if (m.type === "check-result") {
      if (m.calibrationCleared) this._calibrated = false;
      this.checkCalls.get(m.id)?.({ result: m.result, calibrationCleared: m.calibrationCleared });
      this.checkCalls.delete(m.id);
    } else if (m.type === "idle") {
      this.inFlight = false;
    }
  }

  /** Feed frames from this camera track (also used after the camera reconnects). */
  setTrack(track: MediaStreamTrack) {
    this.track = track;
    if (this.running && this.worker) this.attach(track);
  }

  private attach(track: MediaStreamTrack) {
    const Ctor = processorCtor();
    if (Ctor) {
      try {
        const proc = new Ctor({ track, maxBufferSize: 4 });
        this.send({ type: "stream", readable: proc.readable }, [proc.readable as unknown as Transferable]);
        this.transport = "track";
        this.dropVideo();
        return;
      } catch {
        // transferable frame streams unsupported: use the video fallback
      }
    }
    this.transport = "video";
    this.pumpVideo(track);
  }

  private pumpVideo(track: MediaStreamTrack) {
    let v = this.video;
    if (!v) {
      v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.setAttribute("aria-hidden", "true");
      v.dataset.candorProcessing = "true";
      // In the document (so browsers keep decoding it) but invisible.
      v.style.cssText = "position:fixed;left:-10px;top:-10px;width:2px;height:2px;opacity:0;pointer-events:none";
      document.body.appendChild(v);
      this.video = v;
    }
    v.srcObject = new MediaStream([track]);
    void v.play().catch(() => undefined);
    const video = v;
    const onFrame = (now: number, meta: VideoFrameCallbackMetadata) => {
      if (!this.running || this.video !== video) return;
      this.frameCb = video.requestVideoFrameCallback(onFrame);
      if (this._paused || !video.videoWidth) return;
      if (this.inFlight) {
        this.pendingSkips += 1;
        return;
      }
      const captured = performance.timeOrigin + (meta.captureTime ?? meta.expectedDisplayTime ?? now);
      this.inFlight = true;
      createImageBitmap(video)
        .then((image) => {
          if (!this.running) return image.close();
          this.send({ type: "frame", image, captureEpoch: captured, skipped: this.pendingSkips }, [image]);
          this.pendingSkips = 0;
        })
        .catch(() => {
          this.inFlight = false;
        });
    };
    if (typeof video.requestVideoFrameCallback === "function") this.frameCb = video.requestVideoFrameCallback(onFrame);
  }

  private dropVideo() {
    if (!this.video) return;
    if (this.frameCb !== null) this.video.cancelVideoFrameCallback(this.frameCb);
    this.frameCb = null;
    this.video.srcObject = null;
    this.video.remove();
    this.video = null;
  }

  /** While paused (camera switched off) nothing is measured or sent. */
  get paused() {
    return this._paused;
  }

  set paused(p: boolean) {
    this._paused = p;
    this.send({ type: "pause", paused: p });
  }

  /** Latest landmark positions with their capture time (this page's clock), or null. */
  overlay(): { data: Overlay; at: number } | null {
    const o = this.lastOverlay;
    if (!this.running || this._paused || !o) return null;
    if (performance.now() - o.received > 1000) {
      return {
        data: { ...o.data, eyes_state: "lost", left_eye: null, right_eye: null, face_box: null, hands: [], pose: [] },
        at: performance.now(),
      };
    }
    return { data: o.data, at: o.at };
  }

  /** What each pipeline runs on, its target and its measured rate (from the worker). */
  pipelines(): PipelineInfo[] {
    const rates = this.lastRates;
    const settings = this.track.getSettings();
    const camera: PipelineInfo = {
      name: "camera",
      state: this.track.readyState === "live" ? "ok" : "unavailable",
      runs_on: this.transport === "track" ? "worker" : "none",
      target_fps: Math.round((settings.frameRate ?? 0) * 10) / 10,
      measured_fps: rates.length ? Math.round((rates.reduce((a, r) => a + r.camera, 0) / rates.length) * 10) / 10 : null,
      ms_per_frame: null,
    };
    return [camera, ...this.lastPipelines];
  }

  /** The last few seconds of measured rates (newest last). */
  rates(): VisionRates[] {
    return this.lastRates;
  }

  get calibrated() {
    return this._calibrated;
  }

  calibrationTarget(sx: number, sy: number) {
    this.send({ type: "calibration-target", sx, sy });
  }

  /** Fit the calibration in the worker. Resolves with its error, or null if it failed. */
  finishCalibration(screenAspect: number): Promise<{ error: number } | null> {
    if (!this.worker) return Promise.resolve(null);
    const id = this.nextCall++;
    return new Promise((resolve) => {
      this.calibrationCalls.set(id, (error) => resolve(error === null ? null : { error }));
      this.send({ type: "calibration-finish", id, aspect: screenAspect });
    });
  }

  cancelCalibration() {
    this.send({ type: "calibration-cancel" });
  }

  /** Guided gaze check: the step the candidate is following now (null between steps). */
  checkStep(id: string | null) {
    this.send({ type: "check-step", id });
  }

  /** Score the check in the worker (which also applies the eye gain it found). */
  finishCheck(): Promise<{ result: GazeCheckResult; calibrationCleared: boolean } | null> {
    if (!this.worker) return Promise.resolve(null);
    const id = this.nextCall++;
    return new Promise((resolve) => {
      this.checkCalls.set(id, resolve);
      this.send({ type: "check-finish", id });
    });
  }

  cancelCheck() {
    this.send({ type: "check-cancel" });
  }

  stop() {
    this.running = false;
    this.send({ type: "stop" });
    // The worker closes itself after releasing the models; terminate it if it doesn't.
    const w = this.worker;
    this.worker = null;
    if (w) setTimeout(() => w.terminate(), 2000);
    this.dropVideo();
    for (const resolve of this.calibrationCalls.values()) resolve(null);
    this.calibrationCalls.clear();
    for (const resolve of this.checkCalls.values()) resolve(null);
    this.checkCalls.clear();
  }
}

/** Which WebGL the browser offers to the vision models (GPU acceleration). */
export function gpuSupport(): "webgl2" | "webgl" | "none" {
  try {
    const c = document.createElement("canvas");
    if (c.getContext("webgl2")) return "webgl2";
    if (c.getContext("webgl")) return "webgl";
  } catch {
    // fall through
  }
  return "none";
}
