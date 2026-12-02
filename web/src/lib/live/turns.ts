/** Turn-taking timing from voice-activity events: how long after an interviewer stops
 * speaking the candidate starts. A measurement of timing only; it says nothing about the
 * answer or the person (thinking time, connection delay and audio settings all affect it).
 * Pure so it can be unit-tested. */

export interface TurnLike {
  t: number;
  d: { speaker: "candidate" | "staff"; speaking: boolean };
}

export interface Latency {
  /** When the interviewer stopped speaking (session ms). */
  promptEnd: number;
  /** When the candidate started (session ms). */
  responseStart: number;
  /** responseStart - promptEnd; 0 when the candidate started before the interviewer stopped. */
  ms: number;
  overlap: boolean;
}

/** An interviewer turn shorter than this (a "mm-hm") isn't treated as a question. */
export const MIN_PROMPT_MS = 800;
/** Longer gaps aren't paired: the conversation has moved on. */
export const MAX_GAP_MS = 30_000;

export function answerLatencies(turns: TurnLike[]): Latency[] {
  const out: Latency[] = [];
  const sorted = [...turns].sort((a, b) => a.t - b.t);
  let staffSince: number | null = null; // interviewer speaking since
  let promptEnd: number | null = null; // last qualifying interviewer turn end, unanswered
  let candidateSpeaking = false;
  for (const { t, d } of sorted) {
    if (d.speaker === "staff") {
      if (d.speaking && staffSince === null) staffSince = t;
      else if (!d.speaking && staffSince !== null) {
        if (t - staffSince >= MIN_PROMPT_MS && !candidateSpeaking) promptEnd = t;
        staffSince = null;
      }
      continue;
    }
    if (d.speaking && !candidateSpeaking) {
      candidateSpeaking = true;
      if (staffSince !== null && t - staffSince >= MIN_PROMPT_MS) {
        out.push({ promptEnd: t, responseStart: t, ms: 0, overlap: true });
      } else if (promptEnd !== null && t - promptEnd <= MAX_GAP_MS) {
        out.push({ promptEnd, responseStart: t, ms: t - promptEnd, overlap: false });
      }
      promptEnd = null;
    } else if (!d.speaking) {
      candidateSpeaking = false;
    }
  }
  return out;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
