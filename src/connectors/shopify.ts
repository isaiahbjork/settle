/**
 * Shopify Payments, read-only, through the Admin GraphQL API (2026-10):
 * payouts, the balance transactions inside them, and the orders and refunds
 * those transactions point at (plus every order created in the window, for the
 * sales tax check). Writes the four normalized CSVs settle reads.
 *
 * Token: a custom app's Admin API access token with read_shopify_payments_payouts,
 * read_orders and read_all_orders (orders older than 60 days). Never sends a mutation.
 * The transport (throttle-aware retries, readable errors) is shop-metrics-mcp's.
 */
import { z } from 'zod';
import type { Source } from '../config.js';
import { localDate } from '../dates.js';
import { toCents, toDecimal } from '../money.js';
import { checkContiguous, writeSource } from './files.js';

export const SHOPIFY_API_VERSION = '2026-10';

export interface GraphQLResponse {
  data?: unknown;
  errors?: { message: string; extensions?: { code?: string } }[];
  extensions?: { cost?: { requestedQueryCost: number; throttleStatus?: { currentlyAvailable: number; restoreRate: number } } };
}
export type GraphQL = (query: string, variables?: Record<string, unknown>) => Promise<GraphQLResponse>;

export class ShopifyError extends Error {
  constructor(
    message: string,
    /** The GraphQL error code (THROTTLED, ACCESS_DENIED, MAX_COST_EXCEEDED, ...), when there is one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function adminApi(opts: { shop: string; token: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; maxRetries?: number }): GraphQL {
  if (!SHOP_DOMAIN.test(opts.shop)) throw new ShopifyError(`'${opts.shop}' isn't a myshopify.com domain (e.g. my-store.myshopify.com).`);
  if (!opts.token) throw new ShopifyError(`No Admin API access token for ${opts.shop}.`);
  const url = `https://${opts.shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 5;
  return async (query, variables = {}) => {
    if (/^\s*mutation\b/.test(query)) throw new ShopifyError('settle is read-only; it does not send mutations.');
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': opts.token },
        body: JSON.stringify({ query, variables }),
      });
      if (res.status === 401) throw new ShopifyError(`Shopify rejected the access token for ${opts.shop} (401).`);
      if (res.status === 402 || res.status === 423) throw new ShopifyError(`${opts.shop} is frozen or locked (${res.status}).`);
      const retryable = res.status === 429 || res.status >= 500;
      const body = retryable ? null : ((await res.json()) as GraphQLResponse);
      const throttled = body?.errors?.some((e) => e.extensions?.code === 'THROTTLED');
      if ((retryable || throttled) && attempt < maxRetries) {
        const cost = body?.extensions?.cost;
        const need = cost?.throttleStatus ? (cost.requestedQueryCost - cost.throttleStatus.currentlyAvailable) / cost.throttleStatus.restoreRate : 0;
        await sleep(Math.max(need * 1000, 2 ** attempt * 500));
        continue;
      }
      if (!body) throw new ShopifyError(`Shopify returned HTTP ${res.status} for ${opts.shop} after ${attempt + 1} attempts.`);
      return body;
    }
  };
}

async function run<T>(api: GraphQL, schema: z.ZodType<T>, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await api(query, variables);
  if (res.errors?.length) {
    const denied = res.errors.find((e) => e.extensions?.code === 'ACCESS_DENIED');
    if (denied) throw new ShopifyError(`${denied.message} The token needs read_shopify_payments_payouts, read_orders and read_all_orders.`);
    throw new ShopifyError(`Shopify GraphQL error: ${res.errors.map((e) => e.message).join('; ')}`, res.errors[0]?.extensions?.code);
  }
  const parsed = schema.safeParse(res.data);
  if (!parsed.success) throw new ShopifyError(`Unexpected response shape from Shopify: ${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

// ---------------------------------------------------------------- queries (validated against the 2026-10 schema)

export const PAYOUTS_QUERY = `query Payouts($cursor: String, $query: String) {
  shopifyPaymentsAccount {
    payouts(first: 50, after: $cursor, query: $query, sortKey: ISSUED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes { id legacyResourceId issuedAt status transactionType net { amount currencyCode } }
    }
  }
}`;

export const BALANCE_TRANSACTIONS_QUERY = `query BalanceTransactions($cursor: String, $query: String) {
  shopifyPaymentsAccount {
    balanceTransactions(first: 100, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id type test transactionDate
        amount { amount currencyCode }
        fee { amount }
        net { amount }
        sourceId sourceType adjustmentReason
        associatedOrder { id }
        associatedPayout { id status }
      }
    }
  }
}`;

export const ORDER_IDS_QUERY = `query OrderIds($cursor: String, $query: String) {
  orders(first: 250, after: $cursor, query: $query, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id }
  }
}`;

export const ORDERS_QUERY = `query Orders($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Order {
      id legacyResourceId name createdAt paymentGatewayNames
      totalPriceSet { shopMoney { amount } }
      totalDiscountsSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      refunds {
        id legacyResourceId createdAt
        totalRefundedSet { shopMoney { amount } }
        refundLineItems(first: 50) { pageInfo { hasNextPage } nodes { totalTaxSet { shopMoney { amount } } } }
        refundShippingLines(first: 10) { nodes { subtotalAmountSet { shopMoney { amount } } taxAmountSet { shopMoney { amount } } } }
      }
    }
  }
}`;

const Money = z.object({ amount: z.string() });
const ShopMoney = z.object({ shopMoney: Money });
const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const Account = <T extends z.ZodType>(field: string, node: T) =>
  z.object({ shopifyPaymentsAccount: z.object({ [field]: z.object({ pageInfo: PageInfo, nodes: z.array(node) }) }).nullable() });

export const PayoutNode = z.object({
  id: z.string(),
  legacyResourceId: z.string(),
  issuedAt: z.string(),
  status: z.string(),
  transactionType: z.enum(['DEPOSIT', 'WITHDRAWAL']),
  net: z.object({ amount: z.string(), currencyCode: z.string() }),
});
export const BalanceTxnNode = z.object({
  id: z.string(),
  type: z.string(),
  test: z.boolean(),
  transactionDate: z.string(),
  amount: z.object({ amount: z.string(), currencyCode: z.string() }),
  fee: Money,
  net: Money,
  sourceId: z.string().nullable(),
  sourceType: z.string().nullable(),
  adjustmentReason: z.string().nullable(),
  associatedOrder: z.object({ id: z.string() }).nullable(),
  associatedPayout: z.object({ id: z.string(), status: z.string() }).nullable(),
});
export const OrderNode = z.object({
  id: z.string(),
  legacyResourceId: z.string(),
  name: z.string(),
  createdAt: z.string(),
  paymentGatewayNames: z.array(z.string()),
  totalPriceSet: ShopMoney,
  totalDiscountsSet: ShopMoney,
  totalShippingPriceSet: ShopMoney,
  totalTaxSet: ShopMoney,
  refunds: z.array(
    z.object({
      id: z.string(),
      legacyResourceId: z.string(),
      createdAt: z.string(),
      totalRefundedSet: ShopMoney,
      refundLineItems: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }).optional(), nodes: z.array(z.object({ totalTaxSet: ShopMoney })) }),
      refundShippingLines: z.object({ nodes: z.array(z.object({ subtotalAmountSet: ShopMoney, taxAmountSet: ShopMoney })) }),
    }),
  ),
});
type PayoutNode = z.infer<typeof PayoutNode>;
type BalanceTxnNode = z.infer<typeof BalanceTxnNode>;
type OrderNode = z.infer<typeof OrderNode>;

// ---------------------------------------------------------------- mapping

const legacy = (gid: string) => gid.slice(gid.lastIndexOf('/') + 1);

const PAYOUT_STATUS: Record<string, string> = { PAID: 'paid', SCHEDULED: 'in_transit', IN_TRANSIT: 'in_transit', FAILED: 'failed', CANCELED: 'canceled' };

/**
 * Shopify's balance transaction types, in settle's terms. TRANSFER is the payout
 * itself and is left out. Types not listed keep their own name; settle books
 * them to adjustments and lists them for review.
 */
const TXN_TYPE: Record<string, string> = {
  CHARGE: 'charge',
  REFUND: 'refund',
  DISPUTE_WITHDRAWAL: 'dispute',
  DISPUTE_REVERSAL: 'dispute_reversal',
  CHARGEBACK_FEE: 'chargeback_fee',
  CHARGEBACK_FEE_REFUND: 'chargeback_fee_refund',
  ADJUSTMENT: 'adjustment',
  // A failed or canceled payout's money returning to the balance. Not confirmed against
  // the 2026-10 enum docs; under any other name it arrives as its own type and is listed for review.
  TRANSFER_FAILURE: 'payout_failure',
  TRANSFER_CANCEL: 'payout_failure',
};

export function mapPayout(p: PayoutNode, timeZone: string): Record<string, string> {
  const net = toCents(p.net.amount, `payout ${p.legacyResourceId}`);
  return {
    payout_id: p.legacyResourceId,
    date: localDate(p.issuedAt, timeZone),
    status: PAYOUT_STATUS[p.status] ?? 'in_transit',
    amount: toDecimal(p.transactionType === 'WITHDRAWAL' ? -Math.abs(net) : net),
  };
}

export function mapOrder(o: OrderNode, timeZone: string): { order: Record<string, string>; refunds: Record<string, string>[] } {
  const c = (m: { shopMoney: { amount: string } }, what: string) => toCents(m.shopMoney.amount, `order ${o.name} ${what}`);
  const total = c(o.totalPriceSet, 'total');
  const discounts = c(o.totalDiscountsSet, 'discounts');
  const shipping = c(o.totalShippingPriceSet, 'shipping');
  const tax = c(o.totalTaxSet, 'tax');
  return {
    order: {
      order_id: o.legacyResourceId,
      name: o.name,
      date: localDate(o.createdAt, timeZone),
      // Full price before discounts. Taken as the remainder so the parts add up to the total exactly (tips land here).
      subtotal: toDecimal(total - shipping - tax + discounts),
      discounts: toDecimal(discounts),
      shipping: toDecimal(shipping),
      tax: toDecimal(tax),
      total: toDecimal(total),
      gateways: o.paymentGatewayNames.join('+'),
    },
    refunds: o.refunds.map((r) => ({
      refund_id: r.legacyResourceId,
      order_id: o.legacyResourceId,
      date: localDate(r.createdAt, timeZone),
      amount: toDecimal(c(r.totalRefundedSet, 'refund')),
      tax: toDecimal(r.refundLineItems.nodes.reduce((a, l) => a + c(l.totalTaxSet, 'refund tax'), 0) + r.refundShippingLines.nodes.reduce((a, l) => a + c(l.taxAmountSet, 'refund shipping tax'), 0)),
      shipping: toDecimal(r.refundShippingLines.nodes.reduce((a, l) => a + c(l.subtotalAmountSet, 'refund shipping'), 0)),
    })),
  };
}

/**
 * Balance transactions -> transactions.csv rows. Refund transactions are tied to
 * the order's refund with the same amount (Shopify doesn't name it directly).
 */
export function mapTransactions(nodes: BalanceTxnNode[], payoutIds: Set<string>, refunds: Record<string, string>[], timeZone: string): Record<string, string>[] {
  const used = new Set<string>();
  const out: Record<string, string>[] = [];
  for (const t of nodes) {
    if (t.test || t.type === 'TRANSFER' || !t.associatedPayout) continue;
    const payoutId = legacy(t.associatedPayout.id);
    if (!payoutIds.has(payoutId)) continue;
    const type = TXN_TYPE[t.type] ?? t.type.toLowerCase();
    const orderId = t.associatedOrder ? legacy(t.associatedOrder.id) : '';
    let refundId = '';
    if (type === 'refund' && orderId) {
      const amount = -toCents(t.amount.amount, `transaction ${t.id}`);
      const r = refunds.find((r) => r.order_id === orderId && !used.has(r.refund_id!) && toCents(r.amount!) === amount);
      if (r) {
        refundId = r.refund_id!;
        used.add(refundId);
      }
    }
    out.push({
      txn_id: legacy(t.id),
      payout_id: payoutId,
      type,
      date: localDate(t.transactionDate, timeZone),
      amount: toDecimal(toCents(t.amount.amount)),
      fee: toDecimal(toCents(t.fee.amount)),
      net: toDecimal(toCents(t.net.amount)),
      order_id: orderId,
      refund_id: refundId,
      related_id: ['dispute', 'dispute_reversal', 'chargeback_fee', 'chargeback_fee_refund', 'payout_failure'].includes(type) ? (t.sourceId ?? '') : '',
      description: t.adjustmentReason ?? '',
    });
  }
  return out;
}

// ---------------------------------------------------------------- sync

async function* pages<T>(api: GraphQL, query: string, field: string, node: z.ZodType<T>, search: string): AsyncGenerator<T> {
  let cursor: string | null = null;
  do {
    const data: z.infer<ReturnType<typeof Account>> = await run(api, Account(field, node), query, { cursor, query: search });
    if (!data.shopifyPaymentsAccount) throw new ShopifyError('This store has no Shopify Payments account.');
    const conn = data.shopifyPaymentsAccount[field] as { pageInfo: z.infer<typeof PageInfo>; nodes: T[] };
    for (const n of conn.nodes) yield n;
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
}

export async function syncShopify(source: Source, dir: string, window: { since: string; until: string }, api?: GraphQL): Promise<{ payouts: number; txns: number; orders: number }> {
  checkContiguous(dir, source.id, { from: window.since, to: window.until });
  if (!api) {
    if (!source.shop) throw new ShopifyError(`books.yml: source ${source.id} needs shop: <store>.myshopify.com to sync.`);
    const env = `SHOPIFY_TOKEN_${source.id.toUpperCase().replaceAll('-', '_')}`;
    api = adminApi({ shop: source.shop, token: process.env[env] ?? '' });
  }
  const tz = source.timezone;
  const payouts: Record<string, string>[] = [];
  for await (const p of pages(api, PAYOUTS_QUERY, 'payouts', PayoutNode, `issued_at:>=${window.since} issued_at:<=${window.until}`)) payouts.push(mapPayout(p, tz));
  const nodes: BalanceTxnNode[] = [];
  for await (const t of pages(api, BALANCE_TRANSACTIONS_QUERY, 'balanceTransactions', BalanceTxnNode, `payout_date:>=${window.since} payout_date:<=${window.until}`)) nodes.push(t);

  // Every order created in the window, plus older ones the transactions point at.
  const ids = new Set<string>();
  let cursor: string | null = null;
  do {
    const data: { orders: { pageInfo: z.infer<typeof PageInfo>; nodes: { id: string }[] } } = await run(
      api,
      z.object({ orders: z.object({ pageInfo: PageInfo, nodes: z.array(z.object({ id: z.string() })) }) }),
      ORDER_IDS_QUERY,
      { cursor, query: `created_at:>=${window.since} created_at:<=${window.until}` },
    );
    for (const n of data.orders.nodes) ids.add(n.id);
    cursor = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
  } while (cursor);
  for (const t of nodes) if (t.associatedOrder) ids.add(t.associatedOrder.id);

  // Orders in batches sized to Shopify's 1,000-point query cost limit: start at 10, halve when a batch is refused.
  const orders: Record<string, string>[] = [];
  const refunds: Record<string, string>[] = [];
  const all = [...ids];
  let size = 10;
  for (let i = 0; i < all.length; ) {
    const batch = all.slice(i, i + size);
    let data: { nodes: (OrderNode | null)[] };
    try {
      data = await run(api, z.object({ nodes: z.array(OrderNode.nullable()) }), ORDERS_QUERY, { ids: batch });
    } catch (err) {
      if (err instanceof ShopifyError && err.code === 'MAX_COST_EXCEEDED' && batch.length > 1) {
        size = Math.max(1, Math.floor(batch.length / 2));
        continue;
      }
      throw err;
    }
    for (const o of data.nodes) {
      if (!o) continue;
      if (o.refunds.some((r) => r.refundLineItems.pageInfo?.hasNextPage)) console.warn(`${source.id}: order ${o.name} has a refund with more than 50 lines; its refunded tax is read from the first 50.`);
      const m = mapOrder(o, tz);
      orders.push(m.order);
      refunds.push(...m.refunds);
    }
    i += batch.length;
  }
  const txns = mapTransactions(nodes, new Set(payouts.map((p) => p.payout_id!)), refunds, tz);

  writeSource(dir, { from: window.since, to: window.until }, { payouts, transactions: txns, orders, refunds });
  return { payouts: payouts.length, txns: txns.length, orders: orders.length };
}
