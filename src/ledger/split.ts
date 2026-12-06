/**
 * One payout -> one journal entry through the source's clearing account.
 *
 * The clearing account is debited with the payout's net; every balance
 * transaction in the payout is split into the categories it's made of:
 *
 *   charge            Cr sales (full price), Dr discounts, Cr shipping, Cr sales tax, Dr fees
 *   refund            Dr refunds (goods), Dr shipping, Dr sales tax (the refund's own tax), Dr fees
 *   dispute           Dr chargebacks, Dr fees (the chargeback fee)
 *   dispute_reversal  Cr chargebacks, Cr fees
 *   adjustment        Dr/Cr adjustments
 *   payout_failure    Cr clearing: a failed payout's money, already in clearing, leaving with this one
 *
 * When the bank deposit is recorded against the clearing account it nets to
 * zero, so the clearing balance at any month end is exactly the payouts still
 * in transit. Lines carry the transaction ids they came from.
 */
import { accountFor, type Account, type Books, type Category, type Source } from '../config.js';
import type { SettleException } from '../exceptions.js';
import { formatUsd, mulDiv, type Cents } from '../money.js';
import type { Order, Payout, Refund, SourceData, Txn } from '../model.js';

export interface Line {
  /** What the line is: 'Sales', 'Sales tax collected', 'Processing fees', ... */
  label: LineKind;
  category: Category;
  account: Account;
  /** Signed cents: positive is a debit, negative a credit. */
  amount: Cents;
  description: string;
  /** Balance transaction ids behind this line. */
  txns: string[];
}

/** One transaction's part of one line. A line's amount is the sum of its splits. */
export interface Split {
  journalNo: string;
  txnId: string;
  txnType: string;
  orderId: string;
  label: LineKind;
  category: Category;
  amount: Cents;
}

export interface Entry {
  journalNo: string;
  source: string;
  payoutId: string;
  date: string;
  memo: string;
  lines: Line[];
  /** True when a 'hold' exception stops this entry from being exported. */
  held: boolean;
}

/** Each line kind, in the order it's written. Category + label identify a line. */
const LINE_KINDS = [
  ['clearing', 'Payout'],
  ['sales', 'Sales'],
  ['discounts', 'Discounts'],
  ['shipping', 'Shipping charged'],
  ['sales_tax', 'Sales tax collected'],
  ['refunds', 'Refunds'],
  ['shipping', 'Shipping refunded'],
  ['sales_tax', 'Sales tax refunded'],
  ['fees', 'Processing fees'],
  ['chargebacks', 'Chargebacks'],
  ['fees', 'Chargeback fees'],
  ['chargebacks', 'Chargebacks won'],
  ['fees', 'Chargeback fees returned'],
  ['adjustments', 'Adjustments'],
  ['clearing', 'Returned from failed payout'],
] as const satisfies readonly (readonly [Category, string])[];
export type LineKind = (typeof LINE_KINDS)[number][1];

