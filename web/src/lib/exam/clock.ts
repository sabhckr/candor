/** The exam clock as the candidate sees it. The server's clock is the only one that
 * counts: this only counts down between the server's updates, using elapsed time (which
 * changing the computer's date or time does not affect), and never ends the exam itself. */

export interface ServerClock {
  remaining_ms: number | null;
  paused: boolean;
  needs_examiner?: boolean;
  pause_allowance_left_ms?: number;
  /** The 10-second return rule: set while the candidate is away from the exam. */
  away_reason?: string | null;
  away_remaining_ms?: number | null;
  /** True while the absence only warns (leaving full screen): a warning to confirm, not a
   * countdown that can end the sitting. */
  away_warning_only?: boolean;
}

export class Countdown {
  private remaining = 0;
  private paused = false;
  private base = 0;
  private elapsed: () => number;

  constructor(elapsed: () => number = () => performance.now()) {
    this.elapsed = elapsed;
  }

  /** Take the server's word for the time left, as of now. */
  sync(clock: ServerClock): void {
    this.remaining = Math.max(0, clock.remaining_ms ?? 0);
    this.paused = clock.paused;
    this.base = this.elapsed();
  }

  remainingMs(): number {
    if (this.paused) return this.remaining;
    return Math.max(0, this.remaining - (this.elapsed() - this.base));
  }

  get isPaused(): boolean {
    return this.paused;
  }
}

/** "24:13", or "1:02:05" from an hour up. */
export function formatRemaining(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Spoken form for screen readers, announced at sparse moments only. */
export function spokenRemaining(ms: number): string {
  const minutes = Math.ceil(Math.max(0, ms) / 60_000);
  return minutes === 1 ? "1 minute left" : `${minutes} minutes left`;
}

/** The remaining-time marks worth announcing (in minutes). */
export const ANNOUNCE_AT = [30, 15, 10, 5, 2, 1];

export function crossedMark(beforeMs: number, afterMs: number): number | null {
  for (const m of ANNOUNCE_AT) {
    const mark = m * 60_000;
    if (beforeMs > mark && afterMs <= mark) return m;
  }
  return null;
}
