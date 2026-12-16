import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SAFEGUARDS, fixedTotal, perTopicTotal, shortTopics, toExamIn, type ExamDraft } from "../../src/lib/exams.ts";

const bank = [
  { topic: "PHP", marks: 1 },
  { topic: "PHP", marks: 1 },
  { topic: "Databases", marks: 2 },
  { topic: "Databases", marks: 2 },
  { topic: "Laravel", marks: 1 },
  { topic: "Laravel", marks: 3 },
];

const draft: ExamDraft = {
  title: "Backend Developer test",
  job_id: "job-1",
  duration_minutes: 40,
  opens_at: "",
  closes_at: "",
  pass_mark_percent: 60,
  uniform_marks: false,
  marks_per_question: 2,
  minus_marks: false,
  negative_marks: 0.25,
  selection: "fixed",
  question_ids: ["a", "b"],
  per_topic: { PHP: 2, Laravel: 0 },
  shuffle_questions: true,
  shuffle_options: true,
  safeguards: DEFAULT_SAFEGUARDS,
};

test("fixed total uses each question's marks unless a uniform mark is set", () => {
  assert.equal(fixedTotal(bank, null), 10);
  assert.equal(fixedTotal(bank, 2), 12);
  assert.equal(fixedTotal([], null), 0);
});

test("per-topic total is known only when sessions cannot differ", () => {
  assert.equal(perTopicTotal(bank, { PHP: 2, Databases: 1 }, null), 4);
  assert.equal(perTopicTotal(bank, { Laravel: 1 }, null), null);
  assert.equal(perTopicTotal(bank, { Laravel: 1, PHP: 1 }, 5), 10);
  assert.equal(perTopicTotal(bank, { Missing: 1 }, null), null);
});

test("topics with too few questions are named", () => {
  assert.deepEqual(shortTopics(bank, { PHP: 2, Databases: 3, Go: 1 }), ["Databases", "Go"]);
});

test("a draft sends switched-off parts as off", () => {
  const body = toExamIn(draft);
  assert.equal(body.marks_per_question, null);
  assert.equal(body.negative_marks, 0);
  assert.deepEqual(body.question_ids, ["a", "b"]);
  assert.deepEqual(body.per_topic, {});
  assert.equal(body.opens_at, null);
});

test("per-topic drafts drop the question list and empty topics", () => {
  const body = toExamIn({ ...draft, selection: "per_topic", uniform_marks: true, minus_marks: true });
  assert.deepEqual(body.question_ids, []);
  assert.deepEqual(body.per_topic, { PHP: 2 });
  assert.equal(body.marks_per_question, 2);
  assert.equal(body.negative_marks, 0.25);
});

test("helper apps are cleared when the helper is off", () => {
  const body = toExamIn({ ...draft, safeguards: { ...DEFAULT_SAFEGUARDS, helper: false, helper_apps: ["anydesk"] } });
  assert.deepEqual(body.safeguards?.helper_apps, []);
});

test("defaults collect nothing by camera or helper", () => {
  assert.equal(DEFAULT_SAFEGUARDS.camera_evidence, "none");
  assert.equal(DEFAULT_SAFEGUARDS.helper, false);
  assert.equal(DEFAULT_SAFEGUARDS.screen_share, false);
  assert.equal(DEFAULT_SAFEGUARDS.identity, false);
});
