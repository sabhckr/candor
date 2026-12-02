/**
 * Browser-side pre-interview checks. Everything here is a real measurement taken in the
 * candidate's browser; nothing is simulated. Media is only requested after the candidate
 * presses a button, and every track is stopped when the check ends.
 */
import type { DeviceCheckIn } from "./api";

export type CameraResult = DeviceCheckIn["camera"];
export type MicResult = DeviceCheckIn["microphone"];
export type NetworkResult = DeviceCheckIn["network"];
export type BrowserResult = DeviceCheckIn["browser"];

export function checkBrowser(): BrowserResult {
  const ua = navigator.userAgent;
  const family = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Other";
  return {
    webrtc: typeof window.RTCPeerConnection === "function",
    media_devices: !!navigator.mediaDevices?.getUserMedia,
    fullscreen: !!document.fullscreenEnabled,
    secure_context: window.isSecureContext,
    family,
  };
}

export function mediaErrorStatus(e: unknown): "denied" | "unavailable" | "error" {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "NotReadableError")
    return "unavailable";
  return "error";
}

export async function requestMedia(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
  });
}

export function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => t.stop());
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Mean luma of a downscaled frame (Rec. 601), plus the frame's pixels for freeze detection. */
function sampleFrame(video: HTMLVideoElement, ctx: CanvasRenderingContext2D): { luma: number; data: Uint8ClampedArray } {
  const { width, height } = ctx.canvas;
  ctx.drawImage(video, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  return { luma: sum / (data.length / 4), data };
}

export async function measureCamera(stream: MediaStream, video: HTMLVideoElement): Promise<CameraResult> {
  const track = stream.getVideoTracks()[0];
  if (!track) return { status: "unavailable", lighting: "unknown" };
  const settings = track.getSettings();
  if (video.readyState < 2) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      video.addEventListener("loadeddata", done, { once: true });
      setTimeout(done, 3000);
    });
  }
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { status: "ok", width: settings.width, height: settings.height, lighting: "unknown" };

  const a = sampleFrame(video, ctx);
  await wait(1200);
  const b = sampleFrame(video, ctx);
  // Real sensors always have some noise; an identical frame after 1.2 s means a frozen feed.
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) diff += Math.abs(a.data[i] - b.data[i]);
  const frozen = diff / (a.data.length / 4) < 0.15;
  const luma = (a.luma + b.luma) / 2;
  return {
    status: "ok",
    width: settings.width ?? null,
    height: settings.height ?? null,
    frame_rate: settings.frameRate ? Math.round(settings.frameRate) : null,
    mean_luminance: Math.round(luma * 10) / 10,
    lighting: luma < 55 ? "dim" : luma > 215 ? "bright" : "ok",
    frozen,
  };
}

/**
 * Listen for `durationMs`, reporting a live 0..1 level. Returns the peak level and the
 * noise floor (10th-percentile RMS in dBFS). Audio never leaves the browser.
 */
export async function measureMicrophone(
  stream: MediaStream,
  onLevel: (level: number) => void,
  durationMs = 3500,
): Promise<MicResult> {
  const track = stream.getAudioTracks()[0];
  if (!track) return { status: "unavailable" };
  const ctx = new AudioContext();
  try {
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const rmsSamples: number[] = [];
    let peak = 0;
    const end = performance.now() + durationMs;
    while (performance.now() < end) {
      analyser.getFloatTimeDomainData(buf);
      let sq = 0;
      for (const v of buf) {
        sq += v * v;
        peak = Math.max(peak, Math.abs(v));
      }
      const rms = Math.sqrt(sq / buf.length);
      rmsSamples.push(rms);
      onLevel(Math.min(1, rms * 6));
      await wait(50);
    }
    onLevel(0);
    rmsSamples.sort((x, y) => x - y);
    const floor = rmsSamples[Math.floor(rmsSamples.length * 0.1)] ?? 0;
    const dbfs = floor > 0 ? Math.max(-160, 20 * Math.log10(floor)) : -160;
    return { status: "ok", peak_level: Math.round(Math.min(1, peak) * 1000) / 1000, noise_floor_dbfs: Math.round(dbfs * 10) / 10 };
  } finally {
    void ctx.close();
  }
}

/** Round-trip time to our own API and a small download to estimate throughput. */
export async function measureNetwork(): Promise<NetworkResult> {
  if (!navigator.onLine) return { status: "offline" };
  try {
    const rtts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const t = performance.now();
      await fetch(`/api/health?_=${Date.now()}`, { cache: "no-store" });
      rtts.push(performance.now() - t);
    }
    rtts.sort((a, b) => a - b);
    const rtt = rtts[1];
    const kb = 256;
    const t = performance.now();
    const res = await fetch(`/api/health/probe?kb=${kb}&_=${Date.now()}`, { cache: "no-store" });
    await res.arrayBuffer();
    const secs = Math.max(0.001, (performance.now() - t - rtt) / 1000);
    const mbps = (kb * 8) / 1024 / secs;
    return {
      status: rtt > 600 || mbps < 1.5 ? "slow" : "ok",
      rtt_ms: Math.round(rtt),
      downlink_mbps: Math.round(mbps * 10) / 10,
    };
  } catch {
    return { status: "offline" };
  }
}
