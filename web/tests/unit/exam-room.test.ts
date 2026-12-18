import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SAFEGUARDS, switchSafeguard } from "../../src/lib/exams.ts";
import { awayReason, secondsLeft, type Needs, type Presence } from "../../src/lib/exam/presence.ts";
import { roomTiles } from "../../src/lib/exam/room-grid.ts";

const here: Presence = { fullscreen: true, visible: true, focused: true, screen: true, camera: true, microphone: true };
const all: Needs = { fullscreen: true, screen: true, camera: true, microphone: true };

test("in front when everything the exam needs is there", () => {
  assert.equal(awayReason(here, all), null);
});

test("each way of leaving is named, hidden first", () => {
  assert.equal(awayReason({ ...here, visible: false, fullscreen: false }, all), "hidden");
  assert.equal(awayReason({ ...here, fullscreen: false }, all), "fullscreen");
  assert.equal(awayReason({ ...here, focused: false }, all), "focus");
  assert.equal(awayReason({ ...here, screen: false, fullscreen: false }, all), "screen_share");
  assert.equal(awayReason({ ...here, camera: false }, all), "camera");
  assert.equal(awayReason({ ...here, microphone: false }, all), "microphone");
});

test("what the exam does not use is never a reason", () => {
  const none: Needs = { fullscreen: false, screen: false, camera: false, microphone: false };
  assert.equal(awayReason({ ...here, fullscreen: false, screen: false, camera: false, microphone: false }, none), null);
  // Focus and visibility always count.
  assert.equal(awayReason({ ...here, focused: false }, none), "focus");
});

test("seconds left round up and never go below zero", () => {
  assert.equal(secondsLeft(10_000, 0), 10);
  assert.equal(secondsLeft(10_000, 100), 10);
  assert.equal(secondsLeft(10_000, 9_001), 1);
  assert.equal(secondsLeft(10_000, 10_000), 0);
  assert.equal(secondsLeft(10_000, 20_000), 0);
});

test("the live room switches on screen sharing, the return rule switches on full screen", () => {
  const off = { ...DEFAULT_SAFEGUARDS, fullscreen: false, screen_share: false };
  assert.equal(switchSafeguard(off, "group_room", true).screen_share, true);
  assert.equal(switchSafeguard(off, "exit_rule", true).fullscreen, true);
  const on = { ...DEFAULT_SAFEGUARDS, group_room: true, screen_share: true, exit_rule: true, fullscreen: true };
  assert.equal(switchSafeguard(on, "screen_share", false).group_room, false);
  assert.equal(switchSafeguard(on, "fullscreen", false).exit_rule, false);
  // Other switches are left alone.
  assert.deepEqual(switchSafeguard(on, "copy_block", false), { ...on, copy_block: false });
});

type Row = Parameters<typeof roomTiles>[0][number];
const row = (name: string, state: string, chip = "active", code = "AAAA"): Row =>
  ({ session_id: name, candidate_name: name, state, chip, code }) as unknown as Row;

test("room tiles: everyone running or still connected, in a stable order by name", () => {
  const rows = [row("Zoe", "active", "away"), row("Ann", "active"), row("Bob", "completed"), row("Cy", "invited"), row("Dee", "terminated")];
  const tiles = roomTiles(rows, new Set(["Bob", "Ann"]));
  assert.deepEqual(tiles.map((t) => t.row.candidate_name), ["Ann", "Bob", "Zoe"]);
  assert.deepEqual(tiles.map((t) => t.inRoom), [true, true, false]);
});
