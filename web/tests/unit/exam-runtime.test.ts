import assert from "node:assert/strict";
import { test } from "node:test";
import { SaveQueue, newEventId, type AnswerSave, type SendResult } from "../../src/lib/exam/autosave.ts";
import { Countdown, crossedMark, formatRemaining, spokenRemaining } from "../../src/lib/exam/clock.ts";
import { EventReporter, type ExamEvent } from "../../src/lib/exam/events.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("event ids are long, random and url-safe", () => {
  const a = newEventId();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, newEventId());
});

test("an answer is sent once and marked saved", async () => {
  const sent: AnswerSave[] = [];
  const q = new SaveQueue(async (s) => (sent.push(s), "ok"));
  q.set(3, 1);
  assert.equal(q.state(3), "saving");
  await tick();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].position, sent[0].option], [3, 1]);
  assert.equal(q.state(3), "saved");
  assert.equal(q.pending, 0);
  assert.notEqual(q.lastSavedAt, null);
});

test("offline saves wait in memory and retry with the same id", async () => {
  const results: SendResult[] = ["retry", "retry", "ok"];
  const ids: string[] = [];
  const q = new SaveQueue(async (s) => (ids.push(s.event_id), results.shift() ?? "ok"), undefined, () => 1);
  q.set(0, 2);
  await tick();
  assert.equal(q.state(0), "waiting");
  assert.equal(q.pending, 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(q.state(0), "saved");
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 1); // the retry is the same save, so the server stores it once
});

test("a newer choice replaces one still waiting, and order is kept", async () => {
  const sent: [number, number | null][] = [];
  let online = false;
  const q = new SaveQueue(async (s) => {
    if (!online) return "retry";
    sent.push([s.position, s.option]);
    return "ok";
  }, undefined, () => 100_000);
  q.set(0, 1);
  await tick();
  q.set(1, 3);
  q.set(0, 2);
  q.set(1, null);
  assert.equal(q.pending, 2);
  online = true;
  q.retryNow();
  await tick();
  await tick();
  assert.deepEqual(sent, [[0, 2], [1, null]]);
  q.dispose();
});

test("when the exam stops accepting answers nothing keeps retrying", async () => {
  let calls = 0;
  const q = new SaveQueue(async () => (calls++, "stop"));
  q.set(0, 1);
  await tick();
  await q.flush();
  assert.equal(calls, 1);
  assert.equal(q.state(0), "waiting");
});

test("a thrown network error counts as a retry", async () => {
  let calls = 0;
  const q = new SaveQueue(async () => {
    if (calls++ === 0) throw new Error("offline");
    return "ok";
  }, undefined, () => 1);
  q.set(0, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 2);
  assert.equal(q.state(), "saved");
});

test("the countdown follows the server and ignores the computer's date", () => {
  let elapsed = 0;
  const c = new Countdown(() => elapsed);
  c.sync({ remaining_ms: 60_000, paused: false });
  elapsed = 10_000;
  assert.equal(c.remainingMs(), 50_000);
  // The server says otherwise: the server wins.
  c.sync({ remaining_ms: 5_000, paused: false });
  assert.equal(c.remainingMs(), 5_000);
  elapsed = 20_000;
  assert.equal(c.remainingMs(), 0);
});

test("a paused clock does not move", () => {
  let elapsed = 0;
  const c = new Countdown(() => elapsed);
  c.sync({ remaining_ms: 90_000, paused: true });
  elapsed = 60_000;
  assert.equal(c.remainingMs(), 90_000);
  assert.equal(c.isPaused, true);
});

test("time is shown as mm:ss and announced at sparse marks", () => {
  assert.equal(formatRemaining(24 * 60_000 + 13_000), "24:13");
  assert.equal(formatRemaining(3_725_000), "1:02:05");
  assert.equal(formatRemaining(-5), "00:00");
  assert.equal(formatRemaining(500), "00:01");
  assert.equal(spokenRemaining(60_000), "1 minute left");
  assert.equal(spokenRemaining(299_000), "5 minutes left");
  assert.equal(crossedMark(301_000, 300_000), 5);
  assert.equal(crossedMark(300_000, 299_000), null);
  assert.equal(crossedMark(700_000, 650_000), null);
});

test("events are batched, retried with the same ids and counted", async () => {
  const batches: ExamEvent[][] = [];
  let online = false;
  const r = new EventReporter(async (b) => {
    batches.push(b);
    return online ? "ok" : "retry";
  });
  r.report("page_hidden");
  r.count("paste_blocked");
  r.count("paste_blocked");
  r.count("paste_blocked");
  await r.flush();
  assert.equal(r.pending, 2);
  online = true;
  await r.flush();
  assert.equal(r.pending, 0);
  assert.deepEqual(batches[0].map((e) => e.event_id), batches[1].map((e) => e.event_id));
  assert.deepEqual(batches[1].map((e) => [e.type, e.details]), [["page_hidden", {}], ["paste_blocked", { count: 3 }]]);
});

test("after the exam ends the reporter sends nothing", async () => {
  let calls = 0;
  const r = new EventReporter(async () => (calls++, "stop"));
  r.report("page_hidden");
  await r.flush();
  r.report("focus_lost");
  r.count("copy_blocked");
  await r.flush();
  assert.equal(calls, 1);
  assert.equal(r.pending, 0);
});

test("drain waits for a save that is still on its way", async () => {
  const sent: AnswerSave[] = [];
  let release: (r: SendResult) => void = () => undefined;
  const q = new SaveQueue((s) => new Promise<SendResult>((r) => { sent.push(s); release = r; }));
  q.set(0, 2); // now in flight
  let done = false;
  const drained = q.drain(5000).then((ok) => { done = true; return ok; });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(done, false, "drain must not resolve while the save is still on its way");
  release("ok");
  assert.equal(await drained, true);
  assert.equal(q.pending, 0);
});

test("drain sends a save that was waiting to retry, without the backoff", async () => {
  const results: SendResult[] = ["retry", "ok"];
  const sent: number[] = [];
  // A long backoff: drain must not wait for it.
  const q = new SaveQueue(async (s) => (sent.push(s.position), results.shift() ?? "ok"), undefined, () => 60_000);
  q.set(3, 1);
  await new Promise((r) => setTimeout(r, 20)); // the first attempt failed; a retry is scheduled
  assert.equal(q.pending, 1);
  const t0 = Date.now();
  assert.equal(await q.drain(5000), true);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(sent, [3, 3]);
  q.dispose();
});

test("drain reports failure when the server keeps being unreachable, and when it refuses", async () => {
  const offline = new SaveQueue(async () => "retry" as SendResult, undefined, () => 60_000);
  offline.set(0, 1);
  assert.equal(await offline.drain(700), false);
  assert.equal(offline.halted, false);
  offline.dispose();
  const refused = new SaveQueue(async () => "stop" as SendResult);
  refused.set(0, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await refused.drain(700), false);
  assert.equal(refused.halted, true);
});
