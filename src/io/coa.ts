/**
 * The QuickBooks chart of accounts, from the Account List report exported to
 * CSV (Reports > Account List > Export). The report puts a title and the
 * company name above the header row and a timestamp below the table; those are
 * skipped. Sub-accounts appear by full name, "Parent:Child", which is also the
 * form QuickBooks' journal import needs.
 */
import { readFileSync } from 'node:fs';
import { CATEGORIES, accountFor, type Books, type Category } from '../config.js';
import { parseCsv } from './csv.js';

export interface ChartAccount {
  name: string;
  type: string;
}

export function parseChart(text: string, file: string): ChartAccount[] {
  const rows = parseCsv(text);
  const headerAt = rows.findIndex((r) => r.some((c) => /^(account|full name|account name)$/i.test(c.trim())));
  if (headerAt < 0) throw new Error(`${file}: no header row with an "Account" (or "Full name") column. Export the Account List report to CSV.`);
  const header = rows[headerAt]!.map((c) => c.trim().toLowerCase());
  const nameCol = header.findIndex((c) => c === 'full name' || c === 'account' || c === 'account name');
  const typeCol = header.findIndex((c) => c === 'type' || c === 'account type');
  const out: ChartAccount[] = [];
  for (const r of rows.slice(headerAt + 1)) {
    const name = (r[nameCol] ?? '').trim();
    if (!name || r.filter((c) => c.trim()).length < 2) continue; // blank lines and the footer timestamp
    out.push({ name, type: typeCol >= 0 ? (r[typeCol] ?? '').trim() : '' });
  }
  if (!out.length) throw new Error(`${file}: the Account List has no accounts`);
  return out;
}

export function loadChart(file: string): ChartAccount[] {
  return parseChart(readFileSync(file, 'utf8'), file);
}

/**
 * Every account books.yml posts to must exist in the chart, by full name, or
 * QuickBooks rejects the import line ("Line Account Invalid"). Returns the
 * problems, each with the likely fix.
 */
export function checkMapping(books: Books, chart: ChartAccount[]): string[] {
  const names = new Map(chart.map((a) => [a.name.toLowerCase(), a]));
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const s of books.sources) {
    for (const c of ['clearing', ...CATEGORIES] as Category[]) {
      const acct = accountFor(books, s, c).qbo;
      if (seen.has(acct)) continue;
      seen.add(acct);
      const hit = names.get(acct.toLowerCase());
      if (hit && hit.name !== acct) {
        problems.push(`'${acct}' (${c}) is spelled '${hit.name}' in the chart of accounts; use that exact name.`);
        continue;
      }
      if (hit) {
        if (c === 'clearing' && /^bank$/i.test(hit.type)) {
          problems.push(`'${acct}' is a Bank account. Use an Other Current Asset account for clearing, so deposits can be matched against it (and so Xero accepts it in a manual journal).`);
        }
        continue;
      }
      const leaf = acct.split(':').pop()!.toLowerCase();
      const full = chart.filter((a) => a.name.toLowerCase().split(':').pop() === leaf);
      problems.push(
        full.length
          ? `'${acct}' (${c}) isn't in the chart of accounts, but ${full.map((a) => `'${a.name}'`).join(' and ')} ${full.length > 1 ? 'are' : 'is'}. Sub-accounts need their full name, parent first.`
          : `'${acct}' (${c}) isn't in the chart of accounts. Add it in QuickBooks first, or map ${c} to an account that exists.`,
      );
    }
  }
  return problems;
}
