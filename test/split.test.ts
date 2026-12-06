import { describe, expect, it } from 'vitest';
import { buildEntry, journalNo, splitCharge } from '../src/ledger/split.js';
import type { Payout } from '../src/model.js';
import { books, data, order, txn } from './helpers.js';

const b = books();
const shop = b.sources[0]!;
const payout = (amount: number): Payout => ({ source: 'shop', id: 'P1', date: '2026-11-03', status: 'paid', amount });
const lines = (e: ReturnType<typeof buildEntry>['entry']) => Object.fromEntries(e.lines.map((l) => [l.label, l.amount]));

describe('one payout -> one entry', () => {
  it('splits a charge by its order and debits clearing with the net', () => {
    const o = order({ id: 'o1', subtotal: 5000, discounts: 500, shipping: 595, tax: 360 }); // total 5455
    const t = txn({ type: 'charge', amount: 5455, fee: 188, orderId: 'o1' });
    const { entry, exceptions } = buildEntry({ books: b, source: shop, data: data({ orders: [o], txns: [t] }) }, payout(5267), [t]);
    expect(lines(entry)).toEqual({
      Payout: 5267,
      Sales: -5000,
      Discounts: 500,
      'Shipping charged': -595,
      'Sales tax collected': -360,
      'Processing fees': 188,
    });
    expect(entry.lines.reduce((a, l) => a + l.amount, 0)).toBe(0);
    expect(entry.lines[0]!.account.qbo).toBe('Clearing:Shopify');
    expect(entry.journalNo).toBe('HW-P1');
    expect(entry.held).toBe(false);
    expect(exceptions).toEqual([]);
  });

  it('splits part of an order in proportion and says so', () => {
    const o = order({ id: 'o1', subtotal: 4000, shipping: 0, tax: 300, gateways: 'gift_card+shopify_payments' }); // 4300
    expect(splitCharge(2150, o)).toEqual({ sales: 2000, discounts: 0, shipping: 0, tax: 150 });
    const parts = splitCharge(1001, o);
    expect(parts.sales - parts.discounts + parts.shipping + parts.tax).toBe(1001);
    const t = txn({ type: 'charge', amount: 2150, orderId: 'o1' });
    const { exceptions } = buildEntry({ books: b, source: shop, data: data({ orders: [o], txns: [t] }) }, payout(2150), [t]);
    expect(exceptions.map((x) => [x.kind, x.severity])).toEqual([['partial_payment', 'info']]);
  });

  it('takes a refund apart by its refund record: goods, shipping, tax', () => {
    const o = order({ id: 'o1', subtotal: 3000, shipping: 595, tax: 210 });
    const t = txn({ type: 'refund', amount: -3805, orderId: 'o1', refundId: 'r1' });
    const r = { source: 'shop', id: 'r1', orderId: 'o1', date: '2026-11-02', amount: 3805, tax: 210, shipping: 595 };
    const { entry } = buildEntry({ books: b, source: shop, data: data({ orders: [o], refunds: [r], txns: [t] }) }, payout(-3805), [t]);
    expect(lines(entry)).toEqual({ Payout: -3805, Refunds: 3000, 'Shipping refunded': 595, 'Sales tax refunded': 210 });
  });

  it('books a refund with no order in full to refunds and asks a person', () => {
    const t = txn({ type: 'refund', amount: -6500, description: 'phone order' });
    const { entry, exceptions } = buildEntry({ books: b, source: shop, data: data({ txns: [t] }) }, payout(-6500), [t]);
    expect(lines(entry)).toEqual({ Payout: -6500, Refunds: 6500 });
    expect(exceptions[0]).toMatchObject({ kind: 'refund_without_order', severity: 'review' });
    expect(entry.held).toBe(false);
  });

  it('books chargebacks, their fees (in the transaction or apart), and a won dispute', () => {
    const o = order({ id: 'o1', subtotal: 10000 });
    const d = txn({ type: 'dispute', amount: -10000, orderId: 'o1', relatedId: 'dp_1' });
    const f = txn({ type: 'chargeback_fee', amount: -1500, relatedId: 'dp_1' });
    const won = txn({ type: 'dispute_reversal', amount: 4000, fee: -1500, relatedId: 'dp_1' });
    const ctx = { books: b, source: shop, data: data({ orders: [o], txns: [d, f, won] }) };
    const { entry, exceptions } = buildEntry(ctx, payout(-10000 - 1500 + 5500), [d, f, won]);
    expect(lines(entry)).toMatchObject({ Chargebacks: 10000, 'Chargeback fees': 1500, 'Chargebacks won': -4000, 'Chargeback fees returned': -1500 });
    expect(exceptions.find((x) => x.kind === 'chargeback')!.message).toContain('$100.00 withdrawn plus a $15.00 fee');
    expect(exceptions.find((x) => x.kind === 'chargeback_won')!.severity).toBe('info');
  });

  it("credits clearing with a failed payout's money when it leaves in a later one", () => {
    const back = txn({ type: 'payout_failure', amount: 31890, relatedId: 'P0' });
    const { entry } = buildEntry({ books: b, source: shop, data: data({ txns: [back] }) }, payout(31890), [back]);
    expect(entry.lines.map((l) => [l.label, l.category, l.amount])).toEqual([
      ['Payout', 'clearing', 31890],
      ['Returned from failed payout', 'clearing', -31890],
    ]);
    expect(entry.lines[1]!.description).toBe('Returned from failed payout P0');
  });

  it('holds the entry when a charge has no order (its tax would be wrong)', () => {
    const t = txn({ type: 'charge', amount: 1000, orderId: 'missing' });
    const { entry, exceptions } = buildEntry({ books: b, source: shop, data: data({ txns: [t] }) }, payout(1000), [t]);
    expect(entry.held).toBe(true);
    expect(exceptions[0]).toMatchObject({ kind: 'charge_without_order', severity: 'hold' });
  });

  it("holds the entry when the payout and its transactions don't agree", () => {
    const t = txn({ type: 'adjustment', amount: 985, description: 'Processing fee refund' });
    const { entry, exceptions } = buildEntry({ books: b, source: shop, data: data({ txns: [t] }) }, payout(1000), [t]);
    expect(entry.held).toBe(true);
    expect(exceptions[0]!.message).toContain('$0.15 unaccounted for');
    expect(entry.lines.reduce((a, l) => a + l.amount, 0)).toBe(0);
  });

  it('books an unknown type to adjustments and lists it', () => {
    const t = txn({ type: 'reserved_funds', amount: -2500 });
    const { entry, exceptions } = buildEntry({ books: b, source: shop, data: data({ txns: [t] }) }, payout(-2500), [t]);
    expect(lines(entry)).toEqual({ Payout: -2500, Adjustments: 2500 });
    expect(exceptions[0]).toMatchObject({ kind: 'unknown_type', severity: 'review' });
  });

  it('keys journal numbers by payout id, within 21 characters', () => {
    expect(journalNo(shop, '121001921')).toBe('HW-121001921');
    expect(journalNo(b.sources[1]!, 'po_1Su7QmbUPGNqStepxLmkBkTd')).toBe('ST-StepxLmkBkTd');
    expect(journalNo(shop, 'gid://shopify/ShopifyPaymentsPayout/725076685')).toBe('HW-725076685');
    expect(journalNo(b.sources[1]!, 'po_1Su7QmbUPGNqStepxLmkBkTd').length).toBeLessThanOrEqual(21);
  });
});
