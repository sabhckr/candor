/** Time-series helpers shared by the live room and replay. Times are session-clock ms. */

export interface Timed<T> {
  t: number;
  d: T;
}

/** Index of the last item with t <= at, or -1. Items must be sorted by t. */
export function indexAt<T>(arr: Timed<T>[], at: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].t <= at) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export function latestAt<T>(arr: Timed<T>[], at: number): Timed<T> | null {
  const i = indexAt(arr, at);
  return i >= 0 ? arr[i] : null;
}

/** Items with at - ms < t <= at. */
export function windowOf<T>(arr: Timed<T>[], at: number, ms: number): Timed<T>[] {
  const end = indexAt(arr, at);
  if (end < 0) return [];
  let start = end;
  while (start > 0 && arr[start - 1].t > at - ms) start -= 1;
  return arr.slice(start, end + 1);
}

/** Insert keeping order (samples nearly always arrive in order, so this is O(1) usually). */
export function insertSorted<T>(arr: Timed<T>[], item: Timed<T>, max = Infinity): Timed<T>[] {
  const next = arr.length >= max ? arr.slice(arr.length - max + 1) : arr.slice();
  let i = next.length;
  while (i > 0 && next[i - 1].t > item.t) i -= 1;
  next.splice(i, 0, item);
  return next;
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}
