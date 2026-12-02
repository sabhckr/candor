import assert from "node:assert/strict";
import { test } from "node:test";
import { OverlayBuffer } from "../../src/lib/live/overlay-buffer.ts";
import type { Overlay } from "../../src/lib/live/protocol.ts";
import { answerLatencies, median, type TurnLike } from "../../src/lib/live/turns.ts";

const turn = (t: number, speaker: "candidate" | "staff", speaking: boolean): TurnLike => ({ t, d: { speaker, speaking } });

test("latency is measured from the end of an interviewer's turn to the candidate's start", () => {
  const out = answerLatencies([
    turn(0, "staff", true),
    turn(4000, "staff", false),
    turn(5200, "candidate", true),
    turn(20000, "candidate", false),
    // A short "mm-hm" is not a question.
    turn(21000, "staff", true),
    turn(21300, "staff", false),
    turn(21900, "candidate", true),
    turn(30000, "candidate", false),
  ]);
  assert.deepEqual(out, [{ promptEnd: 4000, responseStart: 5200, ms: 1200, overlap: false }]);
});

test("starting before the interviewer finished is an overlap, not a negative latency", () => {
  const out = answerLatencies([turn(0, "staff", true), turn(2500, "candidate", true), turn(3000, "staff", false)]);
  assert.equal(out.length, 1);
  assert.equal(out[0].overlap, true);
  assert.equal(out[0].ms, 0);
});

test("each question is paired with one answer, and long gaps are not paired", () => {
  const out = answerLatencies([
    turn(0, "staff", true),
    turn(2000, "staff", false),
    turn(40000, "candidate", true),
  ]);
  assert.equal(out.length, 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([]), null);
});

const frame = (n: number): Overlay => ({
  eyes_state: "ok", left_eye: null, right_eye: null, face_box: [n, 0, 1, 1], hands: [], pose: [], gaze_confidence: 0,
});

test("overlay frames are matched to the video's delay and dropped when stale", () => {
  const b = new OverlayBuffer();
  for (let t = 0; t <= 1000; t += 100) b.push(t, frame(t / 1000));
  b.videoDelayMs = 300;
  const hit = b.at(1000);
  assert.ok(hit);
  assert.equal(hit.t, 700);
  assert.equal(b.at(3000), null); // nothing measured near the video now on screen
  b.push(50, frame(0.05)); // late arrival is slotted in order
  assert.equal(b.at(350)?.t, 50);
});
