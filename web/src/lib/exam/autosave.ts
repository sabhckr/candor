/** Saving answers as they are chosen. Each save carries an id made here, so the server
 * stores it once however many times it is retried. Saves made while offline wait in memory
 * and go out, in order, when the connection is back. No network or DOM in this file. */

export interface AnswerSave {
  position: number;
  /** A choice question: the option chosen, or null to clear it. Null for a written one. */
  option: number | null;
  /** A written question: what the candidate wrote, or null to clear it. */
  text?: string | null;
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
    return this.enqueue({
      position,
      option,
      event_id: newEventId(),
      client_at: this.now().toISOString(),
    });
  }

  /** Record what was written. Like `set`, a newer version of the same answer replaces one
   * still waiting, so a burst of typing costs one save, not one per keystroke. */
  setText(position: number, text: string | null): AnswerSave {
    return this.enqueue({
      position,
      option: null,
      text,
      event_id: newEventId(),
      client_at: this.now().toISOString(),
    });
  }

  private enqueue(save: AnswerSave): AnswerSave {
    this.queue = this.queue.filter((s) => s.position !== save.position);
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

  /** Last chance before the page goes: start a request for everything still queued,
   * without waiting for any of them. `flush` holds back while a save is on its way or a
   * retry is pending, and `dispose` then throws the queue away, so without this an answer
   * handed over at the last moment could be dropped having never been sent. A save already
   * on its way is sent again rather than skipped: each carries its own event id, so the
   * server stores it once however many times it arrives. */
  sendPendingNow(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const save of this.queue) void this.send(save).catch(() => undefined);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.stopped = true;
  }
}


/** Holds back a burst of typing so one save goes out instead of one per keystroke. The
 * delay restarts on each keystroke; `flush` sends what is held immediately, which the page
 * does when the candidate leaves the box, moves question, or hands in. No DOM in here. */
export class Typing {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private held: (() => void) | null = null;
  private readonly delayMs: number;

  constructor(delayMs = 800) {
    this.delayMs = delayMs;
  }

  /** Hold `run` for the delay, replacing anything already held. */
  push(run: () => void): void {
    this.held = run;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const go = this.held;
      this.held = null;
      go?.();
    }, this.delayMs);
  }

  /** Send what is held now, if anything. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const go = this.held;
    this.held = null;
    go?.();
  }

  get waiting(): boolean {
    return this.held !== null;
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.held = null;
  }
}

/** Words in a written answer, counted the way the server counts them. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => w.length > 0).length;
}
