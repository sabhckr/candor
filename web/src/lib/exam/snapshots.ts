/** Camera snapshots: one still at the interval the candidate agreed to, sent to the server
 * where it is encrypted. The camera opens only when the exam starts and stops with it. */

import type { Report } from "./focus";

const MAX_WIDTH = 640;

export class SnapshotTaker {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private interruptedAt: number | null = null;
  private stopped = false;
  private upload: (blob: Blob) => Promise<void>;
  private report: Report;

  constructor(upload: (blob: Blob) => Promise<void>, report: Report) {
    this.upload = upload;
    this.report = report;
  }

  async start(intervalSeconds: number): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 } }, audio: false });
    } catch {
      this.interrupted();
      return;
    }
    if (this.stopped) return this.stop();
    const track = this.stream.getVideoTracks()[0];
    track.addEventListener("ended", () => this.interrupted());
    track.addEventListener("mute", () => this.interrupted());
    track.addEventListener("unmute", () => this.restored());
    this.video = document.createElement("video");
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = this.stream;
    await this.video.play().catch(() => undefined);
    void this.take();
    this.timer = setInterval(() => void this.take(), intervalSeconds * 1000);
  }

  private interrupted() {
    if (this.interruptedAt === null && !this.stopped) {
      this.interruptedAt = performance.now();
      this.report("camera_interrupted");
    }
  }

  private restored() {
    if (this.interruptedAt !== null && !this.stopped) {
      this.report("camera_restored", { duration_ms: Math.round(performance.now() - this.interruptedAt) });
      this.interruptedAt = null;
    }
  }

  private async take() {
    const v = this.video;
    if (this.stopped || !v || v.videoWidth === 0 || this.stream?.getVideoTracks()[0]?.readyState !== "live") {
      this.interrupted();
      return;
    }
    this.restored();
    const scale = Math.min(1, MAX_WIDTH / v.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    canvas.getContext("2d")?.drawImage(v, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.6));
    if (blob && !this.stopped) await this.upload(blob).catch(() => undefined);
  }

  /** Stops the timer and switches the camera off. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    if (this.video) this.video.srcObject = null;
    this.video = null;
  }
}

/** One still for the identity step, taken on the candidate's click, then the camera stops. */
export async function captureStill(video: HTMLVideoElement): Promise<Blob | null> {
  if (video.videoWidth === 0) return null;
  const scale = Math.min(1, 1280 / video.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.8));
}
