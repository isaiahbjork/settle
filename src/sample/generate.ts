/**
 * Three months of sample data (2026-09-01 to 2026-11-30) from a fixed seed:
 * orders, refunds, balance transactions and payouts for three Shopify Payments
 * stores and a Stripe subscription account, the bank statement they pay into,
 * and the QuickBooks chart of accounts. Same seed, same files, on every machine.
 *
 * Things go wrong on purpose, for the plan and tie-out to find without being told:
 *   - a Dew Theory payout (Nov 18) that never reaches the bank
 *   - a Tangent Tonic payout (Oct 14) that arrives $18.75 short
 *   - a Stripe refund (Nov 9) of a phone order charged by hand, with no invoice
 *   - a Dew Theory chargeback (Nov 12), still open, and a Hearthwood one (Sep 22) won on Oct 20
 *   - a Stripe payout due Oct 13 that fails, and comes back in the Oct 15 one
 *   - two Shopify payouts (Nov 20) that the bank lists as one deposit
 *   - a Shopify Capital advance (Oct 21) that looks like a payout and isn't
 *   - orders paid partly by gift card, wholly by gift card, or through PayPal
 */
import { addBusinessDays, addDays, isBusinessDay, weekday } from '../dates.js';
import { toCsv } from '../io/csv.js';
import { toDecimal } from '../money.js';
import { Random } from './random.js';
import { CLUB, SHOPIFY_STORES, type ShopifyStore } from './stores.js';

export const SAMPLE = {
  start: '2026-09-01',
  end: '2026-11-30',
  statementEnd: '2026-12-04',
  seed: 20261130,
} as const;

interface Order {
  id: string;
  name: string;
  date: string;
  subtotal: number;
  discounts: number;
  shipping: number;
  tax: number;
  total: number;
  gateways: string;
  /** Tax as a share of the taxable amount, kept for partial refunds. */
  rate: number;
  lines: number[];
}
interface Refund {
  id: string;
  orderId: string;
  date: string;
  amount: number;
  tax: number;
  shipping: number;
}
interface Txn {
  id: string;
  payoutId: string;
  type: string;
  date: string;
  availableOn: string;
  amount: number;
  fee: number;
  orderId: string;
  refundId: string;
  relatedId: string;
  description: string;
}
interface Payout {
  id: string;
  date: string;
  status: 'paid' | 'failed';
  amount: number;
  /** When it reaches the bank; null if it never does. */
  deposit: string | null;
}
interface BankLine {
  date: string;
  amount: number;
  name: string;
  memo: string;
}

export interface SourceFiles {
  payouts: Payout[];
  txns: Txn[];
  orders: Order[];
  refunds: Refund[];
}

