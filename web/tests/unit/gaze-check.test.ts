import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_STEPS, type CheckSample, scoreCheck } from "../../src/lib/live/gaze-check.ts";

/** Simulate the check at 30 fps. `measure` turns the true eye-in-head and head angles of a
 * moment into what the tracker reports. */
type Truth = { eyeYaw: number; eyePitch: number; headYaw: number; headPitch: number; closed: boolean };
function simulate(measure: (t: Truth) => { eyeYaw: number | null; eyePitch: number | null; headYaw: number; headPitch: number; available: boolean }): CheckSample[] {
  const out: CheckSample[] = [];
  for (const st of CHECK_STEPS) {
    for (let t = 0; t < st.durationMs; t += 33) {
      const k = Math.min(1, t / 400); // the person takes ~0.4 s to follow the prompt
      let truth: Truth = { eyeYaw: 0, eyePitch: 0, headYaw: 0, headPitch: 0, closed: false };
      if (st.id === "eyes-left") truth = { ...truth, eyeYaw: 18 * k };
      if (st.id === "eyes-right") truth = { ...truth, eyeYaw: -18 * k };
      if (st.id === "eyes-up") truth = { ...truth, eyePitch: 10 * k };
      if (st.id === "eyes-down") truth = { ...truth, eyePitch: -12 * k };
      if (st.id === "head-turn") {
        const h = 20 * Math.sin((2 * Math.PI * t) / 3500);
        truth = { ...truth, headYaw: h, eyeYaw: -h };
      }
      if (st.id === "head-nod") {
        const h = 12 * Math.sin((2 * Math.PI * t) / 3000);
        truth = { ...truth, headPitch: h, eyePitch: -h };
      }
      if (st.id === "opposite-1") truth = { ...truth, headYaw: 15 * k, eyeYaw: -30 * k };
      if (st.id === "opposite-2") truth = { ...truth, headYaw: -15 * k, eyeYaw: 30 * k };
      if (st.id === "blink") truth = { ...truth, closed: [500, 2200, 4000].some((b) => t >= b && t < b + 700) };
      out.push({ step: st.id, t, ...measure(truth) });
    }
  }
  return out;
}

const honest = (gain = 1) => (t: Truth) =>
  t.closed
    ? { eyeYaw: null, eyePitch: null, headYaw: t.headYaw, headPitch: t.headPitch, available: false }
    : { eyeYaw: t.eyeYaw * gain, eyePitch: t.eyePitch * gain, headYaw: t.headYaw, headPitch: t.headPitch, available: true };

test("a tracker that measures the eyes separately from the head passes A–D", () => {
  const r = scoreCheck(simulate(honest()));
  assert.equal(r.a.pass, true);
  assert.ok(r.a.left! > 15 && r.a.right! < -15 && r.a.up! > 8 && r.a.down! < -8);
  assert.ok(r.a.head_max! < 1);
  assert.equal(r.b.pass, true);
  assert.ok(Math.abs(r.b.yaw_slope! + 1) < 0.05 && Math.abs(r.b.pitch_slope! + 1) < 0.05);
  assert.equal(r.c.pass, true);
  assert.equal(r.d.pass, true);
  assert.equal(r.d.episodes, 3);
  // No correction needed.
  assert.ok(Math.abs(r.gain_yaw! - 1) < 0.05);
});

test("eye angles that read too small are corrected by the gain from B", () => {
  const r = scoreCheck(simulate(honest(0.6)));
  assert.equal(r.b.pass, true);
  assert.ok(Math.abs(r.gain_yaw! - 1 / 0.6) < 0.05, `gain ${r.gain_yaw}`);
});

test("a tracker that mixes head movement into the eye angle fails", () => {
  // The old 2D method: the 'eye' angle is mostly the head's, and eye-only movement barely shows.
  const leaky = (t: Truth) => ({ ...honest()(t), eyeYaw: t.closed ? null : 0.15 * t.eyeYaw + 0.7 * t.headYaw, eyePitch: t.closed ? null : 0.15 * t.eyePitch + 0.7 * t.headPitch });
  const r = scoreCheck(simulate(leaky));
  assert.equal(r.a.pass, false);
  assert.equal(r.b.pass, false);
  assert.equal(r.c.pass, false);
  assert.equal(r.gain_yaw, null);
});

test("a direction invented while the eyes are closed fails D", () => {
  const inventing = (t: Truth) => ({ ...honest()(t), eyeYaw: t.closed ? 0 : t.eyeYaw, eyePitch: t.closed ? 0 : t.eyePitch });
  assert.equal(scoreCheck(simulate(inventing)).d.pass, false);
  const neverUnavailable = (t: Truth) => ({ ...honest()(t), available: true, eyeYaw: t.eyeYaw, eyePitch: t.eyePitch });
  assert.equal(scoreCheck(simulate(neverUnavailable)).d.pass, false);
});

test("missing data gives no verdict rather than a pass or a fail", () => {
  const r = scoreCheck([]);
  assert.equal(r.a.pass, null);
  assert.equal(r.b.pass, null);
  assert.equal(r.c.pass, null);
  assert.equal(r.d.pass, null);
  assert.equal(r.gain_yaw, null);
});
