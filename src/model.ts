/**
 * The normalized records settle works from. Connectors (Shopify, Stripe) and the
 * sample generator all write these same CSV files, one folder per source:
 *
 *   <data>/<source>/payouts.csv        one row per payout
 *   <data>/<source>/transactions.csv   balance transactions, each tagged with its payout
 *   <data>/<source>/orders.csv         what each charge paid for (Shopify orders, Stripe invoices)
 *   <data>/<source>/refunds.csv        the tax and shipping inside each refund
 *   <data>/<source>/sync.json          the dates the files cover: {"from": "2026-08-25", "to": "2026-12-04"}
 *
 * Amounts in the files are decimal strings ("1234.56"); in memory they are integer cents.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isIsoDate } from './dates.js';
import { readRecords } from './io/csv.js';
import { toCents, type Cents } from './money.js';

export const PAYOUT_STATUSES = ['paid', 'in_transit', 'failed', 'canceled'] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

/**
 * Balance transaction types settle books. Anything else is booked to
 * adjustments and listed for review.
 *   charge            a payment; split by its order into sales, discounts, shipping, tax
 *   refund            money back to a customer; split by its refund record
 *   dispute           a chargeback: the disputed amount withdrawn (Stripe puts its fee in `fee`)
 *   dispute_reversal  a dispute won: the amount (and Stripe's fee) returned
 *   chargeback_fee    Shopify's chargeback fee, a transaction of its own
 *   chargeback_fee_refund  that fee returned
 *   processor_fee     the processor's own charge taken from the balance (Stripe Billing, Radar, Tax)
 *   adjustment        processor corrections and credits
 *   payout_failure    a failed payout's money coming back into the balance
 */
export const TXN_TYPES = ['charge', 'refund', 'dispute', 'dispute_reversal', 'chargeback_fee', 'chargeback_fee_refund', 'processor_fee', 'adjustment', 'payout_failure'] as const;
export type TxnType = (typeof TXN_TYPES)[number];

export interface Payout {
  source: string;
  id: string;
  /** The day the payout was sent (Shopify) or is due to arrive (Stripe); entries are dated by it. */
  date: string;
  status: PayoutStatus;
  amount: Cents;
}

export interface Txn {
  source: string;
  id: string;
  payoutId: string;
  /** A known type, or the processor's own name for one settle doesn't know. */
  type: TxnType | string;
  date: string;
  amount: Cents;
  fee: Cents;
  net: Cents;
  orderId: string;
  refundId: string;
  /**
   * For payout_failure: the payout that failed. For dispute, dispute_reversal,
   * chargeback_fee and chargeback_fee_refund: the processor's dispute id, which
   * ties a chargeback to its fee and its reversal.
   */
  relatedId: string;
  description: string;
}

export interface Order {
  source: string;
  id: string;
  name: string;
  date: string;
  /** Line items at full price, before discounts. */
  subtotal: Cents;
  discounts: Cents;
  shipping: Cents;
  tax: Cents;
  total: Cents;
  /** How it was paid, '+'-joined: shopify_payments, stripe, paypal, gift_card, ... */
  gateways: string;
}

export interface Refund {
  source: string;
  id: string;
  orderId: string;
  date: string;
  amount: Cents;
  tax: Cents;
  shipping: Cents;
}

export interface SourceData {
  /** The dates the data was read for (sync.json), when known. */
  window: { from: string; to: string } | null;
  payouts: Payout[];
  txns: Txn[];
  orders: Map<string, Order>;
  refunds: Map<string, Refund>;
}

const date = (where: string) => z.string().refine(isIsoDate, `${where}: must be a date like 2026-11-03`);

const FILES = {
  payouts: ['payout_id', 'date', 'status', 'amount'],
  transactions: ['txn_id', 'payout_id', 'type', 'date', 'amount', 'fee', 'net', 'order_id', 'refund_id', 'related_id', 'description'],
  orders: ['order_id', 'name', 'date', 'subtotal', 'discounts', 'shipping', 'tax', 'total', 'gateways'],
  refunds: ['refund_id', 'order_id', 'date', 'amount', 'tax', 'shipping'],
} as const;
export const COLUMNS = FILES;

