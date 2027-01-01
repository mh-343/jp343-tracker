// jp343 seasons start every second month at 00:00 UTC.
// Sessions are only cut from 2027 on, older ones stay as they are.
const FIRST_CUT = Date.UTC(2027, 0, 1);

// latest season start in (from, to], in ms
export function seasonStartBetween(from: number, to: number): number | null {
  const d = new Date(to);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (d.getUTCMonth() % 2), 1);
  return start >= FIRST_CUT && from < start && to >= start ? start : null;
}

export function sameSeason(a: number, b: number): boolean {
  return seasonStartBetween(Math.min(a, b), Math.max(a, b)) === null;
}
