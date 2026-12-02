import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHANGE_MS,
  directionFromAngles,
  directionFromScreen,
  GazeClassifier,
  type GazeChange,
  gazeSegments,
  UNKNOWN_MS,
} from "../../src/lib/live/gaze.ts";
import { binocular, combineGaze, eyeOffsets, eyeRotation, headFrame, NeutralBaseline, type P } from "../../src/lib/live/ocular.ts";
import { blend, OverlayBuffer } from "../../src/lib/live/overlay-buffer.ts";
import type { Overlay } from "../../src/lib/live/protocol.ts";

const at = (yaw: number, pitch = 0, confidence = 0.9) => ({ kind: "measured" as const, yaw, pitch, confidence, screen: null });

/** Feed one input every 33 ms (30 fps) from t0 for ms; collect the changes. */
function run(c: GazeClassifier, input: Parameters<GazeClassifier["update"]>[0], t0: number, ms: number): GazeChange[] {
  const out: GazeChange[] = [];
  for (let t = t0; t < t0 + ms; t += 33) {
    const ch = c.update(input, t);
    if (ch) out.push(ch);
  }
  return out;
}

test("angles map to the five directions, with the candidate's own left and right", () => {
  assert.equal(directionFromAngles(0, 0), "center");
  assert.equal(directionFromAngles(10, -8), "center");
  assert.equal(directionFromAngles(25, 3), "left");
  assert.equal(directionFromAngles(-25, 3), "right");
  assert.equal(directionFromAngles(5, 20), "up");
  assert.equal(directionFromAngles(5, -20), "down");
  // Diagonal: the larger share of its own threshold wins.
  assert.equal(directionFromAngles(30, 20), "left");
});

test("a calibrated screen point is center on the screen and a side off it", () => {
  assert.equal(directionFromScreen(0.5, 0.5), "center");
  assert.equal(directionFromScreen(1.02, 0.5), "center"); // within the 5% margin
  assert.equal(directionFromScreen(-0.3, 0.5), "left");
  assert.equal(directionFromScreen(1.3, 0.5), "right");
  assert.equal(directionFromScreen(0.5, -0.3), "up");
  assert.equal(directionFromScreen(0.5, 1.4), "down");
});

test("the first measurement sets the direction at once; a change needs 150 ms of agreement", () => {
  const c = new GazeClassifier();
  const first = c.update(at(0), 1000);
  assert.equal(first?.direction, "center");
  assert.equal(first?.previous, null);
  const changes = run(c, at(30), 1033, 400);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].direction, "left");
  assert.equal(changes[0].previous, "center");
  // Timed by the first frame that showed it, not when it was confirmed.
  assert.equal(changes[0].atMs, 1033);
  assert.equal(c.changes, 1);
  assert.ok(c.heldMs(1433) >= 400 - 33);
});

test("single noisy frames don't change the direction", () => {
  const c = new GazeClassifier();
  c.update(at(0), 0);
  for (let t = 33; t < 2000; t += 33) {
    const noisy = Math.floor(t / 33) % 4 === 0 ? at(40) : at(0);
    assert.equal(c.update(noisy, t), null);
  }
  assert.equal(c.direction, "center");
  assert.equal(c.changes, 0);
});

test("tracking loss becomes unknown only after 300 ms, and unknown is not counted as a change", () => {
  const c = new GazeClassifier();
  c.update(at(0), 0);
  // A 200 ms loss (e.g. a hand passing) keeps the direction.
  assert.deepEqual(run(c, { kind: "lost", reason: "face not found" }, 33, 200), []);
  run(c, at(0), 233, 100);
  assert.equal(c.direction, "center");
  const lost = run(c, { kind: "lost", reason: "face not found" }, 400, 500);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].direction, "unknown");
  assert.equal(lost[0].reason, "face not found");
  assert.ok(UNKNOWN_MS > CHANGE_MS);
  const back = run(c, at(30), 900, 300);
  assert.equal(back[0].direction, "left");
  assert.equal(back[0].previous, "unknown");
  // center → unknown → left counts as one change between known directions.
  assert.equal(c.changes, 1);
});