function read(dir: string, file: keyof typeof FILES): Record<string, string>[] {
  const path = join(dir, `${file}.csv`);
  if (!existsSync(path)) throw new Error(`Missing ${path}. Run \`settle sync\` for this source, or check books.yml's data folder.`);
  return readRecords(readFileSync(path, 'utf8'), FILES[file], path);
}

/** Reads and checks one source's files. Every problem names the file, row and column. */
export function loadSource(dir: string, source: string): SourceData {
  const at = (file: string, i: number) => `${join(dir, file)} row ${i + 2}`;
  const money = (v: string, where: string) => toCents(v, where);
  const check = <T>(schema: z.ZodType<T>, v: unknown, where: string): T => {
    const r = schema.safeParse(v);
    if (!r.success) throw new Error(`${where}: ${r.error.issues[0]?.message ?? 'invalid'}`);
    return r.data;
  };

  const payouts = read(dir, 'payouts').map((r, i): Payout => {
    const w = at('payouts.csv', i);
    return {
      source,
      id: check(z.string().min(1, 'payout_id is empty'), r.payout_id, w),
      date: check(date(w), r.date, w),
      status: check(z.enum(PAYOUT_STATUSES, { message: `status must be one of ${PAYOUT_STATUSES.join(', ')}` }), r.status, w),
      amount: money(r.amount!, `${w} amount`),
    };
  });

  const txns = read(dir, 'transactions').map((r, i): Txn => {
    const w = at('transactions.csv', i);
    const t: Txn = {
      source,
      id: check(z.string().min(1, 'txn_id is empty'), r.txn_id, w),
      payoutId: r.payout_id!,
      type: check(z.string().min(1, 'type is empty'), r.type, w),
      date: check(date(w), r.date, w),
      amount: money(r.amount!, `${w} amount`),
      fee: money(r.fee!, `${w} fee`),
      net: money(r.net!, `${w} net`),
      orderId: r.order_id!,
      refundId: r.refund_id!,
      relatedId: r.related_id!,
      description: r.description!,
    };
    if (t.amount - t.fee !== t.net) throw new Error(`${w}: amount - fee must equal net (${r.amount} - ${r.fee} != ${r.net})`);
    return t;
  });

  const orders = new Map<string, Order>();
  read(dir, 'orders').forEach((r, i) => {
    const w = at('orders.csv', i);
    const o: Order = {
      source,
      id: r.order_id!,
      name: r.name!,
      date: check(date(w), r.date, w),
      subtotal: money(r.subtotal!, `${w} subtotal`),
      discounts: money(r.discounts!, `${w} discounts`),
      shipping: money(r.shipping!, `${w} shipping`),
      tax: money(r.tax!, `${w} tax`),
      total: money(r.total!, `${w} total`),
      gateways: r.gateways!,
    };
    if (o.subtotal - o.discounts + o.shipping + o.tax !== o.total) {
      throw new Error(`${w}: subtotal - discounts + shipping + tax must equal total for order ${o.name}`);
    }
    orders.set(o.id, o);
  });

  const refunds = new Map<string, Refund>();
  read(dir, 'refunds').forEach((r, i) => {
    const w = at('refunds.csv', i);
    refunds.set(r.refund_id!, {
      source,
      id: r.refund_id!,
      orderId: r.order_id!,
      date: check(date(w), r.date, w),
      amount: money(r.amount!, `${w} amount`),
      tax: money(r.tax!, `${w} tax`),
      shipping: money(r.shipping!, `${w} shipping`),
    });
  });

  const ids = new Set(payouts.map((p) => p.id));
  if (ids.size !== payouts.length) throw new Error(`${join(dir, 'payouts.csv')}: duplicate payout_id`);
  for (const [i, t] of txns.entries()) {
    if (t.payoutId && !ids.has(t.payoutId)) throw new Error(`${at('transactions.csv', i)}: payout ${t.payoutId} is not in payouts.csv`);
  }
  const windowFile = join(dir, 'sync.json');
  let window: SourceData['window'] = null;
  if (existsSync(windowFile)) {
    const w = z.object({ from: date(windowFile), to: date(windowFile) }).safeParse(JSON.parse(readFileSync(windowFile, 'utf8')));
    if (!w.success) throw new Error(`${windowFile}: ${w.error.issues[0]?.message}`);
    window = w.data;
  }
  return { window, payouts, txns, orders, refunds };
}

export interface BankLine {
  id: string;
  date: string;
  amount: Cents;
  description: string;
}
