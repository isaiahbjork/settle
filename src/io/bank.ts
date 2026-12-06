/**
 * Bank statements: OFX/QFX (the "Quicken / Money" download most US banks offer,
 * SGML v1 or XML v2) or CSV with the columns named in books.yml.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import type { Books } from '../config.js';
import { addDays, isIsoDate } from '../dates.js';
import type { BankLine } from '../model.js';
import { toCents } from '../money.js';
import { readRecords } from './csv.js';

export interface Statement {
  lines: BankLine[];
  start: string;
  end: string;
  /** Stretches between merged statement files that no file covers (see GAP_DAYS). */
  gaps?: { from: string; to: string }[];
}

/**
 * Merged statement files that leave this many days in a row with no file
 * covering them have a gap. A CSV's range is its first and last posted day, so
 * a few days at a seam are normal; a week no file covers is a missing download.
 */
export const GAP_DAYS = 7;

const ofxDate = (v: string, where: string): string => {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(v.trim());
  const d = m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  if (!isIsoDate(d)) throw new Error(`${where}: '${v}' is not an OFX date (YYYYMMDD...)`);
  return d;
};

/** A tag's value in OFX, whether or not the element is closed (SGML OFX leaves them open). */
const tag = (block: string, name: string): string | undefined => {
  const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
  return m?.[1]?.trim();
};

const unescape = (s: string) => s.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>');

export function parseOfx(text: string, file: string): Statement {
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0]!);
  const lines = blocks.map((b, i): BankLine => {
    const where = `${basename(file)} transaction ${i + 1}`;
    const posted = tag(b, 'DTPOSTED');
    const amount = tag(b, 'TRNAMT');
    if (!posted || !amount) throw new Error(`${where}: missing DTPOSTED or TRNAMT`);
    const name = unescape(tag(b, 'NAME') ?? '');
    const memo = unescape(tag(b, 'MEMO') ?? '');
    return {
      id: tag(b, 'FITID') ?? `${basename(file)}#${i + 1}`,
      date: ofxDate(posted, where),
      amount: toCents(amount, `${where} TRNAMT`),
      description: [name, memo].filter(Boolean).join(' '),
    };
  });
  if (!lines.length) throw new Error(`${file}: no <STMTTRN> transactions found. Is this an OFX/QFX bank statement?`);
  const dates = lines.map((l) => l.date).sort();
  const start = tag(text, 'DTSTART');
  const end = tag(text, 'DTEND');
  return {
    lines,
    start: start ? ofxDate(start, `${file} DTSTART`) : dates[0]!,
    // The statement's own stated end, else its last posted day.
    end: end ? ofxDate(end, `${file} DTEND`) : dates[dates.length - 1]!,
  };
}

function csvDate(v: string, format: string, where: string): string {
  let d = '';
  const parts = v.trim().split(/[/.-]/);
  if (format === 'YYYY-MM-DD') d = v.trim().slice(0, 10);
  else if (parts.length === 3) {
    const [a, b, y] = parts as [string, string, string];
    const year = y.length === 2 ? `20${y}` : y;
    d = format === 'MM/DD/YYYY' ? `${year}-${a.padStart(2, '0')}-${b.padStart(2, '0')}` : `${year}-${b.padStart(2, '0')}-${a.padStart(2, '0')}`;
  }
  if (!isIsoDate(d)) throw new Error(`${where}: '${v}' is not a date in ${format}`);
  return d;
}

export function parseBankCsv(text: string, file: string, cols: NonNullable<Books['bank']['csv']>): Statement {
  const required = [cols.date, cols.description, ...(cols.amount ? [cols.amount] : [cols.credit!, cols.debit!]), ...(cols.id ? [cols.id] : [])];
  const rows = readRecords(text, required, file);
  const seen = new Map<string, number>();
  const lines = rows.map((r, i): BankLine => {
    const where = `${basename(file)} row ${i + 2}`;
    const amount = cols.amount
      ? toCents(r[cols.amount]!, `${where} ${cols.amount}`)
      : toCents(r[cols.credit!] || '0', `${where} ${cols.credit}`) - Math.abs(toCents(r[cols.debit!] || '0', `${where} ${cols.debit}`));
    const date = csvDate(r[cols.date]!, cols.date_format, `${where} ${cols.date}`);
    const description = r[cols.description]!;
    // Without an id column, a row is its content plus how many identical rows came before it in the file,
    // so the same line in two overlapping downloads gets the same id and is kept once.
    const key = `${date}|${amount}|${description}`;
    const nth = (seen.get(key) ?? 0) + 1;
    seen.set(key, nth);
    const id = cols.id ? r[cols.id]! : `csv-${createHash('sha256').update(`${key}|${nth}`).digest('hex').slice(0, 12)}`;
    return { id, date, amount, description };
  });
  if (!lines.length) throw new Error(`${file}: no rows`);
  const dates = lines.map((l) => l.date).sort();
  return { lines, start: dates[0]!, end: dates[dates.length - 1]! };
}

/** All statement files in books.yml, merged. Lines seen in two files (overlapping downloads) are kept once, by id. */
export function loadStatements(books: Books): Statement {
  const seen = new Map<string, BankLine>();
  const ranges: { start: string; end: string }[] = [];
  for (const file of books.bankFiles) {
    const text = readFileSync(file, 'utf8');
    const ext = extname(file).toLowerCase();
    let s: Statement;
    if (ext === '.ofx' || ext === '.qfx') s = parseOfx(text, file);
    else if (ext === '.csv') {
      if (!books.bank.csv) throw new Error(`${file} is a CSV statement; add bank.csv to books.yml naming its date, description and amount columns.`);
      s = parseBankCsv(text, file, books.bank.csv);
    } else throw new Error(`${file}: bank statements must be .ofx, .qfx or .csv`);
    for (const l of s.lines) seen.set(l.id, l);
    ranges.push({ start: s.start, end: s.end });
  }
  ranges.sort((a, b) => a.start.localeCompare(b.start));
  const gaps: { from: string; to: string }[] = [];
  let end = ranges[0]!.end;
  for (const r of ranges.slice(1)) {
    if (r.start > addDays(end, GAP_DAYS)) gaps.push({ from: addDays(end, 1), to: addDays(r.start, -1) });
    if (r.end > end) end = r.end;
  }
  const lines = [...seen.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return { lines, start: ranges[0]!.start, end, gaps };
}
