/**
 * Stripe, read-only, over the REST API (GET only): automatic payouts, the
 * balance transactions in each, and the invoices behind the charges (for the
 * sales tax split). Writes the four normalized CSVs settle reads.
 *
 * Key: STRIPE_API_KEY, ideally a restricted key with read access to Balance,
 * Payouts, Charges and Invoices. Pinned to API version 2025-03-31.basil, where a
 * charge reaches its invoice through the PaymentIntent and invoice payments.
 *
 * Manual payouts can't be listed by payout (Stripe only supports that filter
 * for automatic payouts), so they are skipped with a warning.
 */
import { z } from 'zod';
import type { Source } from '../config.js';
import { localDate } from '../dates.js';
import { mulDiv, toDecimal } from '../money.js';
import { checkContiguous, writeSource } from './files.js';

export const STRIPE_API_VERSION = '2025-03-31.basil';

export class StripeError extends Error {}

export type StripeGet = (path: string, params?: Record<string, string | string[]>) => Promise<unknown>;

export function stripeApi(opts: { key: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }): StripeGet {
  if (!/^(sk|rk)_(live|test)_/.test(opts.key)) throw new StripeError('STRIPE_API_KEY should be a secret or restricted key (sk_... or rk_...).');
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  return async (path, params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) for (const x of Array.isArray(v) ? v : [v]) qs.append(k, x);
    const url = `https://api.stripe.com${path}${qs.size ? `?${qs}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, { method: 'GET', headers: { authorization: `Bearer ${opts.key}`, 'stripe-version': STRIPE_API_VERSION } });
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await sleep(2 ** attempt * 500);
        continue;
      }
      const body = (await res.json()) as { error?: { message?: string; type?: string } };
      if (!res.ok) throw new StripeError(`Stripe ${res.status} on GET ${path}: ${body.error?.message ?? 'request failed'}${res.status === 403 ? ' (does the restricted key have read access to this resource?)' : ''}`);
      return body;
    }
  };
}

const List = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), has_more: z.boolean() });

async function listAll<T extends { id: string }>(get: StripeGet, path: string, item: z.ZodType<T>, params: Record<string, string | string[]>): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;
  for (;;) {
    const raw = await get(path, { limit: '100', ...params, ...(after ? { starting_after: after } : {}) });
    const page = List(item).safeParse(raw);
    if (!page.success) throw new StripeError(`Unexpected response from GET ${path}: ${page.error.issues[0]?.path.join('.')}: ${page.error.issues[0]?.message}`);
    out.push(...page.data.data);
    if (!page.data.has_more || !page.data.data.length) return out;
    after = page.data.data[page.data.data.length - 1]!.id;
  }
}

export const StripePayout = z.object({
  id: z.string(),
  amount: z.number().int(),
  arrival_date: z.number().int(),
  automatic: z.boolean(),
  status: z.enum(['paid', 'pending', 'in_transit', 'canceled', 'failed']),
  currency: z.string(),
});
const Expandable = z.union([z.string(), z.object({ id: z.string() }).passthrough()]).nullable().optional();
export const StripeBalanceTxn = z.object({
  id: z.string(),
  type: z.string(),
  reporting_category: z.string(),
  amount: z.number().int(),
  fee: z.number().int(),
  net: z.number().int(),
  created: z.number().int(),
  description: z.string().nullable(),
  source: Expandable,
});
export const StripeCharge = z.object({ id: z.string(), payment_intent: z.string().nullable() });
export const StripeInvoice = z.object({
  id: z.string(),
  number: z.string().nullable(),
  created: z.number().int(),
  status: z.string().nullable(),
  total: z.number().int(),
  total_discount_amounts: z.array(z.object({ amount: z.number().int() })).nullable(),
  total_taxes: z.array(z.object({ amount: z.number().int() })).nullable().optional(),
  shipping_cost: z.object({ amount_subtotal: z.number().int() }).nullable().optional(),
  payments: z.object({ data: z.array(z.object({ payment: z.object({ type: z.string(), payment_intent: z.string().nullable().optional() }) })) }).optional(),
});
type StripeInvoice = z.infer<typeof StripeInvoice>;
type StripeBalanceTxn = z.infer<typeof StripeBalanceTxn>;