const days = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
const fee = (amount: number, pct: number, fixed: number) => Math.round(amount * pct) + fixed;
const base62 = (rng: Random, n: number) => Array.from({ length: n }, () => '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[rng.int(0, 61)]).join('');

/** Pays out every business day whatever became available, Shopify- and Stripe-style. */
function payOut(
  txns: Txn[],
  firstDay: string,
  lastDay: string,
  newId: () => string,
  depositDay: (payoutDate: string) => string | null,
  hook?: (day: string, payout: Payout | null, add: (t: Txn) => void) => void,
): Payout[] {
  const payouts: Payout[] = [];
  const pending = [...txns].sort((a, b) => a.availableOn.localeCompare(b.availableOn) || a.id.localeCompare(b.id));
  for (const day of days(firstDay, lastDay)) {
    if (!isBusinessDay(day)) continue;
    hook?.(day, null, (t) => {
      txns.push(t);
      pending.push(t);
    });
    const due = pending.filter((t) => !t.payoutId && t.availableOn <= day);
    const net = due.reduce((s, t) => s + t.amount - t.fee, 0);
    if (!due.length || net <= 0) continue; // a negative balance waits for more sales
    const p: Payout = { id: newId(), date: day, status: 'paid', amount: net, deposit: depositDay(day) };
    for (const t of due) t.payoutId = p.id;
    payouts.push(p);
    hook?.(day, p, (t) => {
      txns.push(t);
      pending.push(t);
    });
  }
  return payouts;
}

function shopifyStore(store: ShopifyStore, rng: Random, seq: { order: number; txn: number; payout: number; refund: number }): SourceFiles {
  const orders: Order[] = [];
  const refunds: Refund[] = [];
  const txns: Txn[] = [];
  const txnId = () => String(2_400_000_000 + ++seq.txn * 7);
  const charge = (o: Order, amount: number, pos: boolean) =>
    txns.push({
      id: txnId(),
      payoutId: '',
      type: 'charge',
      date: o.date,
      availableOn: addBusinessDays(o.date, 2),
      amount,
      fee: pos ? fee(amount, 0.027, 0) : fee(amount, 0.029, 30),
      orderId: o.id,
      refundId: '',
      relatedId: '',
      description: '',
    });

  for (const day of days(SAMPLE.start, SAMPLE.end)) {
    const dow = (weekday(day) + 6) % 7;
    const n = rng.poisson(store.ordersPerDay * store.weekday[dow]! * rng.jitter(0.12));
    for (let k = 0; k < n; k++) {
      const lines: number[] = [];
      const count = 1 + (rng.chance(0.35) ? 1 : 0) + (rng.chance(0.1) ? 1 : 0);
      for (let i = 0; i < count; i++) lines.push(rng.weighted(store.products, (p) => p.weight).price * (rng.chance(0.2) ? 2 : 1));
      const subtotal = lines.reduce((a, b) => a + b, 0);
      const discounts = rng.chance(store.discountRate) ? Math.round((subtotal * rng.pick([10, 15, 20])) / 100) : 0;
      const pos = rng.chance(store.posShare);
      const shipping = pos || subtotal - discounts >= store.freeShippingOver ? 0 : store.shippingFee;
      const rate = pos ? 0.07 : rng.weighted(store.taxRates, (r) => r[1])[0];
      const tax = Math.round((subtotal - discounts) * rate);
      const total = subtotal - discounts + shipping + tax;
      const r = rng.next();
      const gateways = pos || r < 0.885 ? 'shopify_payments' : r < 0.962 ? 'paypal' : r < 0.992 ? 'gift_card' : 'gift_card+shopify_payments';
      seq.order++;
      const o: Order = { id: String(6_100_000_000_000 + seq.order * 13), name: `#${1000 + seq.order}`, date: day, subtotal, discounts, shipping, tax, total, gateways, rate, lines };
      orders.push(o);
      if (gateways === 'shopify_payments') charge(o, total, pos);
      if (gateways === 'gift_card+shopify_payments') charge(o, total - Math.min(2500, Math.floor(total / 2)), false);

      if (rng.chance(store.refundRate) && gateways !== 'gift_card+shopify_payments') {
        const date = addDays(day, rng.int(3, 20));
        if (date > SAMPLE.end) continue;
        const full = rng.chance(0.6) || lines.length === 1;
        let amount: number, rtax: number, rship: number;
        if (full) [amount, rtax, rship] = [total, tax, shipping];
        else {
          const line = lines[0]!;
          const goods = line - Math.round((discounts * line) / subtotal);
          rtax = Math.round(goods * rate);
          rship = 0;
          amount = goods + rtax;
        }
        const refund: Refund = { id: String(9_800_000_000 + ++seq.refund * 11), orderId: o.id, date, amount, tax: rtax, shipping: rship };
        refunds.push(refund);
        if (gateways === 'shopify_payments') {
          txns.push({ id: txnId(), payoutId: '', type: 'refund', date, availableOn: date, amount: -amount, fee: 0, orderId: o.id, refundId: refund.id, relatedId: '', description: '' });
        }
      }
    }
  }
  return { orders, refunds, txns, payouts: [] };
}

export interface Sample {
  sources: Map<string, SourceFiles>;
  bank: BankLine[];
}

export function generateSample(): Sample {
  const rng = new Random(SAMPLE.seed);
  const seq = { order: 0, txn: 0, payout: 0, refund: 0 };
  const sources = new Map<string, SourceFiles>();
  const bank: BankLine[] = [];
  const shopifyDeposit = (store: string) => (d: string): string | null => {
    if (store === 'dew-theory' && d === '2026-11-18') return null; // never arrives
    if (d === '2026-11-20' && store !== 'dew-theory') return '2026-11-23'; // both land as one line; see the bank below
    return addBusinessDays(d, rng.chance(0.85) ? 1 : 2);
  };

  for (const store of SHOPIFY_STORES) {
    const files = shopifyStore(store, new Random(SAMPLE.seed + store.id.length * 7919), seq);
    // The day's largest card order with no refund: the one the chargeback is about.
    const paidByCard = (date: string) =>
      files.orders
        .filter((o) => o.date === date && o.gateways === 'shopify_payments' && !files.refunds.some((r) => r.orderId === o.id))
        .sort((a, b) => b.total - a.total)[0]!;
    const extra: Txn[] = [];
    const txnId = () => String(2_400_000_000 + ++seq.txn * 7);
    if (store.id === 'hearthwood') {
      const o = paidByCard('2026-09-10');
      // Shopify withdraws the disputed amount and its $15 fee as two transactions, and returns both when the dispute is won.
      const dispute: Txn = { id: txnId(), payoutId: '', type: 'dispute', date: '2026-09-22', availableOn: '2026-09-22', amount: -o.total, fee: 0, orderId: o.id, refundId: '', relatedId: '97100411', description: 'Chargeback: product not received' };
      extra.push(
        dispute,
        { id: txnId(), payoutId: '', type: 'chargeback_fee', date: '2026-09-22', availableOn: '2026-09-22', amount: -1500, fee: 0, orderId: o.id, refundId: '', relatedId: dispute.relatedId, description: 'Chargeback fee' },
        { id: txnId(), payoutId: '', type: 'dispute_reversal', date: '2026-10-20', availableOn: '2026-10-20', amount: o.total, fee: 0, orderId: o.id, refundId: '', relatedId: dispute.relatedId, description: 'Chargeback won' },
        { id: txnId(), payoutId: '', type: 'chargeback_fee_refund', date: '2026-10-20', availableOn: '2026-10-20', amount: 1500, fee: 0, orderId: o.id, refundId: '', relatedId: dispute.relatedId, description: 'Chargeback fee returned' },
      );
    }
    if (store.id === 'dew-theory') {
      const o = paidByCard('2026-10-28');
      const dispute: Txn = { id: txnId(), payoutId: '', type: 'dispute', date: '2026-11-12', availableOn: '2026-11-12', amount: -o.total, fee: 0, orderId: o.id, refundId: '', relatedId: '97100587', description: 'Chargeback: fraudulent' };
      extra.push(dispute, { id: txnId(), payoutId: '', type: 'chargeback_fee', date: '2026-11-12', availableOn: '2026-11-12', amount: -1500, fee: 0, orderId: o.id, refundId: '', relatedId: dispute.relatedId, description: 'Chargeback fee' });
    }
    if (store.id === 'tangent-tonic') {
      extra.push({ id: txnId(), payoutId: '', type: 'adjustment', date: '2026-11-05', availableOn: '2026-11-05', amount: 985, fee: 0, orderId: '', refundId: '', relatedId: '', description: 'Processing fee refund' });
    }
    files.txns.push(...extra);
    files.payouts = payOut(files.txns, SAMPLE.start, '2026-12-02', () => String(121_000_000 + ++seq.payout * 17), shopifyDeposit(store.id));
    sources.set(store.id, files);
  }

  // ---- Hearthwood Coffee Club on Stripe
  {
    const r = new Random(SAMPLE.seed + 101);
    const orders: Order[] = [];
    const txns: Txn[] = [];
    const refunds: Refund[] = [];
    const members: { plan: (typeof CLUB.plans)[number]; day: number; rate: number }[] = [];
    for (let i = 0; i < CLUB.members; i++) members.push({ plan: r.weighted(CLUB.plans, (p) => p.weight), day: r.int(1, 28), rate: r.weighted(CLUB.taxRates, (t) => t[1])[0] });
    let invoiceNo = 4100;
    const stripeId = (prefix: string) => `${prefix}_1S${base62(r, 22)}`;
    const bill = (day: string, m: (typeof members)[number], welcome: boolean) => {
      const subtotal = m.plan.price;
      const discounts = welcome ? Math.round(subtotal * CLUB.welcomeDiscount) : 0;
      const tax = Math.round((subtotal - discounts) * m.rate);
      const total = subtotal - discounts + m.plan.shipping + tax;
      const o: Order = { id: stripeId('in'), name: `HCC-${++invoiceNo}`, date: day, subtotal, discounts, shipping: m.plan.shipping, tax, total, gateways: 'stripe', rate: m.rate, lines: [subtotal] };
      orders.push(o);
      txns.push({ id: stripeId('txn'), payoutId: '', type: 'charge', date: day, availableOn: addBusinessDays(day, 2), amount: total, fee: fee(total, 0.029, 30), orderId: o.id, refundId: '', relatedId: '', description: m.plan.name });
      return o;
    };
    for (const day of days(SAMPLE.start, SAMPLE.end)) {
      const dom = Number(day.slice(8));
      for (let i = members.length - 1; i >= 0; i--) {
        const m = members[i]!;
        if (m.day !== dom) continue;
        if (r.chance(CLUB.monthlyChurn)) {
          members.splice(i, 1);
          continue;
        }
        const o = bill(day, m, false);
        if (r.chance(0.008)) {
          const date = addDays(day, r.int(2, 9));
          if (date <= SAMPLE.end) {
            const refund: Refund = { id: stripeId('re'), orderId: o.id, date, amount: o.total, tax: o.tax, shipping: o.shipping };
            refunds.push(refund);
            txns.push({ id: stripeId('txn'), payoutId: '', type: 'refund', date, availableOn: date, amount: -o.total, fee: 0, orderId: o.id, refundId: refund.id, relatedId: '', description: 'Subscription refund' });
          }
        }
      }
      for (let k = r.poisson(CLUB.newPerDay); k > 0; k--) {
        const m = { plan: r.weighted(CLUB.plans, (p) => p.weight), day: Math.min(dom, 28), rate: r.weighted(CLUB.taxRates, (t) => t[1])[0] };
        members.push(m);
        bill(day, m, true);
      }
    }
    // A grinder sold over the phone in August, charged by hand in the Stripe dashboard (no invoice), refunded in November.
    txns.push({ id: stripeId('txn'), payoutId: '', type: 'refund', date: '2026-11-09', availableOn: '2026-11-09', amount: -6500, fee: 0, orderId: '', refundId: stripeId('re'), relatedId: '', description: 'Refund: Hand Burr Grinder, phone order 08/20' });

    // Created Oct 9 (due at the bank Oct 13), rejected by the bank; Stripe returns the money on Oct 14 and it leaves in that day's payout.
    const state: { failed?: Payout } = {};
    const payouts = payOut(
      txns,
      SAMPLE.start,
      '2026-12-01',
      () => stripeId('po'),
      (d) => d,
      (day, p, add) => {
        if (p && day === '2026-10-09') {
          p.status = 'failed';
          p.deposit = null;
          state.failed = p;
        }
        if (!p && day === '2026-10-14' && state.failed) {
          add({ id: stripeId('txn'), payoutId: '', type: 'payout_failure', date: day, availableOn: day, amount: state.failed.amount, fee: 0, orderId: '', refundId: '', relatedId: state.failed.id, description: 'Payout failed: could_not_process' });
        }
      },
    );
    // Stripe dates a payout by its arrival at the bank: one business day after it's created.
    for (const p of payouts) {
      p.date = addBusinessDays(p.date, 1);
      if (p.deposit) p.deposit = r.chance(0.95) ? p.date : addBusinessDays(p.date, 1);
    }
    sources.set(CLUB.id, { orders, refunds, txns, payouts });
  }

  // ---- the bank: payouts as they arrived, plus the company's other activity
  const tangentShort = sources.get('tangent-tonic')!.payouts.find((p) => p.date === '2026-10-14')!;
  const combined: Payout[] = [];
  for (const [id, files] of sources) {
    for (const p of files.payouts) {
      if (!p.deposit || p.deposit > SAMPLE.statementEnd) continue;
      if (p.date === '2026-11-20' && (id === 'hearthwood' || id === 'tangent-tonic')) {
        combined.push(p);
        continue;
      }
      const amount = p === tangentShort ? p.amount - 1875 : p.amount;
      bank.push(id === CLUB.id ? { date: p.deposit, amount, name: 'STRIPE TRANSFER', memo: `ST-${p.id.slice(-8).toUpperCase()}` } : { date: p.deposit, amount, name: 'SHOPIFY TRANSFER', memo: 'PAYOUT' });
    }
  }
  bank.push({ date: '2026-11-23', amount: combined.reduce((s, p) => s + p.amount, 0), name: 'SHOPIFY TRANSFER', memo: 'PAYOUT' });
  bank.push({ date: '2026-10-21', amount: 1_500_000, name: 'SHOPIFY CAPITAL', memo: 'ADVANCE' });

  const o = new Random(SAMPLE.seed + 202);
  for (const day of days(SAMPLE.start, SAMPLE.statementEnd)) {
    if (!isBusinessDay(day)) continue;
    const dom = Number(day.slice(8));
    if (dom <= 3 && !bank.some((b) => b.name === 'BRIGHTWATER PROPERTIES' && b.date.slice(0, 7) === day.slice(0, 7))) bank.push({ date: day, amount: -480000, name: 'BRIGHTWATER PROPERTIES', memo: 'RENT' });
    if (weekday(day) === 5 && Math.floor(dom / 7) % 2 === 0) bank.push({ date: day, amount: -Math.round(o.normal(1_840_000, 60_000)), name: 'PAYROLL', memo: 'NET PAY' });
    if (weekday(day) === 2) bank.push({ date: day, amount: Math.round(o.normal(185_000, 40_000)), name: 'ACH CREDIT', memo: o.pick(['JUNIPER AND RYE CAFE', 'LOWLIGHT COFFEE BAR', 'SALTWATER SPA', 'NORTHSIDE GROCERS', 'BLUE FERN MARKET']) });
    if (weekday(day) === 4 && o.chance(0.5)) bank.push({ date: day, amount: -Math.round(o.normal(420_000, 120_000)), name: 'ACH DEBIT', memo: o.pick(['GREEN COFFEE IMPORTS', 'CAN AND LABEL SUPPLY', 'PACKAGING SUPPLY CO']) });
    if (dom >= 14 && dom <= 16 && !bank.some((b) => b.name === 'SHOPIFY BILLING' && b.date.slice(0, 7) === day.slice(0, 7))) bank.push({ date: day, amount: -117700, name: 'SHOPIFY BILLING', memo: 'APP AND PLAN CHARGES' });
    if (dom >= 24 && dom <= 26 && !bank.some((b) => b.name === 'CARD PAYMENT' && b.date.slice(0, 7) === day.slice(0, 7))) bank.push({ date: day, amount: -Math.round(o.normal(960_000, 150_000)), name: 'CARD PAYMENT', memo: 'BUSINESS CARD' });
  }
  bank.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  return { sources, bank };
}

// ---------------------------------------------------------------- files

/** Relative path -> file contents, for data/sample/. */
export function sampleFiles(sample: Sample = generateSample()): Map<string, string> {
  const files = new Map<string, string>();
  const d = toDecimal;
  for (const [id, s] of sample.sources) {
    files.set(`${id}/payouts.csv`, toCsv(['payout_id', 'date', 'status', 'amount'], s.payouts.map((p) => ({ payout_id: p.id, date: p.date, status: p.status, amount: d(p.amount) }))));
    const txns = [...s.txns].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    files.set(
      `${id}/transactions.csv`,
      toCsv(
        ['txn_id', 'payout_id', 'type', 'date', 'amount', 'fee', 'net', 'order_id', 'refund_id', 'related_id', 'description'],
        txns.map((t) => ({ txn_id: t.id, payout_id: t.payoutId, type: t.type, date: t.date, amount: d(t.amount), fee: d(t.fee), net: d(t.amount - t.fee), order_id: t.orderId, refund_id: t.refundId, related_id: t.relatedId, description: t.description })),
      ),
    );
    files.set(
      `${id}/orders.csv`,
      toCsv(
        ['order_id', 'name', 'date', 'subtotal', 'discounts', 'shipping', 'tax', 'total', 'gateways'],
        s.orders.map((o) => ({ order_id: o.id, name: o.name, date: o.date, subtotal: d(o.subtotal), discounts: d(o.discounts), shipping: d(o.shipping), tax: d(o.tax), total: d(o.total), gateways: o.gateways })),
      ),
    );
    files.set(`${id}/sync.json`, JSON.stringify({ from: SAMPLE.start, to: SAMPLE.end }) + '\n');
    files.set(
      `${id}/refunds.csv`,
      toCsv(['refund_id', 'order_id', 'date', 'amount', 'tax', 'shipping'], [...s.refunds].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)).map((r) => ({ refund_id: r.id, order_id: r.orderId, date: r.date, amount: d(r.amount), tax: d(r.tax), shipping: d(r.shipping) }))),
    );
  }
  files.set('bank/operating-checking.ofx', ofx(sample.bank));
  files.set('books/account-list.csv', ACCOUNT_LIST);
  return files;
}

