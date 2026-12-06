/**
 * Calendar dates as 'YYYY-MM-DD' strings, and US banking days.
 *
 * Bank deposits land on days the Federal Reserve's ACH network runs: weekdays
 * that aren't Federal Reserve holidays. The Fed's rule differs from the usual
 * "observed" rule in one way: a holiday on a Sunday is observed on Monday, but
 * one on a Saturday is not moved to Friday (the Fed is open that Friday).
 */

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: string): boolean {
  if (!ISO.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const toDate = (s: string) => new Date(`${s}T00:00:00Z`);
const fromDate = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(date: string, n: number): string {
  const d = toDate(date);
  d.setUTCDate(d.getUTCDate() + n);
  return fromDate(d);
}

/** 0 = Sunday ... 6 = Saturday. */
export const weekday = (date: string): number => toDate(date).getUTCDay();

/** Whole days from a to b (b - a). */
export const daysBetween = (a: string, b: string): number => Math.round((toDate(b).getTime() - toDate(a).getTime()) / 86_400_000);

function nthWeekday(year: number, month: number, dow: number, n: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (dow - first.getUTCDay() + 7) % 7;
  return fromDate(new Date(Date.UTC(year, month - 1, 1 + offset + 7 * (n - 1))));
}

function lastWeekday(year: number, month: number, dow: number): string {
  const last = new Date(Date.UTC(year, month, 0));
  const offset = (last.getUTCDay() - dow + 7) % 7;
  return fromDate(new Date(Date.UTC(year, month - 1, last.getUTCDate() - offset)));
}

const holidayCache = new Map<number, Set<string>>();

/** Federal Reserve holidays for a year, as observed by the Fed (Sunday -> Monday; Saturday not moved). */
export function fedHolidays(year: number): Set<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;
  const fixed = (m: number, d: number) => {
    const s = fromDate(new Date(Date.UTC(year, m - 1, d)));
    return weekday(s) === 0 ? addDays(s, 1) : s;
  };
  const days = new Set([
    fixed(1, 1), // New Year's Day
    nthWeekday(year, 1, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(year, 2, 1, 3), // Washington's Birthday
    lastWeekday(year, 5, 1), // Memorial Day
    fixed(6, 19), // Juneteenth
    fixed(7, 4), // Independence Day
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 10, 1, 2), // Columbus Day
    fixed(11, 11), // Veterans Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving
    fixed(12, 25), // Christmas
  ]);
  holidayCache.set(year, days);
  return days;
}

export function isBusinessDay(date: string): boolean {
  const dow = weekday(date);
  return dow !== 0 && dow !== 6 && !fedHolidays(Number(date.slice(0, 4))).has(date);
}

/** The n-th business day after `date` (n > 0), or before it (n < 0). n = 0 rolls forward to a business day. */
export function addBusinessDays(date: string, n: number): string {
  let d = date;
  if (n === 0) {
    while (!isBusinessDay(d)) d = addDays(d, 1);
    return d;
  }
  const step = n > 0 ? 1 : -1;
  for (let left = Math.abs(n); left > 0; ) {
    d = addDays(d, step);
    if (isBusinessDay(d)) left--;
  }
  return d;
}

/**
 * Business days from a to b: how many business days you step over to get from
 * a to b. Same day = 0; Friday -> Monday = 1; signed.
 */
export function businessDaysBetween(a: string, b: string): number {
  if (a === b) return 0;
  const [lo, hi, sign] = a < b ? [a, b, 1] : [b, a, -1];
  let n = 0;
  for (let d = addDays(lo, 1); d <= hi; d = addDays(d, 1)) if (isBusinessDay(d)) n++;
  return n * sign;
}

/** A month 'YYYY-MM' as [first day, first day of the next month). */
export function monthRange(period: string): { start: string; end: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error(`'${period}' is not a month like 2026-11`);
  const [y, m] = period.split('-').map(Number) as [number, number];
  return { start: `${period}-01`, end: fromDate(new Date(Date.UTC(y, m, 1))) };
}

export const lastDayOf = (period: string): string => addDays(monthRange(period).end, -1);

/** '2026-11-03' -> '11/03/2026'. */
export const usDate = (date: string): string => `${date.slice(5, 7)}/${date.slice(8, 10)}/${date.slice(0, 4)}`;

/** '2026-11-03' -> '03/11/2026'. */
export const dayFirstDate = (date: string): string => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

/** A UTC timestamp as the calendar date in a timezone. */
export function localDate(utc: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(utc));
}
