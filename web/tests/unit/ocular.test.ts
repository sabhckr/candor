import assert from "node:assert/strict";
import { test } from "node:test";
import { OneEuro } from "../../src/lib/live/filters.ts";
import {
  applyCalibration,
  BlinkDetector,
  type BlinkEvent,
  CALIBRATION_TARGETS,
  eyeGeometry,
  fitCalibration,
  gazeConfidence,
  L_CONTOUR,
  L_IRIS,
  lossReason,
  R_CONTOUR,
  R_IRIS,
  type P,
} from "../../src/lib/live/ocular.ts";

const W = 640, H = 480;

/** A synthetic face mesh with one eye drawn: corners 40 px apart, lids `gap` px apart,
 * iris centre offset by `dx`, `dy` px (image coordinates, y down). */
function face(gap: number, dx = 0, dy = 0): P[] {
  const lm: P[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const put = (i: number, x: number, y: number) => (lm[i] = { x: x / W, y: y / H });
  for (const [contour, iris, cx] of [
    [R_CONTOUR, R_IRIS, 260],
    [L_CONTOUR, L_IRIS, 380],
  ] as const) {
    const cy = 200;
    for (const i of contour) put(i, cx, cy);
    put(contour === R_CONTOUR ? 33 : 362, cx - 20, cy);
    put(contour === R_CONTOUR ? 133 : 263, cx + 20, cy);
    for (const i of contour === R_CONTOUR ? [160, 158] : [385, 387]) put(i, cx, cy - gap / 2);
    for (const i of contour === R_CONTOUR ? [153, 144] : [373, 380]) put(i, cx, cy + gap / 2);
    put(iris[0], cx + dx, cy + dy);
    put(iris[1], cx + dx + 6, cy + dy);
    put(iris[3], cx + dx - 6, cy + dy);
    put(iris[2], cx + dx, cy + dy - 6);
    put(iris[4], cx + dx, cy + dy + 6);
  }
  return lm;
}

test("eye geometry: aspect ratio, iris offset sign and iris size", () => {
  const g = eyeGeometry(face(12), "right", W, H);
  assert.ok(Math.abs(g.ear - 0.3) < 0.01);
  assert.ok(Math.abs(g.irisX) < 1e-6 && Math.abs(g.irisY) < 1e-6);
  assert.ok(Math.abs(g.irisPx - 12) < 0.01);
  assert.ok(Math.abs(g.widthPx - 40) < 0.01);
  // Iris toward image right = toward the candidate's left = positive x; image up = positive y.
  const moved = eyeGeometry(face(12, 8, -3), "left", W, H);
  assert.ok(moved.irisX > 0.3);
  assert.ok(moved.irisY > 0.3);
});

test("blinks are detected relative to the person's own baseline, with duration", () => {
  const b = new BlinkDetector();
  const dt = 1000 / 30;
  let t = 0;
  const events: BlinkEvent[] = [];
  const feed = (ear: number, frames: number) => {
    for (let i = 0; i < frames; i++) {
      const r = b.update(ear, t);
      if (r.event) events.push(r.event);
      t += dt;
    }
  };
  feed(0.22, 60); // narrow eyes: still "open" for this person
  assert.equal(events.length, 0);
  feed(0.03, 5); // ~167 ms closed
  feed(0.22, 30);
  feed(0.03, 25); // ~833 ms closed
  feed(0.22, 10);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "blink");
  assert.ok(Math.abs(events[0].durationMs - 5 * dt) <= dt, `got ${events[0].durationMs}`);
  assert.equal(events[1].kind, "closure");
});

test("tracking loss gives a plain reason", () => {
  const ok = { faceFound: true, headYaw: 5, irisPx: 11, eyeWidthPx: 40, eyeLuma: 120, glare: 0.01 };
  assert.equal(lossReason(ok), null);
  assert.equal(lossReason({ ...ok, faceFound: false }), "no face in view");
  assert.match(lossReason({ ...ok, headYaw: 55 }) ?? "", /turned/);
  assert.match(lossReason({ ...ok, irisPx: 3 }) ?? "", /too small/);
  assert.match(lossReason({ ...ok, eyeLuma: 20 }) ?? "", /dark/);
  assert.match(lossReason({ ...ok, glare: 0.3 }) ?? "", /reflections/);
  assert.equal(gazeConfidence({ ...ok, glare: 0.3 }, 1, 0), 0);
  // Glasses glare that is not yet disqualifying lowers confidence rather than hiding it.
  assert.ok(gazeConfidence({ ...ok, glare: 0.1 }, 1, 0) < gazeConfidence(ok, 1, 0));
});

