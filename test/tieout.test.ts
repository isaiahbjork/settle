import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

describe('a withdrawal, end to end', () => {
  // One store whose Nov 10 payout is negative (a refund outran that day's sales), taken from the bank as a debit.
  it('matches it to the bank debit and ties out, with no deposit left unapplied', async () => {
    const dir = tempDir();
    const files: Record<string, string> = {
      'bank.csv': 'Date,Description,Amount\n10/30/2026,RENT,-900.00\n11/04/2026,SHOPIFY TRANSFER,100.00\n11/11/2026,SHOPIFY DEBIT,-42.00\n11/18/2026,SHOPIFY TRANSFER,50.00\n12/04/2026,COFFEE,-5.00\n',
      'data/shop/sync.json': '{"from":"2026-10-25","to":"2026-12-05"}',
      'data/shop/payouts.csv': 'payout_id,date,status,amount\nP1,2026-11-03,paid,100.00\nP2,2026-11-10,paid,-42.00\nP3,2026-11-17,paid,50.00\n',
      'data/shop/orders.csv': 'order_id,name,date,subtotal,discounts,shipping,tax,total,gateways\no1,#1001,2026-11-02,103.00,0.00,0.00,0.00,103.00,shopify_payments\no2,#1002,2026-11-16,52.00,0.00,0.00,0.00,52.00,shopify_payments\n',
      'data/shop/refunds.csv': 'refund_id,order_id,date,amount,tax,shipping\nr1,o1,2026-11-09,42.00,0.00,0.00\n',
      'data/shop/transactions.csv':
        'txn_id,payout_id,type,date,amount,fee,net,order_id,refund_id,related_id,description\n' +
        't1,P1,charge,2026-11-02,103.00,3.00,100.00,o1,,,\nt2,P2,refund,2026-11-09,-42.00,0.00,-42.00,o1,r1,,\nt3,P3,charge,2026-11-16,52.00,2.00,50.00,o2,,,\n',
      'books.yml': `company: One Shop
currency: USD
data: data
bank: { files: [bank.csv], csv: { date: Date, description: Description, amount: Amount } }
accounts:
  sales:       { qbo: Sales, xero: "200" }
  discounts:   { qbo: "Sales:Discounts", xero: "205" }
  shipping:    { qbo: Shipping Income, xero: "210" }
  sales_tax:   { qbo: Sales Tax Collected, xero: SALESTAX }
  refunds:     { qbo: "Sales:Refunds", xero: "206" }
  fees:        { qbo: Merchant Fees, xero: "404" }
  chargebacks: { qbo: Chargebacks, xero: "405" }
  adjustments: { qbo: Processor Adjustments, xero: "406" }
sources:
  - { id: shop, name: Shop, kind: shopify_payments, code: SH, deposit_match: SHOPIFY, clearing: { qbo: "Clearing:Shopify", xero: CLR } }
`,
    };
    mkdirSync(join(dir, 'data', 'shop'), { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    const { plan, tie } = await run(loadBooks(join(dir, 'books.yml')), '2026-11');
    expect(plan.exceptions.filter((x) => x.severity !== 'info')).toEqual([]);
    expect(plan.matches.find((m) => m.payouts.some((p) => p.id === 'P2'))).toMatchObject({ kind: 'exact', depositDate: '2026-11-11', depositAmount: -4200 });
    expect(tie.checks.filter((c) => !c.ok)).toEqual([]);
    expect(tie.deposits).toEqual([{ pattern: 'SHOPIFY', sources: ['shop'], credits: 15000, applied: 15000, unapplied: 0 }]);
  });
});
