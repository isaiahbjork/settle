/**
 * Connectors write the four normalized CSVs through here. A sync merges into
 * what's already there, keyed by id: rows from earlier windows stay, and rows
 * the processor reports again (a refund on an old order, a payout's status
 * changing from in_transit to paid) are replaced by the newer copy.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDays } from '../dates.js';
import { readRecords, toCsv } from '../io/csv.js';
import { COLUMNS } from '../model.js';

const KEYS = { payouts: 'payout_id', transactions: 'txn_id', orders: 'order_id', refunds: 'refund_id' } as const;

type Window = { from: string; to: string };

function syncedWindow(dir: string): Window | null {
  const file = join(dir, 'sync.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Window) : null;
}

/**
 * sync.json holds one from-to window, which `plan` trusts as covered. So a new
 * sync has to overlap or touch what's there: one that leaves days out between
 * would make those days look covered. Connectors call this before reading
 * anything.
 */
export function checkContiguous(dir: string, id: string, window: Window): void {
  const prior = syncedWindow(dir);
  if (!prior) return;
  const gap = window.from > addDays(prior.to, 1) ? { from: addDays(prior.to, 1), to: addDays(window.from, -1) } : window.to < addDays(prior.from, -1) ? { from: addDays(window.to, 1), to: addDays(prior.from, -1) } : null;
  if (gap) {
    throw new Error(
      `${id} has data from ${prior.from} to ${prior.to}. Reading ${window.from} to ${window.to} would leave ${gap.from} to ${gap.to} with no data, and months in it would look covered. Sync a range that overlaps or touches what's there.`,
    );
  }
}

export function writeSource(dir: string, window: Window, rows: { [K in keyof typeof KEYS]: Record<string, string>[] }): void {
  // The window grows to cover every sync so far (contiguous: see checkContiguous).
  const windowFile = join(dir, 'sync.json');
  const prior = syncedWindow(dir) ?? window;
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
