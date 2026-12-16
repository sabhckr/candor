import assert from "node:assert/strict";
import { test } from "node:test";
import { appsAt, awayTallies, duration, phoneAt, screenAt } from "../../src/lib/live/setup.ts";
import type { FocusEvent } from "../../src/lib/live/protocol.ts";

const f = (fullscreen: boolean | null, visible: boolean, focused: boolean): FocusEvent => ({ fullscreen, visible, focused, cause: "state" });

test("away tallies count episodes and add up their durations", () => {
  const events = [
    { t: 0, d: f(true, true, true) },
    { t: 1000, d: f(false, true, true) },
    { t: 6000, d: f(true, true, true) },
    { t: 10_000, d: f(false, false, false) },
    { t: 13_000, d: f(false, true, false) },
  ];
  const at = 20_000;
  const t = awayTallies(events, at);
  assert.deepEqual(t.fullscreen, { count: 2, ms: 5000 + 10_000, since: 10_000 });
  assert.deepEqual(t.hidden, { count: 1, ms: 3000, since: null });
  // Focus loss counts only while the tab is shown, so the hidden stretch isn't counted twice.
  assert.deepEqual(t.blur, { count: 1, ms: 7000, since: 13_000 });
});

test("away tallies only use events up to the playhead", () => {
  const events = [
    { t: 0, d: f(false, true, true) },
    { t: 9000, d: f(true, true, true) },
  ];
  assert.deepEqual(awayTallies(events, 4000).fullscreen, { count: 1, ms: 4000, since: 0 });
});

test("full screen unsupported is not counted as leaving it", () => {
  assert.equal(awayTallies([{ t: 0, d: f(null, true, true) }], 5000).fullscreen.count, 0);
});

test("screen state follows the latest event and remembers several displays", () => {
  const events = [
    { t: 0, d: { state: "declined" as const, displays: "several" as const } },
    { t: 2000, d: { state: "sharing" as const, surface: "window" as const, displays: "unknown" as const } },
  ];
  assert.equal(screenAt(events, 1000).last, "declined");
  const s = screenAt(events, 3000);
  assert.equal(s.sharing, true);
  assert.equal(s.surface, "window");
  assert.equal(s.displays, "several");
});

test("app check state through connect, report and loss", () => {
  const anydesk = { id: "anydesk", name: "AnyDesk", category: "remote_control" as const };
  const events = [
    { t: 0, d: { state: "connected" as const, os: "macOS" as const, running: [], started: [], closed: [] } },
    { t: 5, d: { state: "report" as const, running: [anydesk], started: ["anydesk"], closed: [] } },
    { t: 9, d: { state: "lost" as const, running: [], started: [], closed: [], silent_s: 25 } },
  ];
  assert.equal(appsAt(events, -1), null);
  assert.deepEqual(appsAt(events, 6)?.running, [anydesk]);
  assert.equal(appsAt(events, 6)?.os, "macOS");
  assert.deepEqual(appsAt(events, 10), { connected: false, ended: "lost", os: "macOS", running: [] });
});

test("phone state through hidden, moved and closed", () => {
  const events = [
    { t: 0, d: { state: "connected" as const } },
    { t: 10, d: { state: "hidden" as const } },
    { t: 20, d: { state: "visible" as const } },
    { t: 25, d: { state: "moved" as const, motion: 2 } },
    { t: 30, d: { state: "closed" as const } },
  ];
  assert.equal(phoneAt(events, 15)?.visible, false);
  assert.deepEqual(phoneAt(events, 26), { connected: true, visible: true, ended: null, lastMoved: 25 });
  assert.equal(phoneAt(events, 31)?.ended, "closed");
});

test("durations read naturally", () => {
  assert.equal(duration(45_000), "45 s");
  assert.equal(duration(185_000), "3 min 05 s");
});
