/**
 * Money is integer cents everywhere inside settle. Amounts arrive as decimal
 * strings (API payloads, CSV exports, bank statements) and are parsed exactly,
 * never through a float.
 */

export type Cents = number;

const DECIMAL = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * "1234.5", "-12.00", "1,234.56", "(12.00)", "$1,234.56" -> cents.
 * Anything else (three decimals, letters, empty) throws, naming the value.
 */
export function toCents(text: string | number, what = 'amount'): Cents {
  if (typeof text === 'number') {
    if (!Number.isInteger(text)) throw new Error(`${what}: ${text} is a float; pass amounts as decimal strings`);
    return text * 100;
  }
  let s = text.trim().replaceAll(',', '').replace('$', '');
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
 * Splits `total` cents in proportion to `weights`, so the parts add up to
 * `total` exactly (largest remainder; ties go to the earlier part).
 */
export function allocate(total: Cents, weights: number[]): Cents[] {
  const w = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) throw new Error('allocate: no weights');
  if (w === 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const exact = weights.map((x) => (abs * x) / w);
  const parts = exact.map(Math.floor);
  let left = abs - parts.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    parts[i]!++;
    left--;
  }
  return parts.map((p) => (sign < 0 && p ? -p : p));
}

/**
 * a * b / c rounded to the nearest cent, halves up, in exact integer arithmetic
 * (no float ratio in between). The tie-out's SQL uses the same formula, so the
 * two agree to the cent.
 */
export function mulDiv(a: Cents, b: Cents, c: Cents): Cents {
  if (c <= 0) throw new Error(`mulDiv: divisor must be positive (got ${c})`);
  const n = 2 * a * b + c;
  if (!Number.isSafeInteger(n)) throw new Error('mulDiv: amounts too large');
  return Math.floor(n / (2 * c));
}
