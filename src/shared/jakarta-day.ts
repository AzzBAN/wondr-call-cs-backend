// "Today" on the dashboard is the Asia/Jakarta calendar day (plan decision 8). Jakarta is UTC+7 all year,
// so a day is a fixed 24 h window and no time-zone database is needed.
const OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of the Jakarta calendar day that contains `at`. */
export function jakartaDayOf(at: Date): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/** The instants a Jakarta day spans, as UTC: `from` inclusive, `to` exclusive. `day` must pass `isCalendarDay`. */
export function jakartaDayRange(day: string): { from: Date; to: Date } {
  const from = new Date(Date.parse(`${day}T00:00:00.000Z`) - OFFSET_MS);
  return { from, to: new Date(from.getTime() + DAY_MS) };
}

/** A real calendar date written `YYYY-MM-DD` (rejects 2027-02-29 and 2026-13-01). */
export function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value);
}

export type CalendarUnit = "day" | "week" | "month";

/** The instant the Jakarta day, week (from Monday) or month containing `at` starts, or the one `back` units before it. */
export function jakartaPeriodStart(unit: CalendarUnit, at: Date, back = 0): Date {
  const local = new Date(at.getTime() + OFFSET_MS);
  const [year, month, date] = [local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()];
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const start =
    unit === "day" ? Date.UTC(year, month, date - back)
    : unit === "week" ? Date.UTC(year, month, date - daysSinceMonday - back * 7)
    : Date.UTC(year, month - back, 1);
  return new Date(start - OFFSET_MS);
}
