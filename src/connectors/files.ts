/**
 * Connectors write the four normalized CSVs through here. A sync merges into
 * what's already there, keyed by id: rows from earlier windows stay, and rows
 * the processor reports again (a refund on an old order, a payout's status
 * changing from in_transit to paid) are replaced by the newer copy.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRecords, toCsv } from '../io/csv.js';
import { COLUMNS } from '../model.js';

const KEYS = { payouts: 'payout_id', transactions: 'txn_id', orders: 'order_id', refunds: 'refund_id' } as const;

export function writeSource(dir: string, window: { from: string; to: string }, rows: { [K in keyof typeof KEYS]: Record<string, string>[] }): void {
  // The window grows to cover every sync so far (syncs are expected to be contiguous).
  const windowFile = join(dir, 'sync.json');
  const prior = existsSync(windowFile) ? (JSON.parse(readFileSync(windowFile, 'utf8')) as { from: string; to: string }) : window;
  const from = prior.from < window.from ? prior.from : window.from;
  const to = prior.to > window.to ? prior.to : window.to;
  writeFileSync(windowFile, JSON.stringify({ from, to }) + '\n');
  for (const file of Object.keys(KEYS) as (keyof typeof KEYS)[]) {
    const path = join(dir, `${file}.csv`);
    const key = KEYS[file];
    const merged = new Map<string, Record<string, string>>();
    if (existsSync(path)) for (const r of readRecords(readFileSync(path, 'utf8'), COLUMNS[file], path)) merged.set(r[key]!, r);
    for (const r of rows[file]) merged.set(r[key]!, r);
    const out = [...merged.values()].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a[key]!.localeCompare(b[key]!));
    writeFileSync(path, toCsv([...COLUMNS[file]], out));
  }
}
