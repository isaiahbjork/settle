import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chunk, qboCsv, xeroCsv } from '../src/export/formats.js';
import { approve, exportPlan } from '../src/export/run.js';
import type { Entry } from '../src/ledger/split.js';
import { hashEntries, type Plan } from '../src/plan.js';
import { books, tempDir } from './helpers.js';

const b = books();
const A = (qbo: string, xero: string) => ({ qbo, xero });
const entry = (no: string, lines: [string, number][], held = false): Entry => ({
  journalNo: no,
  source: 'shop',
  payoutId: no.slice(3),
  date: '2026-11-03',
  memo: `Shopify Payments payout ${no.slice(3)}, Shop`,
  held,
  lines: lines.map(([label, amount], i) => ({ label: label as never, category: i === 0 ? 'clearing' : 'sales', account: i === 0 ? A('Clearing:Shopify', '611') : A('Sales', '200'), amount, description: label, txns: [] })),
});
const plan = (entries: Entry[], bk = b): Plan => ({ period: '2026-11', company: 'Test Co', hash: hashEntries(entries, bk), statement: { start: '', end: '', lines: 0 }, entries, exceptions: [], matches: [], sources: [] });

describe('import files', () => {
  const e1 = entry('HW-1', [['Payout', 1000], ['Sales', -1000]]);

  it("writes QuickBooks' journal entry columns, debits and credits apart", () => {
    expect(qboCsv(b, [e1])).toBe(
      'Journal No.,Journal Date,Account Name,Debits,Credits,Description\r\n' +
        'HW-1,11/03/2026,Clearing:Shopify,10.00,,Payout\r\n' +
        'HW-1,11/03/2026,Sales,,10.00,Sales\r\n',
    );
  });

  it("writes Xero's manual journal columns, signed amounts, narration on every line", () => {
    const csv = xeroCsv(b, [e1]).split('\r\n');
    expect(csv[0]).toBe('*Narration,*Date,Description,*AccountCode,*TaxRate,*Amount,TrackingName1,TrackingOption1,TrackingName2,TrackingOption2');
    expect(csv[1]).toBe('"HW-1 Shopify Payments payout 1, Shop",11/03/2026,Payout,611,,10.00,,,,');
    expect(csv[2]).toBe('"HW-1 Shopify Payments payout 1, Shop",11/03/2026,Sales,200,,-10.00,,,,');
  });

  it('never splits an entry across files', () => {
    const es = Array.from({ length: 7 }, (_, i) => entry(`HW-${i}`, [['Payout', 100], ['Sales', -60], ['Discounts', -40]]));
    const files = chunk(es, 10);
    expect(files.map((f) => f.length)).toEqual([3, 3, 1]);
    expect(() => chunk([entry('HW-x', Array.from({ length: 12 }, () => ['Sales', 0] as [string, number]))], 10)).toThrow('more than one import file allows');
  });
});

