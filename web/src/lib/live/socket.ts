/** The live interview socket: authenticated by cookie + CSRF hello, with a session clock
 * so every measurement shares the server's timeline. */

import type { Role, ServerMessage } from "./protocol";

type Listener = (msg: ServerMessage) => void;

export class LiveSocket {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private clockBase = 0;
  private perfBase = 0;
  private closedByUs = false;
  onClose: ((code: number) => void) | null = null;

  constructor(
    private sessionId: string,
    private role: Role,
    private csrf: string,
  ) {}

  /** Milliseconds since the room opened, on the server's clock. */
  now(): number {
    return Math.round(this.clockBase + (performance.now() - this.perfBase));
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  connect(): Promise<Extract<ServerMessage, { type: "welcome" }>> {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/api/ws/live/${this.sessionId}?role=${this.role}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    return new Promise((resolve, reject) => {
      let welcomed = false;
      ws.onopen = () => ws.send(JSON.stringify({ csrf: this.csrf }));
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        const msg = JSON.parse(ev.data) as ServerMessage;
        if (msg.type === "welcome") {
          this.clockBase = msg.clock_ms;
          this.perfBase = performance.now();
          welcomed = true;
          resolve(msg);
        } else if (msg.type === "pong") {
          // Re-anchor gently: half the round trip has elapsed since the server stamped it.
          const rtt = performance.now() - msg.t;
          if (rtt < 2000) {
            this.clockBase = msg.clock_ms + rtt / 2;
            this.perfBase = performance.now();
          }
        }
        for (const fn of this.listeners) fn(msg);
      };
      ws.onclose = (ev) => {
        if (!welcomed) reject(new Error(ev.code === 1008 ? "not allowed to join this room" : "could not connect"));
        if (!this.closedByUs) this.onClose?.(ev.code);
      };
    });
  }

  send(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  sendBinary(data: ArrayBuffer) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  ping() {
    this.send({ type: "ping", t: performance.now() });
  }

  close() {
    this.closedByUs = true;
    this.ws?.close(1000);
    this.ws = null;
    this.listeners.clear();
  }
}