test("calibration recovers a linear gaze-to-screen map and reports its error", () => {
  // True map: sx = 0.5 - 0.02*yaw + 0.001*pitch, sy = 0.5 - 0.03*pitch.
  const samples = [];
  let s = 3;
  for (const [sx, sy] of CALIBRATION_TARGETS) {
    // Invert the true map for each target, then add a little noise.
    const pitch = (sy - 0.5) / -0.03;
    const yaw = (sx - 0.5 - 0.001 * pitch) / -0.02;
    for (let i = 0; i < 20; i++) {
      s = (s * 69069 + 1) >>> 0;
      samples.push({ yaw: yaw + ((s % 100) / 100 - 0.5) * 0.4, pitch, sx, sy });
    }
  }
  const cal = fitCalibration(samples);
  assert.ok(cal);
  assert.equal(cal.points, 5);
  assert.ok(cal.error < 0.02, `error ${cal.error}`);
  const p = applyCalibration(cal, 0, 0);
  assert.ok(Math.abs(p.x - 0.5) < 0.02 && Math.abs(p.y - 0.5) < 0.02);
  assert.equal(fitCalibration(samples.slice(0, 15)), null); // one target is not enough
});

test("One-Euro smoothing removes jitter but follows a real move", () => {
  const f = new OneEuro(1.5, 0.05);
  let out = 0;
  for (let i = 0; i < 60; i++) out = f.filter(i % 2 ? 0.02 : -0.02, i * 33);
  assert.ok(Math.abs(out) < 0.015);
  for (let i = 60; i < 90; i++) out = f.filter(0.8, i * 33);
  assert.ok(out > 0.7);
});

test("blink timing uses capture times and reports wider uncertainty when frames are missing", () => {
  const b = new BlinkDetector();
  const events: BlinkEvent[] = [];
  const at = (ear: number, t: number) => {
    const r = b.update(ear, t);
    if (r.event) events.push(r.event);
  };
  let t = 0;
  for (; t < 2000; t += 33) at(0.25, t); // warm up the open-eye baseline
  // Closed from 2000 to 2150 ms, sampled every 33 ms.
  for (; t < 2150; t += 33) at(0.03, t);
  for (const end = t + 300; t < end; t += 33) at(0.25, t);
  // The same blink with the frames around it dropped (only every 100 ms or so measured).
  const start = t + 500;
  at(0.25, start - 120);
  at(0.03, start + 10);
  at(0.03, start + 110);
  at(0.25, start + 260);
  assert.equal(events.length, 2);
  const [dense, sparse] = events;
  assert.equal(dense.kind, "blink");
  assert.ok(Math.abs(dense.durationMs - 150) <= 33, `dense ${dense.durationMs}`);
  assert.ok(dense.uncertaintyMs <= 33, `dense ± ${dense.uncertaintyMs}`);
  assert.equal(sparse.kind, "blink");
  assert.ok(sparse.uncertaintyMs > 100, `sparse ± ${sparse.uncertaintyMs}`);
});

test("a gap in tracking ends an unfinished blink without inventing a closure", () => {
  const b = new BlinkDetector();
  const events: BlinkEvent[] = [];
  let t = 0;
  for (; t < 2000; t += 33) b.update(0.25, t);
  b.update(0.03, t); // eyes closing...
  t += 3000; // ...then nothing measured for 3 s (face lost, tab hidden, camera stalled)
  for (let i = 0; i < 5; i++, t += 33) {
    const r = b.update(0.25, t);
    if (r.event) events.push(r.event);
  }
  assert.equal(events.length, 0);
  assert.equal(b.closed, false);
});
