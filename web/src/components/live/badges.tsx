import { cx } from "@/components/ui";
import type { Observation } from "@/lib/live/protocol";

export type ObsProvenance = Observation["provenance"];

/** How an observation came about. The distinction is the product's core contract:
 * a measurement, an AI-written description of measurements, a pattern that needs a person
 * to check it, or a note a person wrote. */
export const PROVENANCE: Record<ObsProvenance, { label: string; short: string; cls: string; glyph: string; help: string }> = {
  detected: {
    label: "Detected",
    short: "Detected",
    cls: "bg-measured-soft text-measured",
    glyph: "◆",
    help: "Measured directly from the camera or microphone. Approximate.",
  },
  ai_description: {
    label: "AI description",
    short: "AI",
    cls: "bg-ai-soft text-ai",
    glyph: "◇",
    help: "Written by AI from the measurements and transcript. Check it against the video.",
  },
  needs_verification: {
    label: "Needs human verification",
    short: "Verify",
    cls: "bg-warn-soft text-warn",
    glyph: "?",
    help: "A pattern across several measurements. Not a conclusion: a person must check it.",
  },
  human: {
    label: "Interviewer note",
    short: "Note",
    cls: "bg-human-soft text-human",
    glyph: "●",
    help: "Written by a member of the hiring team.",
  },
};

export function ProvenanceBadge({ kind, compact = false }: { kind: ObsProvenance; compact?: boolean }) {
  const p = PROVENANCE[kind];
  return (
    <span
      title={p.help}
      className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-px text-[0.6875rem] font-semibold uppercase tracking-wide", p.cls)}
    >
      <span aria-hidden="true">{p.glyph}</span>
      {compact ? p.short : p.label}
    </span>
  );
}

/** A confidence value shown as words and a bar, never as a bare number. */
export function Confidence({ value, label = "Confidence" }: { value: number | null | undefined; label?: string }) {
  if (value === null || value === undefined) return <span className="text-xs text-muted">{label}: not given</span>;
  const word = value >= 0.75 ? "high" : value >= 0.45 ? "medium" : "low";
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted" title={`${label}: ${Math.round(value * 100)}%`}>
      {label}: {word}
      <span className="relative h-1.5 w-10 overflow-hidden rounded-full bg-line" aria-hidden="true">
        <span
          className={cx("absolute inset-y-0 left-0 rounded-full", value >= 0.75 ? "bg-ok" : value >= 0.45 ? "bg-measured" : "bg-warn")}
          style={{ width: `${Math.round(value * 100)}%` }}
        />
      </span>
    </span>
  );
}

/** The boundary every interviewer sees while observing. */
export function ApproximateBanner() {
  return (
    <p className="rounded-xl border border-measured/25 bg-measured-soft px-4 py-2.5 text-sm text-ink-2">
      <strong className="font-semibold text-measured">Approximate signals, not evidence.</strong>{" "}
      These measurements describe what the camera and microphone picked up. They say nothing
      about honesty, ability, confidence, nervousness or character, and must never be read
      that way. Look at the video, ask the candidate, and decide for yourself.
    </p>
  );
}
