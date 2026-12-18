/** Saving answers as they are chosen. Each save carries an id made here, so the server
 * stores it once however many times it is retried. Saves made while offline wait in memory
 * and go out, in order, when the connection is back. No network or DOM in this file. */

export interface AnswerSave {
  position: number;
  option: number | null;
  event_id: string;
  client_at: string;
}

/** "ok": stored. "retry": could not reach the server, try again. "stop": the exam is no
 * longer accepting answers (paused or ended); keep nothing queued. */
export type SendResult = "ok" | "retry" | "stop";
export type SaveState = "saved" | "saving" | "waiting";

export function newEventId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class SaveQueue {
  private queue: AnswerSave[] = [];
  private inFlight: AnswerSave | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;
  lastSavedAt: number | null = null;
  private send: (save: AnswerSave) => Promise<SendResult>;
  private onChange: () => void;
  private retryMs: (attempt: number) => number;
  private now: () => Date;

  constructor(
    send: (save: AnswerSave) => Promise<SendResult>,
    onChange: () => void = () => undefined,
    retryMs: (attempt: number) => number = (n) => Math.min(15_000, 1000 * 2 ** n),
    now: () => Date = () => new Date(),
  ) {
    this.send = send;
    this.onChange = onChange;
    this.retryMs = retryMs;
    this.now = now;
  }

  /** Record a choice. A newer choice for the same question replaces one still waiting. */
  set(position: number, option: number | null): AnswerSave {
    const save = { position, option, event_id: newEventId(), client_at: this.now().toISOString() };
    this.queue = this.queue.filter((s) => s.position !== position);
    this.queue.push(save);
    this.stopped = false;
    this.onChange();
    void this.flush();
    return save;
  }

  state(position?: number): SaveState {
    const mine = (s: AnswerSave | null) => s !== null && (position === undefined || s.position === position);
    if (this.queue.some(mine) && (this.attempt > 0 || this.stopped)) return "waiting";
    if (mine(this.inFlight) || this.queue.some(mine)) return this.attempt > 0 ? "waiting" : "saving";
    return "saved";
  }

  get pending(): number {
    return this.queue.length + (this.inFlight ? 1 : 0);
  }

  /** Try now (for example when the browser reports it is back online). */
  retryNow(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    void this.flush();
  }

  async flush(): Promise<void> {
    if (this.inFlight || this.timer || this.stopped) return;
    while (this.queue.length > 0) {
      const next = this.queue[0];
      this.inFlight = next;
      this.onChange();
      let result: SendResult;
      try {
        result = await this.send(next);
      } catch {
        result = "retry";
      }
      this.inFlight = null;
      if (result === "ok") {
        // Remove it only if a newer choice has not already replaced it in the queue.
        this.queue = this.queue.filter((s) => s !== next);
        this.attempt = 0;
        this.lastSavedAt = this.now().getTime();
        this.onChange();
        continue;
      }
      if (result === "stop") {
        this.stopped = true;
        this.onChange();
        return;
      }
      const wait = this.retryMs(this.attempt++);
      this.onChange();
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, wait);
      return;
    }
  }

  /** The server refused a save because the exam is not taking answers (paused or ended). */
  get halted(): boolean {
    return this.stopped;
  }

  /** Before handing in: send everything still waiting now, including a save already on its
   * way or waiting to retry, and wait for it. True once nothing is left; false if a save
   * was refused or could not be sent within `timeoutMs` (offline). */
  async drain(timeoutMs = 10_000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    while (this.pending > 0) {
      if (this.stopped || Date.now() >= until) return false;
      if (this.inFlight) {
        await pause(50);
        continue;
      }
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      await this.flush();
      // A failed attempt scheduled a retry: try again shortly rather than after the backoff.
      if (this.timer !== null) await pause(300);
    }
    return true;
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.stopped = true;
  }
}
