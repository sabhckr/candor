/** The exam's live connection: a heartbeat every few seconds and pushes from the server
 * (the end of the exam, clock changes, an examiner asking to watch the shared screen). If
 * the socket cannot connect, the same heartbeat goes over plain HTTP. */

import type { ServerClock } from "./clock";

export type ExamPush =
  | { type: "clock"; state: string; clock: ServerClock }
  | { type: "exam_ended"; reason?: string; state?: string }
  | { type: "exam_clock_changed" | "exam_session_changed" | "exam_started"; state?: string }
  | { type: "rtc"; from: string; to: string; data: Record<string, unknown> };

export class ExamSocket {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private csrf: string;
  private everySeconds: number;
  private onPush: (msg: ExamPush) => void;
  private httpBeat: () => Promise<void>;

  constructor(csrf: string, everySeconds: number, onPush: (msg: ExamPush) => void, httpBeat: () => Promise<void>) {
    this.csrf = csrf;
    this.everySeconds = everySeconds;
    this.onPush = onPush;
    this.httpBeat = httpBeat;
  }

  start(): void {
    this.connect();
    this.timer = setInterval(() => this.beat(), this.everySeconds * 1000);
  }

  private connect() {
    if (this.closed) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/api/ws/exam`);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ csrf: this.csrf }));
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        this.onPush(JSON.parse(ev.data) as ExamPush);
      } catch {
        // ignore anything that is not a message
      }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
    };
  }

  private beat() {
    if (this.closed) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "hb" }));
      return;
    }
    // Socket down: beat over HTTP now, and try the socket again for next time.
    void this.httpBeat().catch(() => undefined);
    if (this.ws === null) this.connect();
  }

  sendRtc(to: string, data: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "rtc", to, data }));
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.ws?.close();
    this.ws = null;
  }
}
