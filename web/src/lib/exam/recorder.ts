/** Records the candidate's camera and microphone during an exam whose agreement lists the
 * camera recording, and uploads it in 4-second parts. The server encrypts each part on
 * arrival. Parts are sent one after another and kept while the connection is down, so a
 * short network loss leaves no hole. */

import { api, ApiError } from "@/lib/api";

const PART_MS = 4000;
/** About 0.15 GB an hour, so several candidates fit through a home connection together. */
const VIDEO_BPS = 300_000;
const AUDIO_BPS = 32_000;
/** About 25 minutes without a connection. */
const MAX_WAITING_BYTES = 64 << 20;

const pickMime = () =>
  ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"].find(
    (m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m),
  );
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ExamRecorder {
  private rec: MediaRecorder | null = null;
  private id = "";
  private parts: Blob[] = [];
  private waiting = 0;
  private seq = 0;
  private sending: Promise<void> | null = null;
  private stopped = false;
  private failed = false;

  constructor(private tracks: MediaStreamTrack[], private csrf: string, private onUnavailable: () => void) {}

  /** Starts as soon as the server takes it, trying again while the connection is down. */
  async start(): Promise<void> {
    const mime = pickMime();
    if (!mime) return this.fail();
    for (let n = 0; !this.stopped; n++) {
      try {
        const r = await api<{ id: string }>("/api/candidate/exam/recordings", { method: "POST", body: { mime_type: mime } });
        this.id = r.id;
        break;
      } catch (e) {
        const again = e instanceof ApiError && (e.status === 0 || e.status === 429 || (e.status >= 500 && e.status !== 507));
        if (!again) return this.fail();
        await wait(Math.min(15_000, 2000 * (n + 1)));
      }
    }
    if (this.stopped) return;
    try {
      const rec = new MediaRecorder(new MediaStream(this.tracks), { mimeType: mime, videoBitsPerSecond: VIDEO_BPS, audioBitsPerSecond: AUDIO_BPS });
      rec.ondataavailable = (e) => {
        if (e.data.size === 0 || this.failed) return;
        this.parts.push(e.data);
        this.waiting += e.data.size;
        if (this.waiting > MAX_WAITING_BYTES) return this.fail();
        this.sending ??= this.send().finally(() => (this.sending = null));
      };
      rec.onerror = () => this.fail();
      rec.start(PART_MS);
      this.rec = rec;
    } catch {
      this.fail();
    }
  }

  private async send(): Promise<void> {
    for (let n = 0; this.parts.length > 0 && !this.failed; ) {
      const res = await fetch(`/api/candidate/exam/recordings/${this.id}/chunks/${this.seq}`, {
        method: "PUT",
        body: this.parts[0],
        headers: { "x-csrf-token": this.csrf },
        credentials: "same-origin",
      }).catch(() => null);
      if (res?.ok) {
        this.waiting -= this.parts.shift()!.size;
        this.seq += 1;
        n = 0;
      } else if (!res || res.status >= 500 || res.status === 429) {
        await wait(Math.min(15_000, 1000 * ++n));
      } else return this.fail(); // refused: the agreement was withdrawn or the exam is over
    }
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.parts = [];
    if (this.rec && this.rec.state !== "inactive") this.rec.stop();
    if (!this.stopped) this.onUnavailable();
  }

  /** Stops recording at once, then sends what is left and tells the server it is complete. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const rec = this.rec;
    if (!rec || this.failed) return;
    if (rec.state !== "inactive") {
      await new Promise<void>((done) => {
        rec.onstop = () => done();
        rec.stop();
      });
    }
    await this.sending;
    if (!this.failed) await api(`/api/candidate/exam/recordings/${this.id}/finish`, { method: "POST" }).catch(() => undefined);
  }
}
