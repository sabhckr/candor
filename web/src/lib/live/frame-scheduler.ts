/** Decides which vision models run on each camera frame, and counts what they achieved.
 *
 * Not every frame goes through every model. The face and eye model has priority (blink
 * timing needs the highest rate); hands and body share whatever time is left in the frame
 * budget, the one furthest behind its own target going first. A model that has fallen below
 * its minimum rate runs anyway, so none is starved. Costs are learnt from measured run times,
 * so the plan adapts to the device instead of assuming one.
 *
 * Pure and DOM-free: runs inside the vision worker and in unit tests.
 */

export type ModelKey = "face" | "hands" | "pose";

export interface ModelPlan {
  maxFps: number;
  minFps: number;
}

export const DEFAULT_PLANS: Record<ModelKey, ModelPlan> = {
  face: { maxFps: 30, minFps: 8 },
  hands: { maxFps: 30, minFps: 5 },
  pose: { maxFps: 30, minFps: 5 },
};

const ORDER: ModelKey[] = ["face", "hands", "pose"];
const WINDOW_MS = 2000; // measured rates are counted over the last two seconds

export class FrameScheduler {
  private last: Record<ModelKey, number> = { face: -Infinity, hands: -Infinity, pose: -Infinity };
  private cost: Record<ModelKey, number> = { face: 0, hands: 0, pose: 0 };
  private runs: Record<ModelKey, number[]> = { face: [], hands: [], pose: [] };
  private enabled: Record<ModelKey, boolean> = { face: false, hands: false, pose: false };

  private plans: Record<ModelKey, ModelPlan>;

  constructor(plans: Record<ModelKey, ModelPlan> = DEFAULT_PLANS) {
    this.plans = plans;
  }

  enable(key: ModelKey, on = true) {
    this.enabled[key] = on;
  }

  /** Models to run on a frame captured at tMs, when frames arrive every intervalMs. */
  plan(tMs: number, intervalMs: number): ModelKey[] {
    const interval = Math.max(5, Math.min(200, intervalMs || 33));
    // Leave a tenth of the frame for reading the next frame and posting results.
    const budget = interval * 0.9;
    const due = (k: ModelKey) => tMs - this.last[k] >= 1000 / this.plans[k].maxFps - interval / 2;
    const starving = (k: ModelKey) => tMs - this.last[k] >= 1000 / this.plans[k].minFps;
    const out: ModelKey[] = [];
    let used = 0;
    if (this.enabled.face && due("face")) {
      out.push("face");
      used += this.cost.face;
    }
    const rest = ORDER.filter((k) => k !== "face" && this.enabled[k] && due(k)).sort(
      // Furthest behind its own target first.
      (a, b) => (tMs - this.last[b]) * this.plans[b].maxFps - (tMs - this.last[a]) * this.plans[a].maxFps,
    );
    for (const k of rest) {
      if (used + this.cost[k] <= budget || starving(k) || this.cost[k] === 0) {
        out.push(k);
        used += this.cost[k];
      }
    }
    return out;
  }

  /** A model finished a frame captured at tMs, taking ms of processing time. */
  done(key: ModelKey, tMs: number, ms: number) {
    this.last[key] = tMs;
    this.cost[key] = this.cost[key] ? this.cost[key] * 0.8 + ms * 0.2 : ms;
    const r = this.runs[key];
    r.push(tMs);
    while (r.length && r[0] < tMs - WINDOW_MS) r.shift();
  }

  /** Completed frames per second over the last two seconds (counted, not targeted). */
  rate(key: ModelKey, nowMs: number): number {
    const r = this.runs[key];
    while (r.length && r[0] < nowMs - WINDOW_MS) r.shift();
    if (r.length < 2) return r.length / (WINDOW_MS / 1000);
    // Span of the counted runs, so a model that just started is not under-reported.
    const span = Math.max(nowMs - r[0], 1000 / this.plans[key].maxFps);
    return Math.min(240, ((r.length - 1) * 1000) / Math.min(WINDOW_MS, span));
  }

  /** Smoothed processing time per frame, in milliseconds. */
  msPerFrame(key: ModelKey): number {
    return this.cost[key];
  }
}