function ofx(lines: BankLine[]): string {
  const ymd = (d: string) => d.replaceAll('-', '');
  const opening = 6_412_388;
  const balance = lines.reduce((s, l) => s + l.amount, opening);
  const body = lines
    .map((l, i) => `<STMTTRN><TRNTYPE>${l.amount < 0 ? 'DEBIT' : 'CREDIT'}<DTPOSTED>${ymd(l.date)}120000<TRNAMT>${toDecimal(l.amount)}<FITID>${ymd(l.date)}${String(i + 1).padStart(4, '0')}<NAME>${l.name}<MEMO>${l.memo}</STMTTRN>`)
    .join('\n');
  return [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    'SECURITY:NONE',
    'ENCODING:USASCII',
    'CHARSET:1252',
    'COMPRESSION:NONE',
    'OLDFILEUID:NONE',
    'NEWFILEUID:NONE',
    '',
    '<OFX>',
    '<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20261205090000<LANGUAGE>ENG</SONRS></SIGNONMSGSRSV1>',
    '<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>',
    '<STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>000000000<ACCTID>XXXXXX4821<ACCTTYPE>CHECKING</BANKACCTFROM>',
    `<BANKTRANLIST><DTSTART>${ymd(SAMPLE.start)}<DTEND>${ymd(SAMPLE.statementEnd)}`,
    body,
    '</BANKTRANLIST>',
    `<LEDGERBAL><BALAMT>${toDecimal(balance)}<DTASOF>${ymd(SAMPLE.statementEnd)}</LEDGERBAL>`,
    '</STMTRS></STMTTRNRS></BANKMSGSRSV1>',
    '</OFX>',
    '',
  ].join('\n');
}

