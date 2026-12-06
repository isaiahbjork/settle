/**
 * Import files a person uploads by hand. settle never posts to an accounting
 * system; these are its only output toward one.
 *
 * QuickBooks Online: Settings > Import data > Journal entries. One row per line;
 *   rows sharing a Journal No. become one entry. Accounts by full name
 *   ("Parent:Child"). Files are kept under 1,000 rows, QuickBooks' general
 *   import limit, without splitting an entry across files.
 * Xero: Accounting > Manual journals > Import. One row per line; amount is
 *   positive for a debit and negative for a credit; rows sharing a Narration and
 *   Date become one journal. Files are kept under 300 lines, the per-file limit
 *   third-party import guides give, without splitting a journal.
 */
import { createHash } from 'node:crypto';
import type { Books, DateFormat } from '../config.js';
import { dayFirstDate, usDate } from '../dates.js';
import { toCsv } from '../io/csv.js';
import type { Entry } from '../ledger/split.js';
import { toDecimal } from '../money.js';

export type Target = 'qbo' | 'xero';

export const LIMITS: Record<Target, number> = { qbo: 999, xero: 299 };

function formatDate(date: string, f: DateFormat): string {
  return f === 'MM/DD/YYYY' ? usDate(date) : f === 'DD/MM/YYYY' ? dayFirstDate(date) : date;
}

/** Groups whole entries into files of at most `limit` lines. */
export function chunk(entries: Entry[], limit: number): Entry[][] {
  const files: Entry[][] = [];
  let current: Entry[] = [];
  let n = 0;
  for (const e of entries) {
    if (e.lines.length > limit) throw new Error(`Entry ${e.journalNo} has ${e.lines.length} lines, more than one import file allows (${limit}).`);
    if (n + e.lines.length > limit && current.length) {
      files.push(current);
      current = [];
      n = 0;
    }
    current.push(e);
    n += e.lines.length;
  }
  if (current.length) files.push(current);
  return files;
}

export const QBO_COLUMNS = ['Journal No.', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description', 'Class'] as const;

export function qboColumns(books: Books): string[] {
  return books.sources.some((s) => s.class) ? [...QBO_COLUMNS] : QBO_COLUMNS.filter((c) => c !== 'Class');
}

/** The import rows, as the file will hold them. */
export function qboRows(books: Books, entries: Entry[]): Record<string, string>[] {
  const classOf = new Map(books.sources.map((s) => [s.id, s.class ?? '']));
  return entries.flatMap((e) =>
    e.lines.map((l) => ({
      'Journal No.': e.journalNo,
      'Journal Date': formatDate(e.date, books.export.qbo.date_format),
      'Account Name': l.account.qbo,
      Debits: l.amount > 0 ? toDecimal(l.amount) : '',
      Credits: l.amount < 0 ? toDecimal(-l.amount) : '',
      Description: l.description,
      Class: classOf.get(e.source) ?? '',
    })),
  );
}

export function qboCsv(books: Books, entries: Entry[]): string {
  return toCsv(qboColumns(books), qboRows(books, entries), '\r\n');
}

export const XERO_COLUMNS = ['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount', 'TrackingName1', 'TrackingOption1', 'TrackingName2', 'TrackingOption2'] as const;

export function xeroRows(books: Books, entries: Entry[]): Record<string, string>[] {
  const missing = new Set<string>();
  const rows = entries.flatMap((e) =>
    e.lines.map((l) => {
      if (!l.account.xero) missing.add(l.account.qbo);
      return {
        '*Narration': `${e.journalNo} ${e.memo}`,
        '*Date': formatDate(e.date, books.export.xero.date_format),
        Description: l.description,
        '*AccountCode': l.account.xero ?? '',
        '*TaxRate': books.export.xero.tax_rate,
        '*Amount': toDecimal(l.amount),
      };
    }),
  );
  if (missing.size) throw new Error(`No Xero account code for: ${[...missing].join(', ')}. Add xero: codes to books.yml.`);
  return rows;
}

export function xeroCsv(books: Books, entries: Entry[]): string {
  return toCsv([...XERO_COLUMNS], xeroRows(books, entries), '\r\n');
}

export function render(target: Target, books: Books, entries: Entry[]): string {
  return target === 'qbo' ? qboCsv(books, entries) : xeroCsv(books, entries);
}

/**
 * One entry's fingerprint in one target's import file: its rows as they would
 * be written, blank cells left out. The export ledger keeps it, so an entry
 * counts as changed only if its own rows would change, not when books.yml
 * changes something else (another source's class, the other target's settings).
 */
export function entryHash(target: Target, books: Books, e: Entry): string {
  const rows = (target === 'qbo' ? qboRows : xeroRows)(books, [e]).map((r) => Object.entries(r).filter(([, v]) => v !== ''));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
}
