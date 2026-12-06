import { describe, expect, it } from 'vitest';
import { matchDeposits } from '../src/match/deposits.js';
import type { BankLine, Payout } from '../src/model.js';
import { books, txn } from './helpers.js';

const b = books();
const p = (id: string, date: string, amount: number, source = 'shop', status: Payout['status'] = 'paid'): Payout => ({ source, id, date, amount, status });
const d = (id: string, date: string, amount: number, description = 'SHOPIFY TRANSFER'): BankLine => ({ id, date, amount, description });
const statement = { start: '2026-11-01', end: '2026-12-04' };

describe('payouts -> bank deposits', () => {
  it('matches exact amounts within the window, counting business days', () => {
    const r = matchDeposits(b, [p('A', '2026-11-06', 1000), p('B', '2026-11-25', 2000)], [d('1', '2026-11-09', 1000), d('2', '2026-11-30', 2000)], [], statement);
    expect(r.matches.map((m) => [m.depositId, m.payouts[0]!.id, m.kind])).toEqual([
      ['1', 'A', 'exact'], // Friday -> Monday is one business day
      ['2', 'B', 'exact'], // over Thanksgiving: two business days
    ]);
    expect(r.exceptions).toEqual([]);
  });

  it('gives a deposit to the closest payout when two have the same amount', () => {
    const r = matchDeposits(b, [p('A', '2026-11-02', 500), p('B', '2026-11-04', 500)], [d('1', '2026-11-05', 500), d('2', '2026-11-03', 500)], [], statement);
    expect(Object.fromEntries(r.matches.map((m) => [m.payouts[0]!.id, m.depositId]))).toEqual({ A: '2', B: '1' });
  });

  it("only uses deposits whose description fits the payout's source", () => {
    const r = matchDeposits(b, [p('A', '2026-11-02', 500, 'club'), p('B', '2026-11-12', 500, 'club')], [d('1', '2026-11-13', 500, 'SHOPIFY TRANSFER')], [], statement);
    expect(r.matches).toEqual([]);
    expect(r.exceptions.map((x) => x.kind).sort()).toEqual(['missing_deposit', 'missing_deposit', 'unmatched_deposit']);
  });

  it('matches a withdrawal (a negative payout) to its bank debit', () => {
    const r = matchDeposits(b, [p('W', '2026-11-12', -42000)], [d('1', '2026-11-13', -42000, 'SHOPIFY DEBIT'), d('2', '2026-11-16', -117700, 'SHOPIFY BILLING')], [], statement);
    expect(r.matches.map((m) => [m.depositId, m.payouts[0]!.id, m.kind])).toEqual([['1', 'W', 'exact']]);
    expect(r.exceptions).toEqual([]); // the unmatched billing debit isn't a payout problem
    const missing = matchDeposits(b, [p('W', '2026-11-12', -42000)], [], [], statement);
    expect(missing.exceptions[0]!.message).toContain('no matching debit left the bank');
  });

  it('finds several payouts in one deposit', () => {
    const r = matchDeposits(b, [p('A', '2026-11-20', 1200), p('B', '2026-11-20', 800), p('C', '2026-11-20', 333)], [d('1', '2026-11-23', 2000), d('2', '2026-11-23', 333)], [], statement);
    expect(r.matches.find((m) => m.depositId === '1')).toMatchObject({ kind: 'combined', payouts: [{ id: 'A' }, { id: 'B' }] });
    expect(r.exceptions.map((x) => x.kind)).toEqual(['combined_deposit']);
  });

  it('pairs a near amount as a mismatch, with the difference', () => {
    const r = matchDeposits(b, [p('A', '2026-10-14', 299626)], [d('1', '2026-10-15', 297751)], [], statement);
    expect(r.matches[0]).toMatchObject({ kind: 'mismatch', difference: -1875 });
    expect(r.exceptions[0]!.message).toContain('$18.75 short');
  });

  it('tells a missing deposit from one still in transit when the statement ends', () => {
    const r = matchDeposits(b, [p('A', '2026-11-18', 1000), p('B', '2026-12-03', 1000)], [], [], statement);
    expect(r.unmatchedPayouts.map((u) => [u.payout.id, u.status])).toEqual([
      ['A', 'missing'],
      ['B', 'in_transit'],
    ]);
    expect(r.exceptions.map((x) => x.kind)).toEqual(['missing_deposit']);
  });

  it("doesn't blame the data for deposits in the first days, which may be for payouts before it starts", () => {
    const r = matchDeposits(b, [p('A', '2026-11-04', 700)], [d('0', '2026-11-03', 999), d('1', '2026-11-05', 700)], [], statement);
    expect(r.exceptions).toEqual([]);
    expect(r.unmatchedDeposits.map((x) => x.id)).toEqual(['0']);
  });

  it("flags a processor-looking deposit that isn't a payout, and ignores debits", () => {
    const r = matchDeposits(b, [p('A', '2026-10-01', 100)], [d('1', '2026-10-02', 100), d('2', '2026-10-21', 1_500_000, 'SHOPIFY CAPITAL ADVANCE'), d('3', '2026-10-15', -117700, 'SHOPIFY BILLING')], [], { start: '2026-10-01', end: '2026-12-04' });
    expect(r.exceptions.map((x) => [x.kind, x.amount])).toEqual([['unmatched_deposit', 1_500_000]]);
  });

  it("expects no deposit for a failed payout and says which payout returned it", () => {
    const back = txn({ type: 'payout_failure', amount: 31890, relatedId: 'A', payoutId: 'B', source: 'club' });
    const r = matchDeposits(b, [p('A', '2026-10-13', 31890, 'club', 'failed'), p('B', '2026-10-15', 50000, 'club')], [d('1', '2026-10-15', 50000, 'STRIPE TRANSFER')], [back], statement);
    expect(r.unmatchedPayouts).toEqual([]);
    expect(r.exceptions[0]).toMatchObject({ kind: 'failed_payout', refs: ['A', 'B'] });
  });
});
