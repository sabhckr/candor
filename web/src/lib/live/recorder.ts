/** Records the candidate's own camera and microphone in the browser and uploads the
 * chunks; the server encrypts each chunk on arrival. Only runs when the agreement in force
 * covers session recording. */

import { api } from "@/lib/api";

const TIMESLICE_MS = 4000;

function pickMime(): string | null {
  for (const m of ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"]) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  }
  return null;
}

export class SessionRecorder {
  private rec: MediaRecorder | null = null;
  private id: string | null = null;
  private seq = 0;
  private queue: Promise<void> = Promise.resolve();
  private failed = false;

  constructor(private stream: MediaStream, private csrf: string) {}

  static supported(): boolean {
    return pickMime() !== null;
  }

  async start(offsetMs: number) {
    const mime = pickMime();
    if (!mime) return;
    const r = await api<{ id: string }>("/api/candidate/live/recordings", {
      method: "POST",
      body: { mime_type: mime, offset_ms: Math.round(offsetMs) },
    });
    this.id = r.id;
    const rec = new MediaRecorder(this.stream, { mimeType: mime, videoBitsPerSecond: 700_000 });
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) this.upload(e.data);
    };
    rec.start(TIMESLICE_MS);
    this.rec = rec;
  }

  private upload(blob: Blob) {
    const seq = this.seq++;
    const id = this.id;
    this.queue = this.queue.then(async () => {
      if (!id || this.failed) return;
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await fetch(`/api/candidate/live/recordings/${id}/chunks/${seq}`, {
          method: "PUT",
          body: blob,
          headers: { "x-csrf-token": this.csrf },
          credentials: "same-origin",
        }).catch(() => null);
        if (res?.ok) return;
        if (res && res.status === 403) {
          this.failed = true; // the agreement no longer covers recording
          return;
        }
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    });
  }

  /** Stop and tell the server to finalise. Safe to call more than once. */
  async stop() {
    const rec = this.rec;
    this.rec = null;
    if (rec && rec.state !== "inactive") {
      await new Promise<void>((resolve) => {
        rec.onstop = () => resolve();
        rec.stop();
      });
    }
    await this.queue;
    if (this.id && !this.failed) {
      const id = this.id;
      this.id = null;
      await api(`/api/candidate/live/recordings/${id}/finish`, { method: "POST" }).catch(() => undefined);
    }
  }
}