/** A Stripe timestamp as a date in the source's timezone (arrival dates are midnight UTC, so they stay in UTC). */
const day = (unix: number, timeZone = 'UTC') => localDate(new Date(unix * 1000).toISOString(), timeZone);
const unix = (date: string) => String(Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000));
const idOf = (x: StripeBalanceTxn['source']) => (x == null ? '' : typeof x === 'string' ? x : x.id);

const STATUS: Record<string, string> = { paid: 'paid', pending: 'in_transit', in_transit: 'in_transit', failed: 'failed', canceled: 'canceled' };

/** Stripe's balance transaction type (and reporting category) in settle's terms. */
export function txnType(t: StripeBalanceTxn): string {
  if (t.type === 'charge' || t.type === 'payment') return 'charge';
  if (t.type === 'refund' || t.type === 'payment_refund') return 'refund';
  if (t.type === 'payout_failure' || t.type === 'payout_cancel') return 'payout_failure';
  if (t.reporting_category === 'dispute') return 'dispute';
  if (t.reporting_category === 'dispute_reversal') return 'dispute_reversal';
  if (t.reporting_category === 'fee') return 'processor_fee'; // Billing, Radar, Tax and other Stripe fees
  if (t.type === 'adjustment') return 'adjustment';
  return t.type;
}

/** An invoice's discounts, tax and shipping, in cents. */
function parts(inv: StripeInvoice) {
  return {
    discounts: (inv.total_discount_amounts ?? []).reduce((a, d) => a + d.amount, 0),
    tax: (inv.total_taxes ?? []).reduce((a, t) => a + t.amount, 0),
    shipping: inv.shipping_cost?.amount_subtotal ?? 0,
  };
}

export function mapInvoice(inv: StripeInvoice, timeZone = 'UTC'): Record<string, string> {
  const { discounts, tax, shipping } = parts(inv);
  return {
    order_id: inv.id,
    name: inv.number ?? inv.id,
    date: day(inv.created, timeZone),
    subtotal: toDecimal(inv.total - shipping - tax + discounts),
    discounts: toDecimal(discounts),
    shipping: toDecimal(shipping),
    tax: toDecimal(tax),
    total: toDecimal(inv.total),
    gateways: 'stripe',
  };
}

