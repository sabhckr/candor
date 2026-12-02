"use client";

import { useMemo, useState, type FormEvent } from "react";
import { Button, cx, ErrorText } from "@/components/ui";
import type { Category, Observation } from "@/lib/live/protocol";
import { clock } from "@/lib/live/series";
import { Confidence, PROVENANCE, ProvenanceBadge, type ObsProvenance } from "./badges";

const KINDS: ObsProvenance[] = ["detected", "ai_description", "needs_verification", "human"];

export function ObservationFeed({
  observations,
  categories,
  onReview,
  onSeek,
  cursor,
  newestFirst = true,
}: {
  observations: Observation[];
  categories: Category[];
  onReview?: (o: Observation, status: "noted" | "dismissed" | "unreviewed") => Promise<void>;
  onSeek?: (t: number) => void;
  cursor?: number | null;
  newestFirst?: boolean;
}) {
  const [kinds, setKinds] = useState<Set<ObsProvenance>>(new Set(KINDS));
  const [category, setCategory] = useState("");
  const [hideDismissed, setHideDismissed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const labels = useMemo(() => Object.fromEntries(categories.map((c) => [c.key, c.label])), [categories]);

  const shown = useMemo(() => {
    const list = observations.filter(
      (o) => kinds.has(o.provenance) && (!category || o.category_key === category) && !(hideDismissed && o.review_status === "dismissed"),
    );
    list.sort((a, b) => (newestFirst ? b.t_ms - a.t_ms : a.t_ms - b.t_ms));
    return list;
  }, [observations, kinds, category, hideDismissed, newestFirst]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const o of observations) c[o.provenance] = (c[o.provenance] ?? 0) + 1;
    return c;
  }, [observations]);

  function toggle(k: ObsProvenance) {
    setKinds((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  }

  async function review(o: Observation, status: "noted" | "dismissed" | "unreviewed") {
    if (!onReview) return;
    setBusy(o.id);
    try {
      await onReview(o, status);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Show observations by source">
        {KINDS.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={kinds.has(k)}
            onClick={() => toggle(k)}
            className={cx("rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium", kinds.has(k) ? cx(PROVENANCE[k].cls, "border-transparent") : "border-line text-muted line-through")}
          >
            {PROVENANCE[k].glyph} {PROVENANCE[k].label} ({counts[k] ?? 0})
          </button>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-1.5">
          Category
          <select className="field !w-auto !py-0.5 text-xs" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All</option>
            {categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={hideDismissed} onChange={(e) => setHideDismissed(e.target.checked)} className="accent-[var(--color-accent)]" />
          Hide dismissed
        </label>
      </div>

      <ol className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" aria-live="polite" aria-relevant="additions">
        {shown.length === 0 && <li className="text-sm text-muted">No observations{observations.length ? " match these filters" : " yet"}.</li>}
        {shown.map((o) => {
          const near = cursor != null && Math.abs(cursor - o.t_ms) < 2000;
          return (
            <li key={o.id} className={cx("rounded-lg border p-2.5 text-sm", near ? "border-accent bg-accent-soft/40" : "border-line bg-surface", o.review_status === "dismissed" && "opacity-55")}>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onSeek?.(o.t_ms)}
                  disabled={!onSeek}
                  className="font-mono text-xs text-muted tabular-nums enabled:hover:text-accent enabled:hover:underline"
                  title={onSeek ? "Jump to this moment" : undefined}
                >
                  {clock(o.t_ms)}{o.end_ms !== null ? `–${clock(o.end_ms)}` : ""}
                </button>
                <ProvenanceBadge kind={o.provenance} />
                <span className="text-[0.6875rem] text-muted">{labels[o.category_key] ?? o.category_key}</span>
              </div>
              <p className="mt-1 font-medium leading-snug">{o.title}</p>
              {o.detail && <p className="mt-0.5 text-xs leading-relaxed text-ink-2">{o.detail}</p>}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                {o.provenance !== "human" && <Confidence value={o.confidence} />}
                {o.review_status !== "unreviewed" && (
                  <span className="text-[0.6875rem] text-muted">{o.review_status === "noted" ? "Noted by reviewer" : "Dismissed by reviewer"}</span>
                )}
                {onReview && o.provenance !== "human" && (
                  <span className="ml-auto flex gap-1">
                    {o.review_status === "unreviewed" ? (
                      <>
                        <button type="button" disabled={busy === o.id} onClick={() => void review(o, "noted")} className="rounded border border-line px-1.5 py-px text-[0.6875rem] hover:bg-sunken">Noted</button>
                        <button type="button" disabled={busy === o.id} onClick={() => void review(o, "dismissed")} className="rounded border border-line px-1.5 py-px text-[0.6875rem] hover:bg-sunken">Dismiss</button>
                      </>
                    ) : (
                      <button type="button" disabled={busy === o.id} onClick={() => void review(o, "unreviewed")} className="rounded px-1.5 py-px text-[0.6875rem] text-muted hover:bg-sunken">Undo</button>
                    )}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Interviewer notes, optionally starting from a quick tag. Stamped with the session clock
 * at the moment the note was started, so it lines up with the video. */
export function NoteComposer({ categories, now, onSubmit }: { categories: Category[]; now: () => number; onSubmit: (n: { t_ms: number; category_key: string; title: string; detail: string }) => Promise<void> }) {
  const [category, setCategory] = useState("note");
  const [text, setText] = useState("");
  const [stamp, setStamp] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tags = categories.filter((c) => c.quick_tag);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const label = categories.find((c) => c.key === category)?.label ?? "Note";
    const title = text.trim() || label;
    setBusy(true);
    setError("");
    try {
      await onSubmit({ t_ms: stamp ?? now(), category_key: category, title: title.slice(0, 200), detail: text.length > 200 ? text : "" });
      setText("");
      setStamp(null);
      setCategory("note");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the note");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      {tags.length > 0 && (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Quick tags">
          {tags.map((c) => (
            <button
              key={c.key}
              type="button"
              aria-pressed={category === c.key}
              onClick={() => {
                setCategory(c.key);
                setStamp((s) => s ?? now());
              }}
              className={cx("rounded-full border px-2 py-0.5 text-[0.6875rem]", category === c.key ? "border-human bg-human-soft text-human" : "border-line text-ink-2 hover:bg-sunken")}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <label className="sr-only" htmlFor="note">Your note</label>
        <input
          id="note"
          className="field flex-1 text-sm"
          placeholder="Note what you observed…"
          maxLength={4000}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (stamp === null && e.target.value) setStamp(now());
          }}
        />
        <Button type="submit" busy={busy} disabled={!text.trim() && category === "note"}>Add</Button>
      </div>
      {stamp !== null && <p className="text-[0.6875rem] text-muted">Will be stamped at {clock(stamp)}</p>}
      <p className="text-[0.6875rem] text-muted">Describe what happened, not what you think it means. Words that judge character or honesty are refused.</p>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}
