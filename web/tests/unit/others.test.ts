import assert from "node:assert/strict";
import { test } from "node:test";
import { GONE_MS, OthersWatcher, SEEN_MS, type OthersView } from "../../src/lib/exam/others.ts";
import type { VisualSample } from "../../src/lib/live/protocol.ts";

type Look = { faces?: number; objects?: number; fps?: number; state?: "ok" | "unavailable" };

function sample({ faces = 1, objects = 0, fps = 25, state = "ok" }: Look): VisualSample {
  return {
    fps,
    trackers: { face: state, hands: "off", pose: "off" },
    face_visible: 1,
    faces,
    objects,
    head: { yaw: 0, pitch: 0, roll: 0 },
  } as unknown as VisualSample;
}

function run(...parts: [Look, number][]) {
  const out: [string, Record<string, number>][] = [];
  const views: OthersView[] = [];
  const w = new OthersWatcher(
    (t, d) => out.push([t, d]),
    (v) => views.push(v),
  );
  let s = 0;
  for (const [look, seconds] of parts) {
    for (let i = 0; i < seconds; i++) w.update(sample(look), s++ * 1000);
  }
  // `types` is a function, not a snapshot: some tests report more after run() returns.
  return { out, views, types: () => out.map(([t]) => t), w, atMs: s * 1000 };
}

test("only the candidate in view covers nothing", () => {
  const r = run([{}, 30]);
  assert.deepEqual(r.out, []);
  assert.deepEqual(r.views, []);
});

test("a second person covers the exam and asks them to leave", () => {
  const r = run([{ faces: 2 }, 5]);
  assert.deepEqual(r.types(), ["others_seen"]);
  assert.deepEqual(r.out[0][1], { people: 1, objects: 0 });
  assert.deepEqual(r.views[0], { people: 1, objects: 0 });
});

test("an object covers the exam too", () => {
  const r = run([{ objects: 1 }, 5]);
  assert.deepEqual(r.types(), ["others_seen"]);
  assert.deepEqual(r.out[0][1], { people: 0, objects: 1 });
});

test("someone walking past behind does not cover the exam", () => {
  // One reading only, shorter than the hold.
  assert.deepEqual(run([{ faces: 2 }, 1], [{}, 10]).types(), []);
  assert.ok(SEEN_MS > 1000, "the hold waits for a second reading");
});

test("the questions come back on their own once it is gone, and not before", () => {
  const r = run([{ faces: 2 }, 5], [{}, 1]);
  assert.deepEqual(r.types(), ["others_seen"], "one second gone is not enough");
  const r2 = run([{ faces: 2 }, 5], [{}, 5]);
  assert.deepEqual(r2.types(), ["others_seen", "others_gone"]);
  assert.deepEqual(r2.views.at(-1), null, "the cover is taken away");
  assert.ok(GONE_MS >= 2000, "a flicker in the tracking does not uncover the screen");
});

test("how long it was there is counted to when it went, not to now", () => {
  const r = run([{ faces: 2 }, 6], [{}, 10]);
  const gone = r.out.find(([t]) => t === "others_gone");
  // There from when it was first seen, at second 0, until it went, at second 6.
  assert.deepEqual(gone?.[1], { duration_ms: 6000 });
});

test("a camera giving no usable frames claims nothing", () => {
  assert.deepEqual(run([{ faces: 3, fps: 0 }, 10]).types(), []);
  assert.deepEqual(run([{ faces: 3, state: "unavailable" }, 10]).types(), []);
});

test("the exam ending uncovers the screen", () => {
  const r = run([{ faces: 2 }, 5]);
  r.w.end();
  assert.deepEqual(r.types(), ["others_seen", "others_gone"]);
  assert.deepEqual(r.views.at(-1), null);
});

test("it never says who or what it saw, only how many", () => {
  for (const [, details] of run([{ faces: 2, objects: 1 }, 5], [{}, 5]).out) {
    for (const v of Object.values(details)) assert.equal(typeof v, "number");
  }
});