export async function syncStripe(source: Source, dir: string, window: { since: string; until: string }, get?: StripeGet): Promise<{ payouts: number; txns: number; orders: number }> {
  checkContiguous(dir, source.id, { from: window.since, to: window.until });
  get ??= stripeApi({ key: process.env.STRIPE_API_KEY ?? '' });
  const tz = source.timezone;
  const range = (field: string, from: string, to: string) => ({ [`${field}[gte]`]: unix(from), [`${field}[lt]`]: String(Number(unix(to)) + 86_400) });

  const all = await listAll(get, '/v1/payouts', StripePayout, range('arrival_date', window.since, window.until));
  const manual = all.filter((p) => !p.automatic);
  if (manual.length) console.warn(`${source.id}: skipped ${manual.length} manual payouts (${manual.map((p) => p.id).join(', ')}); Stripe can't list their transactions by payout.`);
  const payouts = all.filter((p) => p.automatic);

  const txns: { t: StripeBalanceTxn; payout: string }[] = [];
  for (const p of payouts) {
    for (const t of await listAll(get, '/v1/balance_transactions', StripeBalanceTxn, { payout: p.id, 'expand[]': ['data.source'] })) {
      if (t.type !== 'payout') txns.push({ t, payout: p.id });
    }
  }

  // PaymentIntent -> invoice, from the invoices created in the window (and a little before, for late payments).
  const invoices = new Map<string, StripeInvoice>();
  const byIntent = new Map<string, string>();
  const since = new Date(Date.parse(`${window.since}T00:00:00Z`) - 45 * 86_400_000).toISOString().slice(0, 10);
  for (const inv of await listAll(get, '/v1/invoices', StripeInvoice, { ...range('created', since, window.until), 'expand[]': ['data.payments'] })) {
    invoices.set(inv.id, inv);
    for (const pay of inv.payments?.data ?? []) if (pay.payment.payment_intent) byIntent.set(pay.payment.payment_intent, inv.id);
  }
  const charges = new Map<string, string | null>();
  const intentOf = async (chargeId: string): Promise<string | null> => {
    if (!charges.has(chargeId)) charges.set(chargeId, StripeCharge.parse(await get(`/v1/charges/${chargeId}`)).payment_intent);
    return charges.get(chargeId)!;
  };
  const invoiceFor = async (t: StripeBalanceTxn): Promise<string> => {
    const src = t.source && typeof t.source === 'object' ? (t.source as Record<string, unknown>) : null;
    let intent: string | null = null;
    if (src?.object === 'charge') intent = (src.payment_intent as string | null) ?? null;
    else if (typeof src?.charge === 'string') intent = await intentOf(src.charge);
    if (!intent) return '';
    if (!byIntent.has(intent)) {
      const found = z.object({ data: z.array(z.object({ invoice: z.string() })) }).parse(await get('/v1/invoice_payments', { 'payment[type]': 'payment_intent', 'payment[payment_intent]': intent }));
      const id = found.data[0]?.invoice;
      if (!id) return '';
      byIntent.set(intent, id);
      if (!invoices.has(id)) invoices.set(id, StripeInvoice.parse(await get(`/v1/invoices/${id}`)));
    }
    return byIntent.get(intent)!;
  };

  const rows: Record<string, string>[] = [];
  const refunds: Record<string, string>[] = [];
  for (const { t, payout } of txns) {
    const type = txnType(t);
    const order = ['charge', 'refund', 'dispute', 'dispute_reversal'].includes(type) ? await invoiceFor(t) : '';
    let refundId = '';
    if (type === 'refund') {
      refundId = idOf(t.source);
      const inv = order ? invoices.get(order) : undefined;
      if (inv && inv.total > 0) {
        // Stripe refunds don't carry tax; it is taken in the invoice's proportions.
        const p = parts(inv);
        const paid = -t.amount;
        refunds.push({ refund_id: refundId, order_id: order, date: day(t.created, tz), amount: toDecimal(paid), tax: toDecimal(mulDiv(p.tax, paid, inv.total)), shipping: toDecimal(mulDiv(p.shipping, paid, inv.total)) });
      }
    }
    rows.push({
      txn_id: t.id,
      payout_id: payout,
      type,
      date: day(t.created, tz),
      amount: toDecimal(t.amount),
      fee: toDecimal(t.fee),
      net: toDecimal(t.net),
      order_id: order,
      refund_id: refundId,
      // payout_failure: the failed payout; dispute and dispute_reversal: the dispute (their source objects)
      related_id: ['payout_failure', 'dispute', 'dispute_reversal'].includes(type) ? idOf(t.source) : '',
      description: t.description ?? '',
    });
  }

  const payoutRows = payouts.map((p) => ({ payout_id: p.id, date: day(p.arrival_date), status: STATUS[p.status]!, amount: toDecimal(p.amount) }));
  const orderRows = [...invoices.values()].filter((i) => i.status === 'paid' || [...byIntent.values()].includes(i.id)).map((i) => mapInvoice(i, tz));
  writeSource(dir, { from: window.since, to: window.until }, { payouts: payoutRows, transactions: rows, orders: orderRows, refunds });
  return { payouts: payoutRows.length, txns: rows.length, orders: orderRows.length };
}
