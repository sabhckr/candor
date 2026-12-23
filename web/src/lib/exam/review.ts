/** Placing the marked periods of an exam on a recording's time bar. No network, no DOM. */

import type { ExamReport } from "@/lib/api";

export type Period = NonNullable<ExamReport["periods"]>[number];
export type Bar = { start: number; end: number };
export type Segment = Period & { left: number; width: number; seekS: number; seconds: number };

/** Periods that fall within the bar, as percentages of it, with the second to jump to: a
 * little before the period, so the reviewer sees it begin. */
export function segments(periods: Period[], bar: Bar): Segment[] {
  const length = bar.end - bar.start;
  if (length <= 0) return [];
  return periods.flatMap((p) => {
    const from = Math.max(bar.start, new Date(p.start).getTime());
    const to = Math.min(bar.end, new Date(p.end).getTime());
    if (to <= from) return [];
    return [{
      ...p,
      left: ((from - bar.start) / length) * 100,
      width: ((to - from) / length) * 100,
      seekS: Math.max(0, (from - bar.start) / 1000 - 2),
      seconds: Math.round((new Date(p.end).getTime() - new Date(p.start).getTime()) / 1000),
    }];
  });
}

/** Whether an event happened during a strong period (out of view or out of the exam for more
 * than five seconds), including the moment it ended. */
export function duringStrong(at: string, periods: Period[]): boolean {
  const t = new Date(at).getTime();
  return periods.some((p) => p.strong && t >= new Date(p.start).getTime() && t <= new Date(p.end).getTime() + 1000);
}