test("low confidence counts as unknown with a plain reason", () => {
  const c = new GazeClassifier();
  c.update(at(0), 0);
  const ch = run(c, at(0, 0, 0.1), 33, 500);
  assert.equal(ch[0]?.direction, "unknown");
  assert.match(ch[0]?.reason ?? "", /uncertain/);
});

test("a calibrated screen point decides the direction and marks the change calibrated", () => {
  const c = new GazeClassifier();
  const first = c.update({ kind: "measured", yaw: 0, pitch: 0, confidence: 0.9, screen: [0.5, 0.5] }, 0);
  assert.equal(first?.direction, "center");
  assert.equal(first?.calibrated, true);
  // The angles say center, but the calibrated point is off the left edge of the screen.
  const ch = run(c, { kind: "measured", yaw: 5, pitch: 0, confidence: 0.9, screen: [-0.4, 0.5] }, 33, 300);
  assert.equal(ch[0]?.direction, "left");
});

test("gaze segments run from change to change, clip to the window and merge repeats", () => {
  const ev = (t: number, direction: "center" | "left" | "unknown") => ({ t, d: { direction, calibrated: false, confidence: 0.8 } });
  const events = [ev(1000, "center"), ev(4000, "left"), ev(4500, "left"), ev(6000, "unknown"), ev(7000, "center")];
  const segs = gazeSegments(events, 0, 8000);
  assert.deepEqual(segs.map((s) => [s.t, s.end, s.direction]), [
    [1000, 4000, "center"], [4000, 6000, "left"], [6000, 7000, "unknown"], [7000, 8000, "center"],
  ]);
  // Clipped: starts inside the left period, stops at the playhead.
  assert.deepEqual(gazeSegments(events, 5000, 6500).map((s) => [s.t, s.end, s.direction]), [[5000, 6000, "left"], [6000, 6500, "unknown"]]);
  assert.deepEqual(gazeSegments([], 0, 1000), []);
});

const frame = (x: number, direction: "center" | "left", since: number): Overlay => ({
  eyes_state: "ok",
  left_eye: { contour: [[x, 0.4]], iris: [[x, 0.4]], gaze: [0.1, 0], open: true },
  right_eye: { contour: [[x + 0.1, 0.4]], iris: [[x + 0.1, 0.4]], gaze: [0.3, 0], open: true },
  face_box: [x, 0.3, 0.2, 0.3],
  hands: [],
  pose: [],
  gaze_confidence: 0.8,
  gaze: { direction, since_ms: since, yaw: x * 100, pitch: 0, confidence: 0.8, screen: null, calibration_error: null },
});

test("blend interpolates positions but takes categories from the nearer frame", () => {
  const m = blend(frame(0.2, "center", 100), frame(0.4, "center", 200), 0.25);
  assert.ok(Math.abs(m.left_eye!.iris[0][0] - 0.25) < 1e-9);
  assert.ok(Math.abs(m.face_box![0] - 0.25) < 1e-9);
  assert.ok(Math.abs(m.left_eye!.gaze![0] - 0.1) < 1e-9);
  assert.equal(m.gaze?.direction, "center");
  assert.equal(m.gaze?.since_ms, 125);
  // Different directions are never mixed: the nearer frame's gaze is used whole.
  const d = blend(frame(0.2, "center", 100), frame(0.4, "left", 0), 0.7);
  assert.equal(d.gaze?.direction, "left");
  assert.equal(d.gaze?.since_ms, 0);
});

test("atSmooth glides between close frames, holds across gaps and never extrapolates", () => {
  const b = new OverlayBuffer();
  b.videoDelayMs = 0;
  b.push(1000, frame(0.2, "center", 0));
  b.push(1080, frame(0.4, "center", 80));
  const mid = b.atSmooth(1040)!;
  assert.ok(Math.abs(mid.frame.left_eye!.iris[0][0] - 0.3) < 1e-9);
  // Past the newest frame: hold it, no extrapolation.
  assert.equal(b.atSmooth(1200)!.frame.left_eye!.iris[0][0], 0.4);
  // A 400 ms gap is not interpolated.
  b.push(1480, frame(0.8, "center", 480));
  assert.equal(b.atSmooth(1280)!.frame.left_eye!.iris[0][0], 0.4);
});

