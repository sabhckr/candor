/** Exam authoring helpers shared by the exam form and its tests. No network, no DOM. */

import type { ExamIn, Question, Safeguards } from "./api";

export const DEFAULT_SAFEGUARDS: Safeguards = {
  fullscreen: true,
  screen_share: false,
  copy_block: true,
  watermark: true,
  helper: false,
  helper_apps: [],
  camera_evidence: "none",
  snapshot_interval_s: 120,
  identity: false,
  email_approval: true,
  group_room: false,
  exit_rule: false,
  look_away: false,
};

type Switch = Exclude<
  keyof Safeguards,
  "helper_apps" | "camera_evidence" | "snapshot_interval_s"
>;

/** The on/off safeguards, in the order the candidate's agreement lists them. The help text
 * states what each one cannot do, because the candidate uses their own computer. */
export const SAFEGUARD_SWITCHES: { key: Switch; label: string; help: string }[] = [
  {
    key: "email_approval",
    label: "Email approval",
    help: "The candidate confirms from a one-time link sent to their registered email before the exam unlocks. Candor never asks for an email password.",
  },
  {
    key: "identity",
    label: "Identity photo",
    help: "One photo of the candidate holding photo ID, compared by a person. There is no automatic face matching.",
  },
  {
    key: "fullscreen",
    label: "Full screen required",
    help: "Leaving full screen, a hidden tab and lost focus are recorded with how long each lasted. It does not lock the computer.",
  },
  {
    key: "screen_share",
    label: "Share whole screen",
    help: "Through the browser's own permission window. Live only, never recorded. The exam pauses if sharing stops.",
  },
  {
    key: "group_room",
    label: "Live exam room",
    help: "Every candidate's camera, microphone and screen go live to examiners, like a video call: see all at once, open one to see and hear them. Candidates cannot see each other. Not recorded, unless you choose Video recording below. Needs a media server.",
  },
  {
    key: "look_away",
    label: "Warn when out of view, looking away or talking",
    help: "Out of the camera's view or away from the exam: a strict warning over the page within 5 seconds. Looking away for long or talking: a reminder at the top. You are alerted each time and the report marks the times. It is approximate, cannot see a phone, does not judge expressions, and is never proof. Uses the live exam room.",
  },
  {
    key: "exit_rule",
    label: "10-second return rule",
    help: "Leaving full screen, hiding the exam or stopping a shared screen, camera or microphone hides the questions and starts a 10-second countdown. Not back in time: the sitting ends, answers kept, and you decide on a re-sit.",
  },
  {
    key: "copy_block",
    label: "Block copy, paste and right-click",
    help: "Inside the exam page only, with each attempt counted. The computer's own clipboard and screenshots cannot be controlled.",
  },
  {
    key: "watermark",
    label: "Watermark questions",
    help: "The candidate's name and a session code, faintly over each question, so a photo or screenshot can be traced.",
  },
  {
    key: "helper",
    label: "Desktop app-check helper",
    help: "Optional program the candidate runs. It reports only apps on the published list, never other programs or files.",
  },
];

/** Switch one safeguard and keep the others consistent: the live room shares the screen, the
 * looking-away notes use its camera, and the return rule needs full screen. Turning a needed one off turns off what needs it. */
export function switchSafeguard(sg: Safeguards, key: Switch, on: boolean): Safeguards {
  const next: Safeguards = { ...sg, [key]: on };
  if (key === "look_away" && on) next.group_room = true;
  if (next.group_room && (key === "group_room" || key === "look_away")) next.screen_share = true;
  if (key === "screen_share" && !on) next.group_room = false;
  if (!next.group_room) {
    next.look_away = false;
    if (next.camera_evidence === "video") next.camera_evidence = "none";
  }
  if (key === "exit_rule" && on) next.fullscreen = true;
  if (key === "fullscreen" && !on) next.exit_rule = false;
  return next;
}

/** Choose what is kept from the camera. The recording uses the live room's camera and
 * microphone, so it switches the room (and the screen sharing the room needs) on. */
