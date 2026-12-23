import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SAFEGUARDS, chooseEvidence, switchSafeguard } from "../../src/lib/exams.ts";
import { isStrict, mergeAlerts } from "../../src/lib/exam/alerts.ts";
import { duringStrong, segments, type Period } from "../../src/lib/exam/review.ts";
import { TalkWatcher, WarningDesk, type WarningView } from "../../src/lib/exam/warnings.ts";

function desk() {
  const out: [string, Record<string, number>][] = [];
  const views: WarningView[] = [];
  const d = new WarningDesk((t, x) => out.push([t, x]), (v) => views.push(v));
  return { d, out, view: () => views.at(-1) ?? { strict: null, focus: null } };
}

test("leaving the exam warns within five seconds, once, and says how long it lasted", () => {
  const { d, out, view } = desk();
  // A hidden page is checked about once a second.
  for (let t = 0; t <= 2000; t += 1000) d.tick("hidden", t);
  assert.equal(out.length, 0);
  for (let t = 3000; t <= 9000; t += 1000) d.tick("hidden", t);
  assert.deepEqual(out, [["warning_strict", { reason: 2 }]]);
  assert.equal(view().strict, "left");
  d.tick(null, 10_000);
  assert.deepEqual(out.at(-1), ["warning_over", { reason: 2, duration_ms: 10_000 }]);
  assert.equal(view().strict, "left"); // stays until the candidate presses the button
  d.acknowledge();
  assert.equal(view().strict, null);
  for (let t = 20_000; t <= 24_000; t += 1000) d.tick("fullscreen", t);
  assert.equal(out.filter(([t]) => t === "warning_strict").length, 2); // every time
});

test("a moment away, or a stopped screen share with its own message, does not warn", () => {
  const { d, out } = desk();
  d.tick("focus", 0);
  d.tick("focus", 2500);
  d.tick(null, 3000);
  for (let t = 4000; t < 20_000; t += 500) d.tick("screen_share", t);
  assert.equal(out.length, 0);
});

test("out of view is strict; looking away or talking is a reminder that goes by itself", () => {
  const { d, out, view } = desk();
  d.look("looked_away", 0);
  assert.deepEqual([view(), out], [{ strict: null, focus: "looking" }, [["warning_focus", { reason: 4 }]]]);
  d.look("looked_back", 1000);
  d.tick(null, 2000);
  assert.equal(view().focus, "looking"); // long enough to read
  d.tick(null, 6000);
  assert.equal(view().focus, null);
  d.talk(true, 7000);
  d.look("face_not_seen", 8000);
  assert.deepEqual(view(), { strict: "not_visible", focus: "talking" });
});

test("talking is noted after a few seconds of voice, not for a cough or typing", () => {
  const out: [string, Record<string, number>][] = [];
  const w = new TalkWatcher((t, d) => out.push([t, d]));
  let t = 0;
  const feed = (...levels: number[]) => levels.forEach((speech) => w.update({ speech }, (t += 1000)));
  feed(0, 0, 1, 0, 0, 0, 0, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1);
  assert.equal(out.length, 0);
  feed(0.8, 0.7, 0.9, 0.8);
  assert.deepEqual(out.map(([x]) => x), ["talking_started"]);
  feed(0, 0.6, 0, 0, 0);
  assert.deepEqual(out.map(([x]) => x), ["talking_started", "talking_stopped"]);
  assert.ok(out[1][1].duration_ms >= 5000 && out[1][1].duration_ms <= 10_000);
});

const P = (group: Period["group"], from: number, to: number, strong: boolean): Period =>
  ({ group, label: "x", start: new Date(from * 1000).toISOString(), end: new Date(to * 1000).toISOString(), strong });

test("marks sit at the right place on the recording and only within it", () => {
  const marks = segments([P("absent", 130, 140, true), P("look", 50, 60, false), P("left", 190, 400, true)], { start: 100_000, end: 200_000 });
  assert.deepEqual(marks.map((m) => [m.left, m.width, m.seekS, m.seconds]), [[30, 10, 28, 10], [90, 10, 88, 210]]);
  assert.ok(duringStrong(new Date(135_000).toISOString(), [P("absent", 130, 140, true)]));
  assert.ok(!duringStrong(new Date(135_000).toISOString(), [P("look", 130, 140, false)]));
});

test("examiners get each warning once, newest first, across candidates", () => {
  const e = (id: number, type: string) => ({ id, type, label: type, at: "2026-01-01T00:00:00Z", client_at: null, details: {}, notable: true });
  const a = { session_id: "a", candidate_name: "Ada", alerts: [e(1, "warning_focus"), e(4, "warning_strict")] };
  const b = { session_id: "b", candidate_name: "Ben", alerts: [e(3, "connection_lost")] };
  const first = mergeAlerts([], [a, b]);
  assert.deepEqual(first.map((x) => [x.name, x.id]), [["Ada", 4], ["Ben", 3], ["Ada", 1]]);
  assert.deepEqual(first.map(isStrict), [true, true, false]);
  // The row now carries only later ones; the earlier stay listed.
  assert.deepEqual(mergeAlerts(first, [{ ...a, alerts: [e(4, "warning_strict"), e(7, "warning_strict")] }]).map((x) => x.id), [7, 4, 3, 1]);
});

test("the recording switches on the live room it uses, and goes off with it", () => {
  const on = chooseEvidence(DEFAULT_SAFEGUARDS, "video");
  assert.ok(on.group_room && on.screen_share && on.camera_evidence === "video");
  assert.equal(switchSafeguard(on, "group_room", false).camera_evidence, "none");
  assert.equal(switchSafeguard({ ...DEFAULT_SAFEGUARDS, camera_evidence: "snapshots" }, "screen_share", false).camera_evidence, "snapshots");
});
