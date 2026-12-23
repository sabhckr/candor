/** The examiners' list of warnings, built from the live board's rows. No network, no DOM. */

import type { SittingRow } from "@/lib/api";

export interface Alert {
  id: number;
  session_id: string;
  name: string;
  type: string;
  label: string;
  at: string;
}

const KEEP = 100;
/** Out of view, out of the exam, or gone; the rest are reminders to stay focused. */
export const isStrict = (a: Pick<Alert, "type">) => a.type !== "warning_focus";

/** Each row carries its latest few warnings; together with the ones already listed they make
 * the full list since the page was opened, newest first, each once. */
export function mergeAlerts(prev: Alert[], rows: Pick<SittingRow, "session_id" | "candidate_name" | "alerts">[]): Alert[] {
  const all = new Map(prev.map((a) => [a.id, a]));
  for (const r of rows) {
    for (const e of r.alerts ?? []) {
      all.set(e.id, { id: e.id, session_id: r.session_id, name: r.candidate_name, type: e.type, label: e.label, at: e.at });
    }
  }
  return [...all.values()].sort((a, b) => b.id - a.id).slice(0, KEEP);
}