describe('approve and export', () => {
  it('exports only the plan that was approved, once', () => {
    const dir = tempDir();
    const ledger = join(dir, 'exported.jsonl');
    const p = plan([entry('HW-1', [['Payout', 1000], ['Sales', -1000]]), entry('HW-2', [['Payout', 500], ['Sales', -500]], true)]);

    expect(() => exportPlan(b, p, dir, 'qbo', { ledger })).toThrow("isn't approved");
    expect(() => approve(p, dir, { hash: 'abc', by: 'Dana' })).toThrow('at least the first 8');
    expect(() => approve(p, dir, { hash: '00000000', by: 'Dana' })).toThrow("isn't this plan's");
    approve(p, dir, { hash: p.hash.slice(0, 12), by: 'Dana', log: join(dir, 'approvals.jsonl') });
    expect(JSON.parse(readFileSync(join(dir, 'approvals.jsonl'), 'utf8'))).toMatchObject({ period: '2026-11', hash: p.hash, by: 'Dana', held: ['HW-2'] });

    const first = exportPlan(b, p, dir, 'qbo', { ledger, now: new Date('2026-12-01T10:00:00Z') });
    expect(first.exported.map((e) => e.journalNo)).toEqual(['HW-1']);
    expect(first.held.map((e) => e.journalNo)).toEqual(['HW-2']);
    expect(readFileSync(first.files[0]!, 'utf8')).toContain('HW-1,11/03/2026');

    const again = exportPlan(b, p, dir, 'qbo', { ledger });
    expect(again.files).toEqual([]);
    expect(again.alreadyExported.map((e) => e.journalNo)).toEqual(['HW-1']);

    // Xero has its own ledger lines: the same entry can go there once too.
    expect(exportPlan(b, p, dir, 'xero', { ledger }).exported).toHaveLength(1);
  });

  it('refuses when the data changed after approval', () => {
    const dir = tempDir();
    const p = plan([entry('HW-1', [['Payout', 1000], ['Sales', -1000]])]);
    approve(p, dir, { hash: p.hash, by: 'Dana' });
    const changed = plan([entry('HW-1', [['Payout', 1001], ['Sales', -1001]])]);
    expect(() => exportPlan(b, changed, dir, 'qbo', { ledger: join(dir, 'x.jsonl') })).toThrow('The plan changed after Dana approved it');
    expect(existsSync(join(dir, 'x.jsonl'))).toBe(false);
  });

  it('needs a new approval when anything in the import file would change, not just the amounts', () => {
    const e = [entry('HW-1', [['Payout', 1000], ['Sales', -1000]])];
    const withClass = { ...b, sources: b.sources.map((s) => ({ ...s, class: 'Retail' })) };
    const usDates = plan(e).hash;
    expect(plan(e, withClass).hash).not.toBe(usDates);
    expect(plan(e, { ...b, export: { ...b.export, qbo: { date_format: 'DD/MM/YYYY' } } }).hash).not.toBe(usDates);
    expect(plan([{ ...e[0]!, memo: 'other' }]).hash).not.toBe(usDates);
  });

  it("reports an entry that changed after it was exported instead of sending it again", () => {
    const dir = tempDir();
    const ledger = join(dir, 'exported.jsonl');
    const p = plan([entry('HW-1', [['Payout', 1000], ['Sales', -1000]])]);
    approve(p, dir, { hash: p.hash, by: 'Dana' });
    exportPlan(b, p, dir, 'qbo', { ledger });
    const p2 = plan([entry('HW-1', [['Payout', 900], ['Sales', -900]])]);
    approve(p2, dir, { hash: p2.hash, by: 'Dana' });
    const r = exportPlan(b, p2, dir, 'qbo', { ledger });
    expect(r.exported).toEqual([]);
    expect(r.changedSinceExport.map((c) => c.entry.journalNo)).toEqual(['HW-1']);
  });

  it("doesn't call an exported entry changed when books.yml changes something outside its rows", () => {
    const dir = tempDir();
    const ledger = join(dir, 'exported.jsonl');
    const e = entry('HW-1', [['Payout', 1000], ['Sales', -1000]]);
    const p = plan([e]);
    approve(p, dir, { hash: p.hash, by: 'Dana' });
    exportPlan(b, p, dir, 'qbo', { ledger });
    // The Xero tax rate, and a new store with a class: the QuickBooks rows for HW-1 are the same.
    const b2 = { ...b, export: { ...b.export, xero: { ...b.export.xero, tax_rate: 'Tax Exempt' } }, sources: [...b.sources, { ...b.sources[0]!, id: 'other', code: 'OT', class: 'Wholesale' }] };
    const p2 = plan([e], b2);
    approve(p2, dir, { hash: p2.hash, by: 'Dana' });
    const r = exportPlan(b2, p2, dir, 'qbo', { ledger });
    expect(r.alreadyExported.map((x) => x.journalNo)).toEqual(['HW-1']);
    expect(r.changedSinceExport).toEqual([]);
  });
});
