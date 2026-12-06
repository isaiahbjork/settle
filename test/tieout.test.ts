import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadBooks, type Books } from '../src/config.js';
import { loadWorkspace, makePlan, writePlan, type Plan } from '../src/plan.js';
import { tieOut, type TieOut } from '../src/tieout.js';
import { ROOT, tempDir } from './helpers.js';

const sample = () => loadBooks(join(ROOT, 'books.yml'));

async function run(books: Books, period: string): Promise<{ plan: Plan; tie: TieOut; dir: string }> {
  const ws = loadWorkspace(books);
  const r = makePlan(ws, period);
  const dir = tempDir();
  writePlan(ws, r, dir);
  return { plan: r.plan, tie: await tieOut(books, period, dir), dir };
}

describe('the sample months tie out', () => {
  const months: Record<string, { plan: Plan; tie: TieOut }> = {};
  beforeAll(async () => {
    for (const m of ['2026-09', '2026-10', '2026-11']) months[m] = await run(sample(), m);
  });

  it('passes every check, every month', () => {
    for (const [m, { tie }] of Object.entries(months)) {
      expect(tie.checks.filter((c) => !c.ok).map((c) => `${m} ${c.name}: ${c.detail}`)).toEqual([]);
    }
  });

  it("rolls each clearing account forward: one month's closing is the next month's opening", () => {
    const by = (m: string) => new Map(months[m]!.tie.sources.map((s) => [s.source, s.clearing]));
    for (const [prev, next] of [['2026-09', '2026-10'], ['2026-10', '2026-11']] as const) {
      for (const [source, c] of by(prev)) expect(by(next).get(source)!.opening, `${source} ${next}`).toBe(c.closing);
    }
    expect(months['2026-09']!.tie.sources.every((s) => s.clearing.opening === 0)).toBe(true);
  });

  it('finds every planted problem, in the right month', () => {
    const kinds = (m: string) => months[m]!.plan.exceptions.filter((x) => x.severity !== 'info').map((x) => `${x.source} ${x.kind}`).sort();
    expect(kinds('2026-09')).toEqual(['hearthwood chargeback']);
    expect(kinds('2026-10')).toEqual(['hearthwood unmatched_deposit', 'hearthwood-club failed_payout', 'tangent-tonic amount_mismatch']);
    expect(kinds('2026-11')).toEqual(['dew-theory chargeback', 'dew-theory missing_deposit', 'hearthwood-club refund_without_order']);
    const nov = months['2026-11']!;
    expect(nov.plan.exceptions.find((x) => x.kind === 'combined_deposit')!.refs).toHaveLength(3);
    // The $18.75 short deposit stays in Tangent Tonic's clearing account until someone explains it.
    expect(nov.tie.sources.find((s) => s.source === 'tangent-tonic')!.clearing.short).toBe(1875);
    expect(nov.tie.sources.find((s) => s.source === 'dew-theory')!.clearing.noDeposit).toBe(nov.plan.exceptions.find((x) => x.kind === 'missing_deposit')!.amount);
    expect(months['2026-10']!.tie.deposits.find((d) => d.pattern === 'SHOPIFY')!.unapplied).toBe(1_500_000);
  });

  it('puts all sales tax differences in named buckets', () => {
    const t = months['2026-11']!.tie.sources.find((s) => s.source === 'hearthwood')!.tax;
    expect(t.unexplained).toBe(0);
    expect(t.otherWay.map((o) => o.gateway).sort()).toEqual(['gift_card', 'paypal']);
    expect(t.paidOutLater).toBeGreaterThan(0);
    expect(t.orderedEarlier).toBe(months['2026-10']!.tie.sources.find((s) => s.source === 'hearthwood')!.tax.paidOutLater);
  });
});

describe('the tie-out catches what it should', () => {
  it('fails when a line was moved between accounts after planning, even though the entry still balances', async () => {
    const { tie: _, dir } = await run(sample(), '2026-11');
    const file = join(dir, 'journal-lines.csv');
    const rows = readFileSync(file, 'utf8').split('\n');
    const fee = rows.findIndex((r) => r.includes(',Processing fees,'));
    const sales = rows.findIndex((r, i) => i < fee && r.includes(',Sales,sales,') && r.split(',')[0] === rows[fee]!.split(',')[0]);
    const bump = (r: string, d: number) => r.replace(/,(-?\d+\.\d\d),/, (_, a: string) => `,${(Number(a) + d).toFixed(2)},`);
    rows[fee] = bump(rows[fee]!, 1);
    rows[sales] = bump(rows[sales]!, -1);
    writeFileSync(file, rows.join('\n'));
    const t = await tieOut(sample(), '2026-11', dir);
    const failed = t.checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toEqual(['Every line is the sum of its splits', 'Fees, tax and chargebacks rebuilt from the raw files']);
  });

  it('fails when a sync missed a transaction', async () => {
    const data = tempDir();
    cpSync(join(ROOT, 'data', 'sample'), data, { recursive: true });
    const file = join(data, 'dew-theory', 'transactions.csv');
    const lines = readFileSync(file, 'utf8').split('\n');
    const i = lines.findIndex((l) => l.includes(',charge,2026-11-1'));
    lines.splice(i, 1);
    writeFileSync(file, lines.join('\n'));
    const books = { ...sample(), dataDir: data };
    const { plan, tie } = await run(books, '2026-11');
    expect(plan.exceptions.filter((x) => x.severity === 'hold').map((x) => x.kind)).toEqual(['payout_total']);
    expect(tie.checks.find((c) => c.name === 'Payouts = entries')!.ok).toBe(false);
  });
});

describe('coverage', () => {
  it('refuses a month a missing statement download leaves uncovered, and only that month', () => {
    const ws = loadWorkspace(sample());
    ws.statement.gaps = [{ from: '2026-11-09', to: '2026-11-15' }];
    expect(() => makePlan(ws, '2026-11')).toThrow("2026-11 isn't fully covered by the data: no statement file covers 2026-11-09 to 2026-11-15");
    expect(() => makePlan(ws, '2026-09')).not.toThrow();
  });
});
