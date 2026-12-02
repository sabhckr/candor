import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameScheduler, type ModelKey } from "../../src/lib/live/frame-scheduler.ts";

/** Simulate a camera at `fps` for `seconds`, with fixed model costs; returns measured rates. */
function simulate(costs: Record<ModelKey, number>, fps = 30, seconds = 4) {
  const s = new FrameScheduler();
  for (const k of ["face", "hands", "pose"] as const) s.enable(k);
  const interval = 1000 / fps;
  let busyUntil = 0;
  let t = 0;
  for (; t < seconds * 1000; t += interval) {
    if (t < busyUntil) continue; // the worker is still on an earlier frame: this one is skipped
    let used = 0;
    for (const k of s.plan(t, interval)) {
      s.done(k, t, costs[k]);
      used += costs[k];
    }
    busyUntil = t + used;
  }
  return { face: s.rate("face", t), hands: s.rate("hands", t), pose: s.rate("pose", t) };
}

test("a fast device runs every model on every frame", () => {
  const r = simulate({ face: 6, hands: 7, pose: 6 });
  assert.ok(r.face >= 28, `face ${r.face}`);
  assert.ok(r.hands >= 28, `hands ${r.hands}`);
  assert.ok(r.pose >= 28, `pose ${r.pose}`);
});

test("when the budget is tight, face keeps its rate and hands and body share the rest", () => {
  const r = simulate({ face: 12, hands: 14, pose: 12 });
  assert.ok(r.face >= 28, `face ${r.face}`);
  // 33 ms per frame: face plus one of the other two fits, so they alternate.
  assert.ok(r.hands >= 12 && r.hands <= 18, `hands ${r.hands}`);
  assert.ok(r.pose >= 12 && r.pose <= 18, `pose ${r.pose}`);
});

test("a slow device still runs every model at no less than its minimum rate", () => {
  const r = simulate({ face: 40, hands: 45, pose: 40 });
  assert.ok(r.face > 0 && r.hands >= 4 && r.pose >= 4, JSON.stringify(r));
});

test("measured rate reflects what ran, not the target", () => {
  const s = new FrameScheduler();
  s.enable("face");
  for (let t = 0; t <= 2000; t += 100) s.done("face", t, 5); // 10 per second
  assert.ok(Math.abs(s.rate("face", 2000) - 10) < 0.6, `${s.rate("face", 2000)}`);
  // Nothing for two seconds: the rate falls to zero rather than holding its last value.
  assert.equal(s.rate("face", 4500), 0);
});
