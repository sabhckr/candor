import assert from "node:assert/strict";
import { test } from "node:test";
import { SaveQueue, Typing, countWords, type AnswerSave } from "../../src/lib/exam/autosave.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const after = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a written answer is sent as text, with no chosen option", async () => {
  const sent: AnswerSave[] = [];
  const q = new SaveQueue(async (s) => (sent.push(s), "ok"));
  q.setText(2, "The query and the data are sent apart.");
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].position, 2);
  assert.equal(sent[0].text, "The query and the data are sent apart.");
  assert.equal(sent[0].option, null);
  assert.equal(q.state(2), "saved");
});

test("clearing a written answer sends null, not an empty string", async () => {
  const sent: AnswerSave[] = [];
  const q = new SaveQueue(async (s) => (sent.push(s), "ok"));
  q.setText(0, null);
  await tick();
  assert.equal(sent[0].text, null);
});

test("a newer version of the same answer replaces one still waiting", async () => {
  const sent: AnswerSave[] = [];
  let allow = false;
  const q = new SaveQueue(async (s) => {
    if (!allow) return "retry";
    sent.push(s);
    return "ok";
  });
  q.setText(1, "first");
  await tick();
  q.setText(1, "second");
  q.setText(1, "third");
  assert.equal(q.pending, 1, "one save per question, not one per keystroke");
  allow = true;
  q.retryNow();
  await q.drain(1000);
  assert.deepEqual(sent.map((s) => s.text), ["third"]);
});

test("a written answer and a chosen option queue separately per question", async () => {
  const sent: AnswerSave[] = [];
  const q = new SaveQueue(async (s) => (sent.push(s), "ok"));
  q.set(0, 2);
  q.setText(1, "an answer");
  await q.drain(1000);
  assert.deepEqual(
    sent.map((s) => [s.position, s.option, s.text ?? null]),
    [[0, 2, null], [1, null, "an answer"]],
  );
});

test("typing is held once and sent after the pause, not per keystroke", async () => {
  const runs: string[] = [];
  const typing = new Typing(20);
  for (const text of ["a", "ab", "abc"]) typing.push(() => runs.push(text));
  assert.deepEqual(runs, [], "nothing goes out while the candidate is still typing");
  assert.equal(typing.waiting, true);
  await after(40);
  assert.deepEqual(runs, ["abc"], "only the latest version is sent");
  assert.equal(typing.waiting, false);
});

test("flushing sends what is held at once, and only once", async () => {
  const runs: string[] = [];
  const typing = new Typing(10_000);
  typing.push(() => runs.push("held"));
  typing.flush();
  assert.deepEqual(runs, ["held"]);
  typing.flush();
  assert.deepEqual(runs, ["held"], "a second flush with nothing held does nothing");
  await after(20);
  assert.deepEqual(runs, ["held"], "the cancelled timer never fires");
});

test("disposing drops what was held without sending it", async () => {
  const runs: string[] = [];
  const typing = new Typing(10);
  typing.push(() => runs.push("dropped"));
  typing.dispose();
  await after(30);
  assert.deepEqual(runs, []);
});

test("words are counted the way the server counts them", () => {
  assert.equal(countWords(""), 0);
  assert.equal(countWords("   "), 0);
  assert.equal(countWords("one"), 1);
  assert.equal(countWords("  two   words  "), 2);
  assert.equal(countWords("line one\nline two"), 4);
  assert.equal(countWords("hyphenated-word counts once"), 3);
});