export function chooseEvidence(sg: Safeguards, kind: Safeguards["camera_evidence"]): Safeguards {
  const next: Safeguards = { ...sg, camera_evidence: kind };
  return kind === "video" ? { ...next, group_room: true, screen_share: true } : next;
}

export const CAMERA_EVIDENCE: { key: Safeguards["camera_evidence"]; label: string; help: string }[] = [
  { key: "none", label: "No camera evidence", help: "Only the activity record: answers, timing, page exits." },
  { key: "snapshots", label: "Snapshots", help: "A still photo at a set interval, deleted automatically after 7 days. Shows moments, not what happened between them." },
  { key: "video", label: "Video recording", help: "Camera and microphone for the whole exam, encrypted, deleted after 30 days. The report marks when the candidate was out of view or left. About 0.15 GB an hour for each candidate. Switches the live exam room on." },
];

export const SNAPSHOT_INTERVALS: Safeguards["snapshot_interval_s"][] = [60, 120, 300];

/** Total marks of a fixed question list, or of N questions at a uniform mark. */
export function fixedTotal(questions: Pick<Question, "marks">[], marksPerQuestion: number | null): number {
  if (marksPerQuestion !== null) return questions.length * marksPerQuestion;
  return questions.reduce((sum, q) => sum + q.marks, 0);
}

/** Total for per-topic selection: known only with a uniform mark, or when every question
 * in each chosen topic is worth the same. Otherwise two candidates can differ: null. */
export function perTopicTotal(
  bank: Pick<Question, "topic" | "marks">[],
  perTopic: Record<string, number>,
  marksPerQuestion: number | null,
): number | null {
  const count = Object.values(perTopic).reduce((a, b) => a + b, 0);
  if (marksPerQuestion !== null) return count * marksPerQuestion;
  let total = 0;
  for (const [topic, wanted] of Object.entries(perTopic)) {
    const marks = new Set(bank.filter((q) => q.topic === topic).map((q) => q.marks));
    if (marks.size !== 1) return null;
    total += wanted * [...marks][0];
  }
  return total;
}

/** Topics where the exam asks for more questions than the bank holds. */
export function shortTopics(bank: Pick<Question, "topic">[], perTopic: Record<string, number>): string[] {
  return Object.entries(perTopic)
    .filter(([topic, wanted]) => bank.filter((q) => q.topic === topic).length < wanted)
    .map(([topic]) => topic);
}

export interface ExamDraft {
  title: string;
  job_id: string;
  duration_minutes: number;
  opens_at: string; // <input type="datetime-local"> value, or ""
  closes_at: string;
  pass_mark_percent: number;
  uniform_marks: boolean;
  marks_per_question: number;
  minus_marks: boolean;
  negative_marks: number;
  selection: "fixed" | "per_topic";
  question_ids: string[];
  per_topic: Record<string, number>;
  shuffle_questions: boolean;
  shuffle_options: boolean;
  safeguards: Safeguards;
}

const iso = (local: string) => (local ? new Date(local).toISOString() : null);

/** The request body for a draft: switched-off parts are sent as off, not as stale values. */
export function toExamIn(d: ExamDraft): ExamIn {
  const fixed = d.selection === "fixed";
  const perTopic = Object.fromEntries(Object.entries(d.per_topic).filter(([, n]) => n > 0));
  return {
    title: d.title,
    job_id: d.job_id,
    duration_minutes: d.duration_minutes,
    opens_at: iso(d.opens_at),
    closes_at: iso(d.closes_at),
    pass_mark_percent: d.pass_mark_percent,
    marks_per_question: d.uniform_marks ? d.marks_per_question : null,
    negative_marks: d.minus_marks ? d.negative_marks : 0,
    selection: d.selection,
    question_ids: fixed ? d.question_ids : [],
    per_topic: fixed ? {} : perTopic,
    shuffle_questions: d.shuffle_questions,
    shuffle_options: d.shuffle_options,
    safeguards: { ...d.safeguards, helper_apps: d.safeguards.helper ? d.safeguards.helper_apps : [] },
  };
}
