/**
 * Money is integer cents everywhere inside settle. Amounts arrive as decimal
 * strings (API payloads, CSV exports, bank statements) and are parsed exactly,
 * never through a float.
 */

export type Cents = number;

const DECIMAL = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/;
/** Thousands separators only where they belong: 1,234,567.89 */
const GROUPED = /^[+-]?\(?\$?\d{1,3}(,\d{3})+(\.\d{1,2})?\)?$/;

/**
 * "1234.5", "-12.00", "1,234.56", "(12.00)", "$1,234.56" -> cents.
 * Anything else (three decimals, letters, empty) throws, naming the value.
 */
export function toCents(text: string | number, what = 'amount'): Cents {
  if (typeof text === 'number') {
    if (!Number.isInteger(text)) throw new Error(`${what}: ${text} is a float; pass amounts as decimal strings`);
    return text * 100;
  }
  const raw = text.trim();
  if (raw.includes(',') && !GROUPED.test(raw)) throw new Error(`${what}: '${text}' is not an amount like 1,234.56`);
  let s = raw.replaceAll(',', '').replace('$', '');
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  const m = DECIMAL.exec(s);
  if (!m) throw new Error(`${what}: '${text}' is not an amount like 1234.56`);
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new Error(`${what}: '${text}' is too large`);
  return ((m[1] === '-') !== negative ? -cents : cents) || 0; // no -0
}

/** cents -> "1234.56" / "-12.00", for files. */
export function toDecimal(cents: Cents): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** cents -> "$1,234.56" / "-$12.00", for people. */
export function formatUsd(cents: Cents): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
}

export const sum = (xs: Iterable<Cents>): Cents => {
  let t = 0;
  for (const x of xs) t += x;
  return t;
};

/**
 * a * b / c rounded to the nearest cent, halves up (toward +infinity, as
 * Math.round does), in exact integer arithmetic. The tie-out's SQL uses the
 * same formula, so the two agree to the cent.
 */
export function mulDiv(a: Cents, b: Cents, c: Cents): Cents {
  if (c <= 0) throw new Error(`mulDiv: divisor must be positive (got ${c})`);
  const n = 2n * BigInt(a) * BigInt(b) + BigInt(c);
  const d = 2n * BigInt(c);
  const q = n / d; // BigInt division truncates toward zero; step down for a negative remainder to get the floor
  return Number(n % d < 0n ? q - 1n : q);
}
