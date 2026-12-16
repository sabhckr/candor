/** The activity record's sender: batches events, gives each an id so a retry is stored
 * once, and counts repeated blocked attempts into one event instead of one per key press.
 * Only the event types and the small number fields the agreement lists are ever sent. */

import { newEventId } from "./autosave.ts";

export interface ExamEvent {
  type: string;
  event_id: string;
  client_at: string;
  details: Record<string, number>;
}

export type PostEvents = (events: ExamEvent[]) => Promise<"ok" | "retry" | "stop">;

export class EventReporter {
  private queue: ExamEvent[] = [];
  private counts = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private sending = false;
  private stopped = false;
  private post: PostEvents;
  private now: () => Date;

  constructor(post: PostEvents, now: () => Date = () => new Date()) {
    this.post = post;
    this.now = now;
  }

  start(everyMs = 2000): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.flush(), everyMs);
  }

  report(type: string, details: Record<string, number> = {}): void {
    if (this.stopped) return;
    this.queue.push({ type, event_id: newEventId(), client_at: this.now().toISOString(), details });
    if (this.queue.length >= 20) void this.flush();
  }

  /** A blocked copy, paste and so on: counted, and sent as one event at the next flush. */
  count(type: string): void {
    if (this.stopped) return;
    this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
  }

  async flush(): Promise<void> {
    for (const [type, n] of this.counts) this.report(type, { count: n });
    this.counts.clear();
    if (this.sending || this.queue.length === 0 || this.stopped) return;
    this.sending = true;
    const batch = this.queue.slice(0, 50);
    let result: "ok" | "retry" | "stop";
    try {
      result = await this.post(batch);
    } catch {
      result = "retry";
    }
    this.sending = false;
    if (result === "retry") return; // same ids next time: the server stores each once
    this.queue = this.queue.filter((e) => !batch.includes(e));
    if (result === "stop") this.stop();
  }

  /** The exam ended or paused for good: send nothing more. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue = [];
    this.counts.clear();
  }

  get pending(): number {
    return this.queue.length;
  }
}