/** Journal number keyed by the payout id: the code plus the id (Stripe ids: their last 12 characters). Max 21 characters. */
export function journalNo(source: Source, payoutId: string): string {
  const key = payoutId.replace(/^gid:\/\/shopify\/ShopifyPaymentsPayout\//, '').replace(/^po_/, '');
  const short = key.length > 16 ? key.slice(-12) : key;
  return `${source.code}-${short}`;
}

/** Charge amount split by its order's make-up: exact when the charge is the whole order, in proportion otherwise. */
export function splitCharge(amount: Cents, o: Order): { sales: Cents; discounts: Cents; shipping: Cents; tax: Cents } {
  if (amount === o.total) return { sales: o.subtotal, discounts: o.discounts, shipping: o.shipping, tax: o.tax };
  if (o.total <= 0) return { sales: amount, discounts: 0, shipping: 0, tax: 0 };
  const tax = mulDiv(o.tax, amount, o.total);
  const shipping = mulDiv(o.shipping, amount, o.total);
  const discounts = mulDiv(o.discounts, amount, o.total);
  // Sales takes the rounding, so the four parts add back to the charge exactly.
  return { sales: amount - tax - shipping + discounts, discounts, shipping, tax };
}

interface Ctx {
  books: Books;
  source: Source;
  data: SourceData;
}

export function buildEntry(ctx: Ctx, payout: Payout, txns: Txn[]): { entry: Entry; splits: Split[]; exceptions: SettleException[] } {
  const { source, data } = ctx;
  const no = journalNo(source, payout.id);
  const sums = new Map<LineKind, { amount: Cents; txns: string[]; orders: Set<string> }>();
  const splits: Split[] = [];
  const exceptions: SettleException[] = [];
  const ex = (e: Omit<SettleException, 'source' | 'payoutId'>) => exceptions.push({ source: source.id, payoutId: payout.id, ...e });
  const category = new Map<LineKind, Category>(LINE_KINDS.map(([c, l]) => [l, c]));
  const add = (kind: LineKind, amount: Cents, t: Txn) => {
    if (amount === 0) return;
    const s = sums.get(kind) ?? { amount: 0, txns: [], orders: new Set<string>() };
    s.amount += amount;
    if (s.txns[s.txns.length - 1] !== t.id) s.txns.push(t.id);
    if (t.orderId) s.orders.add(t.orderId);
    sums.set(kind, s);
    splits.push({ journalNo: no, txnId: t.id, txnType: t.type, orderId: t.orderId, label: kind, category: category.get(kind)!, amount });
  };
  const orderName = (t: Txn) => data.orders.get(t.orderId)?.name ?? (t.orderId || 'no order');
  /** A dispute's fee: in the transaction (Stripe) or a chargeback_fee transaction of its own (Shopify). */
  const feeOf = (t: Txn) => t.fee || -(txns.find((f) => f.type === 'chargeback_fee' && t.relatedId && f.relatedId === t.relatedId)?.amount ?? 0);

  for (const t of txns) {
    switch (t.type) {
      case 'charge': {
        const o = data.orders.get(t.orderId);
        if (!o) {
          const asSales = source.charges_without_order === 'sales';
          ex({
            kind: 'charge_without_order',
            severity: asSales ? 'review' : 'hold',
            refs: [t.id, t.orderId].filter(Boolean),
            date: t.date,
            amount: t.amount,
            message: t.orderId
              ? `Charge ${t.id} for ${formatUsd(t.amount)} points at order ${t.orderId}, which isn't in orders.csv, so its sales tax can't be split out.${asSales ? ' Booked in full to Sales.' : ''}`
              : `Charge ${t.id} for ${formatUsd(t.amount)} has no order or invoice behind it${t.description ? ` ("${t.description}")` : ''}, so its sales tax can't be split out.${asSales ? ' Booked in full to Sales.' : ''}`,
            action: t.orderId
              ? 'Sync orders again (or widen --since) so the order is read, then re-run plan.'
              : asSales
                ? 'If the sale carried sales tax, move that part to the sales tax account after import.'
                : "If this source takes payments without invoices (Checkout, Payment Links), set charges_without_order: sales for it in books.yml, or add the sale's tax by hand.",
          });
          add('Sales', -t.amount, t);
        } else {
          if (t.amount !== o.total) {
            if (t.amount > o.total || t.amount <= 0) {
              ex({
                kind: 'charge_order_mismatch',
                severity: 'hold',
                refs: [t.id, o.id],
                date: t.date,
                amount: t.amount,
                message: `Charge ${t.id} is ${formatUsd(t.amount)} but order ${o.name} totals ${formatUsd(o.total)}.`,
                action: 'Check the order in the processor: an edit after payment, or a second charge recorded on the wrong order.',
              });
            } else {
              ex({
                kind: 'partial_payment',
                severity: 'info',
                refs: [t.id, o.id],
                date: t.date,
                amount: t.amount,
                message: `Order ${o.name} totals ${formatUsd(o.total)}; this charge paid ${formatUsd(t.amount)} of it (the rest another way, e.g. a gift card). Split in proportion.`,
                action: 'Nothing, unless the other payment method should be booked differently.',
              });
            }
          }
          const s = splitCharge(t.amount, o);
          add('Sales', -s.sales, t);
          add('Discounts', s.discounts, t);
          add('Shipping charged', -s.shipping, t);
          add('Sales tax collected', -s.tax, t);
        }
        add('Processing fees', t.fee, t);
        break;
      }
      case 'refund': {
        const paid = -t.amount; // money back to the customer, as a positive number
        const r: Refund | undefined = data.refunds.get(t.refundId);
        const o = data.orders.get(t.orderId || r?.orderId || '');
        let tax = 0;
        let shipping = 0;
        if (r && r.amount === paid) {
          tax = r.tax;
          shipping = r.shipping;
        } else if (o && o.total > 0) {
          // No refund record matching this amount: take tax and shipping in the order's proportions.
          tax = mulDiv(o.tax, paid, o.total);
          shipping = mulDiv(o.shipping, paid, o.total);
        } else {
          ex({
            kind: 'refund_without_order',
            severity: 'review',
            refs: [t.id, t.orderId, t.refundId].filter(Boolean),
            date: t.date,
            amount: t.amount,
            message: `Refund ${t.id} for ${formatUsd(paid)} has no order or invoice behind it${t.description ? ` ("${t.description}")` : ''}. Booked in full to Refunds; no sales tax taken out.`,
            action: 'Find what was refunded. If the original sale carried sales tax, move that part to the sales tax account after import.',
          });
        }
        add('Refunds', paid - tax - shipping, t);
        add('Shipping refunded', shipping, t);
        add('Sales tax refunded', tax, t);
        add('Processing fees', t.fee, t);
        break;
      }
      case 'dispute': {
        add('Chargebacks', -t.amount, t);
        add('Chargeback fees', t.fee, t);
        ex({
          kind: 'chargeback',
          severity: 'review',
          refs: [t.id, t.orderId].filter(Boolean),
          date: t.date,
          amount: t.net,
          message: `Chargeback on order ${orderName(t)}: ${formatUsd(-t.amount)} withdrawn${feeOf(t) ? ` plus a ${formatUsd(feeOf(t))} fee` : ''}${t.description ? ` (${t.description.replace(/^Chargeback: /, '')})` : ''}.`,
          action: 'Respond with evidence in the processor before the deadline. If it is won, the money comes back as a reversal and settle books it.',
        });
        break;
      }
      case 'dispute_reversal': {
        add('Chargebacks won', -t.amount, t);
        add('Chargeback fees returned', t.fee, t);
        ex({
          kind: 'chargeback_won',
          severity: 'info',
          refs: [t.id, t.relatedId, t.orderId].filter(Boolean),
          date: t.date,
          amount: t.net,
          message: `Chargeback on order ${orderName(t)} was won: ${formatUsd(t.amount)} returned${t.fee ? ` with the ${formatUsd(-t.fee)} fee` : ''}${t.relatedId ? ` (dispute ${t.relatedId})` : ''}.`,
          action: 'Nothing; booked against Chargebacks and Fees.',
        });
        break;
      }
      case 'chargeback_fee': {
        add('Chargeback fees', -t.amount, t);
        add('Processing fees', t.fee, t);
        break;
      }
      case 'processor_fee': {
        add('Processing fees', -t.amount, t);
        add('Processing fees', t.fee, t);
        break;
      }
      case 'chargeback_fee_refund': {
        add('Chargeback fees returned', -t.amount, t);
        add('Processing fees', t.fee, t);
        break;
      }
      case 'adjustment': {
        add('Adjustments', -t.amount, t);
        add('Processing fees', t.fee, t);
        break;
      }
      case 'payout_failure': {
        add('Returned from failed payout', -t.amount, t);
        add('Processing fees', t.fee, t);
        break;
      }
      default: {
        add('Adjustments', -t.amount, t);
        add('Processing fees', t.fee, t);
        ex({
          kind: 'unknown_type',
          severity: 'review',
          refs: [t.id],
          date: t.date,
          amount: t.amount,
          message: `Transaction ${t.id} has type '${t.type}', which settle doesn't book on its own. ${formatUsd(t.net)} went to Adjustments.`,
          action: 'Look it up in the processor and move it to the right account after import (or ask for the type to be supported).',
        });
      }
    }
  }

  const net = txns.reduce((s, t) => s + t.net, 0);
  if (net !== payout.amount) {
    ex({
      kind: 'payout_total',
      severity: 'hold',
      refs: [payout.id],
      date: payout.date,
      amount: payout.amount - net,
      message: `Payout ${payout.id} is ${formatUsd(payout.amount)} but its ${txns.length} transactions net to ${formatUsd(net)} (${formatUsd(payout.amount - net)} unaccounted for).`,
      action: 'Sync the payout again; a transaction is missing from transactions.csv.',
    });
  }

  const lines: Line[] = [{ label: 'Payout', category: 'clearing', account: source.clearing, amount: net, description: '', txns: [] }];
  for (const [category, label] of LINE_KINDS) {
    if (label === 'Payout') continue;
    const s = sums.get(label);
    if (!s || s.amount === 0) continue;
    lines.push({ label, category, account: accountFor(ctx.books, source, category), amount: s.amount, description: describe(label, s.txns.length, s.orders.size, txns, s.txns), txns: s.txns });
  }
  lines[0]!.description = `${source.name} payout ${payout.id}`;
  lines[0]!.txns = txns.map((t) => t.id);

  const total = lines.reduce((s, l) => s + l.amount, 0);
  if (total !== 0) throw new Error(`Entry for payout ${payout.id} doesn't balance (${total} cents); this is a bug in settle.`);

  const held = exceptions.some((e) => e.severity === 'hold');
  return {
    splits,
    entry: {
      journalNo: no,
      source: source.id,
      payoutId: payout.id,
      date: payout.date,
      memo: `${source.kind === 'stripe' ? 'Stripe' : 'Shopify Payments'} payout ${payout.id}, ${source.name}`,
      lines,
      held,
    },
    exceptions,
  };
}

function describe(label: LineKind, nTxns: number, nOrders: number, all: Txn[], ids: string[]): string {
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  switch (label) {
    case 'Sales':
    case 'Discounts':
    case 'Shipping charged':
    case 'Sales tax collected':
      return `${label}, ${n(nOrders || nTxns, 'order')}`;
    case 'Refunds':
    case 'Shipping refunded':
    case 'Sales tax refunded':
      return `${label}, ${n(nTxns, 'refund')}`;
    case 'Processing fees':
      return `${label}, ${n(nTxns, 'transaction')}`;
    case 'Chargebacks':
    case 'Chargebacks won':
    case 'Chargeback fees':
    case 'Chargeback fees returned':
      return `${label}, ${n(nTxns, 'dispute')}`;
    case 'Returned from failed payout': {
      const related = all.filter((t) => ids.includes(t.id)).map((t) => t.relatedId).filter(Boolean);
      return `${label}${related.length ? ` ${related.join(', ')}` : ''}`;
    }
    default: {
      const descs = [...new Set(all.filter((t) => ids.includes(t.id)).map((t) => t.description).filter(Boolean))];
      return descs.length ? `${label}: ${descs.join('; ')}` : label;
    }
  }
}

/** Entries for every payout of a source, with the exceptions found on the way. */
export function buildEntries(ctx: Ctx, payouts: Payout[]): { entries: Entry[]; splits: Map<string, Split[]>; exceptions: SettleException[] } {
  const byPayout = new Map<string, Txn[]>();
  for (const t of ctx.data.txns) {
    if (!t.payoutId) continue;
    const list = byPayout.get(t.payoutId) ?? [];
    list.push(t);
    byPayout.set(t.payoutId, list);
  }
  const entries: Entry[] = [];
  const splits = new Map<string, Split[]>();
  const exceptions: SettleException[] = [];
  for (const p of payouts) {
    const r = buildEntry(ctx, p, byPayout.get(p.id) ?? []);
    entries.push(r.entry);
    splits.set(r.entry.journalNo, r.splits);
    exceptions.push(...r.exceptions);
  }
  return { entries, splits, exceptions };
}
