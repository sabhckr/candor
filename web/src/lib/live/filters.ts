/** Temporal smoothing used by the measurement pipelines. Pure and dependency-free so it can
 * be unit-tested with `node --test`. */

/** One-Euro filter (Casiez et al., 2012): smooths jitter at low speeds while following
 * fast movements with little lag. Timestamps are in milliseconds. */
export class OneEuro {
  private x: number | null = null;
  private dx = 0;
  private t = 0;
  private minCutoff: number;
  private beta: number;
  private dCutoff: number;

  constructor(minCutoff = 1.2, beta = 0.02, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  private static alpha(cutoff: number, dt: number) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(value: number, tMs: number): number {
    if (this.x === null) {
      this.x = value;
      this.t = tMs;
      return value;
    }
    const dt = Math.max(1e-3, (tMs - this.t) / 1000);
    this.t = tMs;
    const dxRaw = (value - this.x) / dt;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * (dxRaw - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(cutoff, dt) * (value - this.x);
    return this.x;
  }

  get value(): number | null {
    return this.x;
  }

  reset() {
    this.x = null;
    this.dx = 0;
  }
}

/** A fixed-size window of recent values with percentile lookup (used for a person's own
 * open-eye baseline, so eyelid openness is relative to them, not to a population norm). */
export class RollingPercentile {
  private values: number[] = [];
  private size: number;

  constructor(size: number) {
    this.size = size;
  }

  push(v: number) {
    this.values.push(v);
    if (this.values.length > this.size) this.values.shift();
  }

  get count(): number {
    return this.values.length;
  }

  percentile(p: number): number | null {
    if (!this.values.length) return null;
    const sorted = [...this.values].sort((a, b) => a - b);
    const i = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
    return sorted[i];
  }
}

/** Exponential smoothing of a vector (e.g. a radar's per-direction energy). */
export function decayInto(acc: number[], next: number[], keep: number): number[] {
  if (acc.length !== next.length) return [...next];
  return acc.map((a, i) => a * keep + next[i] * (1 - keep));
}
