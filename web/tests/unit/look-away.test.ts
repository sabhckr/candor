import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SAFEGUARDS, switchSafeguard } from "../../src/lib/exams.ts";
import { LEARN_SECONDS, LookAwayWatcher } from "../../src/lib/exam/look-away.ts";
import type { VisualSample } from "../../src/lib/live/protocol.ts";

type Look = { yaw?: number; pitch?: number; gaze?: [number, number] | null; face?: boolean; fps?: number; state?: "ok" | "unavailable" };

function sample({ yaw = 0, pitch = -8, gaze = [0, -8], face = true, fps = 25, state = "ok" }: Look): VisualSample {
  return {
    fps,
    trackers: { face: state, hands: "off", pose: "off" },
    face_visible: face ? 1 : 0,
    head: face ? { yaw, pitch, roll: 0 } : null,
    eyes: face && gaze ? { gaze_yaw: gaze[0], gaze_pitch: gaze[1] } : null,
  } as unknown as VisualSample;
}

function run(...parts: [Look, number][]) {
  const out: [string, Record<string, number>][] = [];
  const w = new LookAwayWatcher((t, d) => out.push([t, d]));
  let s = 0;
  const feed = (look: Look, seconds: number) => {
    for (let i = 0; i < seconds; i++) w.update(sample(look), s++ * 1000);
  };
  feed({}, LEARN_SECONDS);
  for (const [look, seconds] of parts) feed(look, seconds);
  return { out, end: () => w.end(s * 1000) };
}
const types = (r: ReturnType<typeof run>) => r.out.map(([t]) => t);

test("looking down at a phone is noted with how long it lasted", () => {
  const r = run([{ pitch: -30, gaze: [5, -38] }, 9], [{}, 5]);
  assert.deepEqual(r.out, [["looked_away", { direction: 3 }], ["looked_back", { duration_ms: 9000, direction: 3 }]]);
});

test("eyes down with the head still, and head down with the eyes hidden, both count", () => {
  assert.deepEqual(types(run([{ gaze: [0, -30] }, 6])), ["looked_away"]);
  assert.deepEqual(types(run([{ pitch: -30, gaze: null }, 6])), ["looked_away"]);
});

test("a small head tilt counts only while the lids hide the eyes", () => {
  assert.deepEqual(types(run([{ pitch: -18, gaze: null }, 6])), ["looked_away"]);
  assert.deepEqual(types(run([{ pitch: -18, gaze: [0, -12] }, 30])), []);
});

test("reading the question is not noted, but a look off the screen is, quickly", () => {
  // Reading across and down the question: within where this candidate normally looks.
  assert.deepEqual(types(run([{ gaze: [12, -15] }, 60])), []);
  // A flicker of a glance, shorter than the hold, is still let go.
  assert.deepEqual(types(run([{ pitch: -30, gaze: [0, -35] }, 1], [{}, 5])), []);
  // A few seconds down at a phone, or round to one side, is warned about. The old limits
  // let both of these go; the exam is strict about the eyes now.
  assert.deepEqual(types(run([{ pitch: -30, gaze: [0, -35] }, 3], [{}, 5])), ["looked_away", "looked_back"]);
  assert.deepEqual(types(run([{ yaw: 35, gaze: [40, -8] }, 3], [{}, 5])), ["looked_away", "looked_back"]);
});

test("a look to a corner of the screen is warned about", () => {
  // Far enough off centre to be past the edge of a laptop screen, eyes only.
  assert.deepEqual(types(run([{ gaze: [18, -8] }, 3], [{}, 5])), ["looked_away", "looked_back"]);
  assert.deepEqual(types(run([{ gaze: [-18, -8] }, 3], [{}, 5])), ["looked_away", "looked_back"]);
});

test("a brief flicker back does not split one look into two", () => {
  const down: Look = { pitch: -30, gaze: [0, -35] };
  assert.deepEqual(types(run([down, 6], [{}, 1], [down, 6], [{}, 4])), ["looked_away", "looked_back"]);
  // Nor does it restart the count before the look is long enough to note.
  assert.deepEqual(types(run([down, 3], [{}, 1], [down, 3], [{}, 4])), ["looked_away", "looked_back"]);
});

test("a face hidden for a moment while bending down is one look; gone for longer is its own note", () => {
  const down: Look = { pitch: -30, gaze: [0, -35] };
  assert.deepEqual(types(run([down, 5], [{ face: false }, 3], [down, 2], [{}, 4])), ["looked_away", "looked_back"]);
  const r = run([down, 5], [{ face: false }, 8], [{}, 4]);
  assert.deepEqual(r.out, [
    ["looked_away", { direction: 3 }],
    ["looked_back", { duration_ms: 5000, direction: 3 }],
    ["face_not_seen", {}],
    ["face_seen_again", { duration_ms: 8000 }],
  ]);
  assert.deepEqual(types(run([{ face: false }, 8], [{}, 4])), ["face_not_seen", "face_seen_again"]);
});

test("a camera above or beside the screen is this candidate's normal", () => {
  const out: string[] = [];
  const w = new LookAwayWatcher((t) => out.push(t));
  for (let i = 0; i < 90; i++) w.update(sample({ yaw: 30, pitch: -22, gaze: [32, -24] }), i * 1000);
  assert.deepEqual(out, []);
});

test("out of view is noted within five seconds, also when the camera is covered", () => {
  assert.deepEqual(types(run([{ face: false }, 3])), []);
  assert.deepEqual(types(run([{ face: false }, 4])), ["face_not_seen"]);
  const out: string[] = [];
  const w = new LookAwayWatcher((t) => out.push(t));
  const dark = sample({ state: "unavailable", face: false });
  dark.trackers.reason = "low light";
  for (let i = 0; i < 5; i++) w.update(dark, i * 1000);
  assert.deepEqual(out, ["face_not_seen"]);
});

test("nothing is noted when nothing was measured (model not running, no frames)", () => {
  assert.deepEqual(run([{ state: "unavailable", face: false }, 30], [{ fps: 0, face: false }, 30]).out, []);
});

test("the end of the exam closes an open look", () => {
  const r = run([{ pitch: -30, gaze: [0, -35] }, 6]);
  r.end();
  assert.deepEqual(types(r), ["looked_away", "looked_back"]);
});

test("the switch turns on the live room it needs, and goes off with it", () => {
  const on = switchSafeguard(DEFAULT_SAFEGUARDS, "look_away", true);
  assert.ok(on.look_away && on.group_room && on.screen_share);
  assert.equal(switchSafeguard(on, "group_room", false).look_away, false);
  assert.equal(switchSafeguard(on, "screen_share", false).look_away, false);
});

test("leaning back with the eyes still on the screen is not a look away", () => {
  // Found in review: the head-only backstop was widened for down and sideways but still
  // used the tight upward limit, so a 15-degree head tilt back counted even though the
  // eyes were measured and centred. The eyes decide; the head is only a backstop.
  assert.deepEqual(types(run([{ pitch: 7, gaze: [0, -8] }, 30])), []);
  // Far enough back that the eyes are no longer measured properly, it still counts.
  assert.deepEqual(types(run([{ pitch: 22, gaze: [0, -8] }, 6])), ["looked_away"]);
});