test("near the boundary the direction doesn't flicker: leaving a side needs 80% of the threshold", () => {
  assert.equal(directionFromAngles(16, 0, "center"), "center");
  assert.equal(directionFromAngles(16, 0, "left"), "left");
  assert.equal(directionFromAngles(13, 0, "left"), "center");
  // Pitch hovering at 14-17° (as measured on a real camera before the neutral fix).
  const c = new GazeClassifier();
  c.update(at(0, 10), 0);
  let t = 33;
  for (const p of [16, 14, 17, 13.5, 16.5, 14, 15.5, 13, 16, 14.5]) {
    run(c, at(0, p), t, 200);
    t += 200;
  }
  assert.ok(c.changes <= 1, `changes: ${c.changes}`);
});

/** A synthetic face: corners, lids, irises, forehead, chin, rotated by a head yaw and
 * pitch, with each eye rotated within the head by eyeYaw/eyePitch, projected onto the
 * image (orthographic, 640×480). Depths follow a real head: irises and lids sit in front of
 * the eye corners, which is what makes a 2D measurement mix head and eye rotation. */
function face(headYaw: number, headPitch: number, eyeYaw = 0, eyePitch = 0): P[] {
  const lm: P[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const rad = (d: number) => (d * Math.PI) / 180;
  const W = 0.2; // face scale (width units)
  const aspect = 480 / 640;
  // Head-frame points (x toward the candidate's left, y up, z toward the camera), in W.
  const put = (i: number, x: number, y: number, z: number) => {
    // Rotate: pitch about x, then yaw about y (positive yaw turns toward their left).
    const cy = Math.cos(rad(headYaw)), sy = Math.sin(rad(headYaw));
    const cp = Math.cos(rad(headPitch)), sp = Math.sin(rad(headPitch));
    const y1 = y * cp + z * sp, z1 = -y * sp + z * cp;
    const x2 = x * cy + z1 * sy, z2 = -x * sy + z1 * cy;
    lm[i] = { x: 0.5 + x2 * W, y: 0.5 - (y1 * W) / aspect, z: -z2 * W };
  };
  const eye = (cx: number, idx: { c1: number; u1: number; u2: number; c2: number; l1: number; l2: number; iris: number }) => {
    const half = 0.15, R = 0.12; // eye half-width and eyeball radius, in face widths
    put(idx.c1, cx - half, 0, 0);
    put(idx.c2, cx + half, 0, 0);
    // Upper lid rides on the eyeball: it follows the eye's vertical rotation.
    const lidY = 0.06 + R * Math.sin(rad(eyePitch));
    put(idx.u1, cx - 0.05, lidY, 0.06);
    put(idx.u2, cx + 0.05, lidY, 0.06);
    put(idx.l1, cx + 0.05, -0.06, 0.05);
    put(idx.l2, cx - 0.05, -0.06, 0.05);
    // Iris centre: on the eyeball sphere (centre behind the corners), rotated by the eye.
    put(idx.iris, cx + R * Math.sin(rad(eyeYaw)) * Math.cos(rad(eyePitch)), 0.02 + R * Math.sin(rad(eyePitch)), 0.08 + R * (Math.cos(rad(eyeYaw)) * Math.cos(rad(eyePitch)) - 1));
  };
  // Right eye (image left): EAR order 33,160,158,133,153,144; iris 468. Left: 362,385,387,263,373,380; iris 473.
  eye(-0.32, { c1: 33, u1: 160, u2: 158, c2: 133, l1: 153, l2: 144, iris: 468 });
  eye(0.32, { c1: 362, u1: 385, u2: 387, c2: 263, l1: 373, l2: 380, iris: 473 });
  // The outer corners used for the head frame are 33 and 263 (already placed); forehead, chin.
  put(10, 0, 0.9, 0.1);
  put(152, 0, -1.2, 0.1);
  return lm;
}

function eyesOf(lm: P[]) {
  const f = headFrame(lm, 480 / 640);
  return { L: eyeOffsets(lm, "left", f), R: eyeOffsets(lm, "right", f) };
}

test("eye-in-head is independent of head rotation: turning the head alone changes nothing", () => {
  const n = eyesOf(face(0, 0));
  for (const [hy, hp] of [[25, 0], [-25, 0], [0, 15], [0, -15], [20, 10]]) {
    const e = eyesOf(face(hy, hp));
    const rot = eyeRotation(e.L, n.L);
    assert.ok(Math.abs(rot.yaw) < 1.5 && Math.abs(rot.pitch) < 1.5, `head ${hy}/${hp}: eye read ${rot.yaw.toFixed(1)}/${rot.pitch.toFixed(1)}`);
  }
});

test("eyes moving with the head still: the eye rotation follows the eyes", () => {
  const n = eyesOf(face(0, 0));
  const left = eyeRotation(eyesOf(face(0, 0, 20, 0)).L, n.L);
  const right = eyeRotation(eyesOf(face(0, 0, -20, 0)).R, n.R);
  const up = eyeRotation(eyesOf(face(0, 0, 0, 15)).L, n.L);
  const down = eyeRotation(eyesOf(face(0, 0, 0, -15)).L, n.L);
  assert.ok(left.yaw > 12, `left ${left.yaw}`);
  assert.ok(right.yaw < -12, `right ${right.yaw}`);
  assert.ok(up.pitch > 8, `up ${up.pitch}`);
  assert.ok(down.pitch < -8, `down ${down.pitch}`);
});

test("head and eyes in opposite directions are told apart; eyes on the camera while the head turns", () => {
  const n = eyesOf(face(0, 0));
  // Head turned 20° to their left, eyes turned 20° back to their right: looking at the camera.
  const e = eyeRotation(eyesOf(face(20, 0, -20, 0)).L, n.L);
  assert.ok(e.yaw < -12, `eye ${e.yaw}`);
  const g = combineGaze({ yaw: 20, pitch: 0 }, e);
  assert.ok(Math.abs(g.yaw) < 8, `combined ${g.yaw}`);
});

test("binocular: both eyes averaged by weight, one eye used alone, disagreement not averaged", () => {
  const both = binocular({ yaw: 10, pitch: 0, weight: 1 }, { yaw: 14, pitch: 2, weight: 1 })!;
  assert.equal(both.used, "both");
  assert.equal(both.yaw, 12);
  assert.equal(both.factor, 1);
  const one = binocular(null, { yaw: 5, pitch: 1, weight: 1 })!;
  assert.equal(one.used, "right");
  assert.ok(one.factor < 1);
  const dis = binocular({ yaw: 20, pitch: 0, weight: 2 }, { yaw: -5, pitch: 0, weight: 1 })!;
  assert.equal(dis.disagreement, true);
  assert.equal(dis.used, "left");
  assert.equal(dis.yaw, 20);
  assert.equal(binocular(null, null), null);
});

test("the neutral baseline is each eye's own resting position, frozen for calibration", () => {
  const n = new NeutralBaseline();
  assert.equal(n.value, null);
  const v = () => n.value!;
  for (let t = 0; t < 10_000; t += 33) n.push({ x: 0.1, y: 0.05, lid: 0.3 }, t, 2, 1);
  assert.ok(n.ready);
  assert.deepEqual(v(), { x: 0.1, y: 0.05, lid: 0.3 });
  assert.deepEqual(eyeRotation({ x: 0.1, y: 0.05, lid: 0.3 }, v()), { yaw: 0, pitch: 0 });
  // Head turned far from the camera: not used.
  for (let t = 10_000; t < 20_000; t += 33) n.push({ x: 0.5, y: 0.5, lid: 0.5 }, t, 40, 0);
  assert.equal(v().x, 0.1);
  n.frozen = true;
  for (let t = 20_000; t < 40_000; t += 33) n.push({ x: -0.3, y: 0, lid: 0 }, t, 0, 0);
  assert.equal(v().x, 0.1);
});