/** The company's QuickBooks Account List report, exported to CSV (title rows and footer as QuickBooks writes them). */
const ACCOUNT_LIST = `Hearthwood Brands
Account List
"December 5, 2026"

Account,Type,Detail type,Description,Balance
Operating Checking,Bank,Checking,Main operating account,
Payment Processor Clearing,Other Current Asset,Other Current Assets,Payouts on their way to the bank,
Payment Processor Clearing:Shopify Payments - Hearthwood,Other Current Asset,Other Current Assets,,
Payment Processor Clearing:Shopify Payments - Dew Theory,Other Current Asset,Other Current Assets,,
Payment Processor Clearing:Shopify Payments - Tangent Tonic,Other Current Asset,Other Current Assets,,
Payment Processor Clearing:Stripe - Coffee Club,Other Current Asset,Other Current Assets,,
Inventory Asset,Other Current Asset,Inventory,,
Business Card,Credit Card,Credit Card,,
Sales Tax Payable,Other Current Liability,Sales Tax Payable,Managed by automated sales tax,
Sales Tax Collected - Online,Other Current Liability,Other Current Liabilities,Collected through Shopify Payments and Stripe,
Shopify Capital Advance,Long Term Liability,Notes Payable,,
Sales,Income,Sales of Product Income,,
Sales:Discounts,Income,Discounts/Refunds Given,,
Sales:Refunds,Income,Discounts/Refunds Given,,
Shipping Income,Income,Other Primary Income,,
Wholesale Sales,Income,Sales of Product Income,,
Cost of Goods Sold,Cost of Goods Sold,Supplies & Materials - COGS,,
Merchant Fees,Expense,Bank Charges,Card processing and payout fees,
Chargebacks,Expense,Other Miscellaneous Service Cost,,
Processor Adjustments,Expense,Other Miscellaneous Service Cost,,
Rent,Expense,Rent or Lease of Buildings,,
Payroll Expenses,Expense,Payroll Expenses,,
Software,Expense,Office/General Administrative Expenses,,

"Saturday, December 5, 2026 09:00 AM GMT-05:00"
`;
