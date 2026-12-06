/**
 * Both connectors end to end against stub transports. The payloads are fixtures
 * built from Shopify's and Stripe's API reference (field names and shapes as
 * documented), not recorded traffic: no live payouts have been read.
 */
import { describe, expect, it, vi } from 'vitest';
import { adminApi, syncShopify, type GraphQLResponse } from '../src/connectors/shopify.js';
import { stripeApi, syncStripe, type StripeGet } from '../src/connectors/stripe.js';
import { loadSource } from '../src/model.js';
import { books, tempDir } from './helpers.js';

const money = (amount: string) => ({ shopMoney: { amount } });
const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });

const SHOPIFY: Record<string, GraphQLResponse> = {
  Payouts: {
    data: {
      shopifyPaymentsAccount: {
        payouts: page([
          { id: 'gid://shopify/ShopifyPaymentsPayout/700', legacyResourceId: '700', issuedAt: '2026-11-03T15:00:00Z', status: 'PAID', transactionType: 'DEPOSIT', net: { amount: '43.87', currencyCode: 'USD' } },
          { id: 'gid://shopify/ShopifyPaymentsPayout/701', legacyResourceId: '701', issuedAt: '2026-11-04T15:00:00Z', status: 'PAID', transactionType: 'WITHDRAWAL', net: { amount: '30.00', currencyCode: 'USD' } },
        ]),
      },
    },
  },
  BalanceTransactions: {
    data: {
      shopifyPaymentsAccount: {
        balanceTransactions: page([
          { id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/1', type: 'CHARGE', test: false, transactionDate: '2026-11-01T18:00:00Z', amount: { amount: '54.55', currencyCode: 'USD' }, fee: { amount: '1.88' }, net: { amount: '52.67' }, sourceId: '9001', sourceType: 'CHARGE', adjustmentReason: null, associatedOrder: { id: 'gid://shopify/Order/5001' }, associatedPayout: { id: 'gid://shopify/ShopifyPaymentsPayout/700', status: 'PAID' } },
          { id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/2', type: 'REFUND', test: false, transactionDate: '2026-11-02T18:00:00Z', amount: { amount: '-8.80', currencyCode: 'USD' }, fee: { amount: '0.0' }, net: { amount: '-8.80' }, sourceId: '9002', sourceType: 'REFUND', adjustmentReason: null, associatedOrder: { id: 'gid://shopify/Order/5001' }, associatedPayout: { id: 'gid://shopify/ShopifyPaymentsPayout/700', status: 'PAID' } },
          { id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/3', type: 'TRANSFER', test: false, transactionDate: '2026-11-03T15:00:00Z', amount: { amount: '-43.87', currencyCode: 'USD' }, fee: { amount: '0.0' }, net: { amount: '-43.87' }, sourceId: '700', sourceType: 'TRANSFER', adjustmentReason: null, associatedOrder: null, associatedPayout: { id: 'gid://shopify/ShopifyPaymentsPayout/700', status: 'PAID' } },
          { id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/4', type: 'CHARGE', test: true, transactionDate: '2026-11-01T18:00:00Z', amount: { amount: '1.00', currencyCode: 'USD' }, fee: { amount: '0.0' }, net: { amount: '1.00' }, sourceId: '9003', sourceType: 'CHARGE', adjustmentReason: null, associatedOrder: null, associatedPayout: { id: 'gid://shopify/ShopifyPaymentsPayout/700', status: 'PAID' } },
          { id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/5', type: 'DISPUTE_WITHDRAWAL', test: false, transactionDate: '2026-11-04T10:00:00Z', amount: { amount: '-15.00', currencyCode: 'USD' }, fee: { amount: '0.0' }, net: { amount: '-15.00' }, sourceId: 'd77', sourceType: 'DISPUTE', adjustmentReason: null, associatedOrder: null, associatedPayout: { id: 'gid://shopify/ShopifyPaymentsPayout/701', status: 'PAID' } },
          { id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/6', type: 'CHARGEBACK_FEE', test: false, transactionDate: '2026-11-04T10:00:00Z', amount: { amount: '-15.00', currencyCode: 'USD' }, fee: { amount: '0.0' }, net: { amount: '-15.00' }, sourceId: 'd77', sourceType: 'DISPUTE', adjustmentReason: null, associatedOrder: null, associatedPayout: { id: 'gid://shopify/ShopifyPaymentsPayout/701', status: 'PAID' } },
        ]),
      },
    },
  },
  OrderIds: { data: { orders: page([{ id: 'gid://shopify/Order/5001' }, { id: 'gid://shopify/Order/5002' }]) } },
  Orders: {
    data: {
      nodes: [
        {
          id: 'gid://shopify/Order/5001', legacyResourceId: '5001', name: '#1001', createdAt: '2026-11-01T17:59:00Z', paymentGatewayNames: ['shopify_payments'],
          totalPriceSet: money('54.55'), totalDiscountsSet: money('5.00'), totalShippingPriceSet: money('5.95'), totalTaxSet: money('3.60'),
          refunds: [{ id: 'gid://shopify/Refund/77', legacyResourceId: '77', createdAt: '2026-11-02T18:00:00Z', totalRefundedSet: money('8.80'),
            refundLineItems: { nodes: [{ totalTaxSet: money('0.80') }] }, refundShippingLines: { nodes: [] } }],
        },
        { id: 'gid://shopify/Order/5002', legacyResourceId: '5002', name: '#1002', createdAt: '2026-11-02T01:30:00Z', paymentGatewayNames: ['paypal'],
          totalPriceSet: money('20.00'), totalDiscountsSet: money('0.0'), totalShippingPriceSet: money('0.0'), totalTaxSet: money('1.20'), refunds: [] },
      ],
    },
  },
};

describe('Shopify Payments connector', () => {
  it('writes payouts, transactions, orders and refunds settle can read', async () => {
    const sent: string[] = [];
    const api = async (query: string) => {
      const op = /query (\w+)/.exec(query)![1]!;
      sent.push(op);
      return SHOPIFY[op]!;
    };
    const source = { ...books().sources[0]!, timezone: 'America/New_York' };
    const dir = tempDir();
    const n = await syncShopify(source, dir, { since: '2026-11-01', until: '2026-11-30' }, api);
    expect(n).toEqual({ payouts: 2, txns: 4, orders: 2 });
    expect(sent).toEqual(['Payouts', 'BalanceTransactions', 'OrderIds', 'Orders']);

    const d = loadSource(dir, 'shop');
    expect(d.payouts.map((p) => [p.id, p.date, p.amount])).toEqual([['700', '2026-11-03', 4387], ['701', '2026-11-04', -3000]]);
    expect(d.txns.map((t) => [t.type, t.payoutId, t.amount, t.orderId, t.refundId, t.relatedId])).toEqual([
      ['charge', '700', 5455, '5001', '', ''],
      ['refund', '700', -880, '5001', '77', ''], // tied to the order's refund with the same amount
      ['dispute', '701', -1500, '', '', 'd77'],
      ['chargeback_fee', '701', -1500, '', '', 'd77'],
    ]); // the payout's own TRANSFER and the test charge are left out
    expect(d.orders.get('5001')).toMatchObject({ date: '2026-11-01', subtotal: 5000, discounts: 500, shipping: 595, tax: 360, total: 5455 });
    expect(d.orders.get('5002')).toMatchObject({ date: '2026-11-01', gateways: 'paypal' }); // 01:30 UTC is the evening before in New York
    expect(d.refunds.get('77')).toMatchObject({ amount: 880, tax: 80, shipping: 0 });
  });

  it('merges a second sync into the first, and halves order batches Shopify says cost too much', async () => {
    const source = { ...books().sources[0]!, timezone: 'America/New_York' };
    const dir = tempDir();
    const batches: number[] = [];
    const api = async (query: string, variables?: Record<string, unknown>) => {
      const op = /query (\w+)/.exec(query)![1]!;
      if (op === 'Orders') {
        const ids = variables!.ids as string[];
        batches.push(ids.length);
        if (ids.length > 1) return { errors: [{ message: 'Query cost is 1,450, which exceeds the single query max cost limit (1000).', extensions: { code: 'MAX_COST_EXCEEDED' } }] };
        return { data: { nodes: (SHOPIFY.Orders!.data as { nodes: { id: string }[] }).nodes.filter((n) => n.id === ids[0]) } };
      }
      return SHOPIFY[op]!;
    };
    await syncShopify(source, dir, { since: '2026-11-01', until: '2026-11-15' }, api);
    expect(batches).toEqual([2, 1, 1]);
    await syncShopify(source, dir, { since: '2026-11-16', until: '2026-11-30' }, api);
    const d = loadSource(dir, 'shop');
    expect(d.window).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(d.payouts).toHaveLength(2); // the same payouts read twice are kept once
    // A sync that would leave days with no data between it and what's there is refused before it reads anything.
    batches.length = 0;
    await expect(syncShopify(source, dir, { since: '2026-12-10', until: '2026-12-31' }, api)).rejects.toThrow('would leave 2026-12-01 to 2026-12-09 with no data');
    await expect(syncShopify(source, dir, { since: '2026-09-01', until: '2026-10-20' }, api)).rejects.toThrow('would leave 2026-10-21 to 2026-10-31 with no data');
    expect(batches).toEqual([]);
    expect(loadSource(dir, 'shop').window).toEqual({ from: '2026-11-01', to: '2026-11-30' });
  });

  it('refuses mutations and explains missing scopes', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ errors: [{ message: 'Access denied for payouts field.', extensions: { code: 'ACCESS_DENIED' } }] })));
    const api = adminApi({ shop: 'x.myshopify.com', token: 't', fetch });
    await expect(api('mutation { x }')).rejects.toThrow('read-only');
    const source = { ...books().sources[0]!, timezone: 'UTC' };
    await expect(syncShopify(source, tempDir(), { since: '2026-11-01', until: '2026-11-30' }, api)).rejects.toThrow('read_shopify_payments_payouts');
    expect(() => adminApi({ shop: 'not a shop', token: 't' })).toThrow('myshopify.com');
  });
});

const STRIPE: Record<string, unknown> = {
  '/v1/payouts': {
    has_more: false,
    data: [
      { id: 'po_A', amount: 2402, arrival_date: Date.parse('2026-11-03T00:00:00Z') / 1000, automatic: true, status: 'paid', currency: 'usd' },
      { id: 'po_M', amount: 500, arrival_date: Date.parse('2026-11-03T00:00:00Z') / 1000, automatic: false, status: 'paid', currency: 'usd' },
    ],
  },
  '/v1/balance_transactions?payout=po_A': {
    has_more: false,
    data: [
      { id: 'txn_1', type: 'charge', reporting_category: 'charge', amount: 2509, fee: 103, net: 2406, created: Date.parse('2026-11-01T12:00:00Z') / 1000, description: 'Club, one bag', source: { id: 'ch_1', object: 'charge', payment_intent: 'pi_1' } },
      { id: 'txn_2', type: 'refund', reporting_category: 'refund', amount: -4, fee: 0, net: -4, created: Date.parse('2026-11-02T12:00:00Z') / 1000, description: null, source: { id: 're_1', object: 'refund', charge: 'ch_old' } },
      { id: 'txn_3', type: 'payout', reporting_category: 'payout', amount: -2402, fee: 0, net: -2402, created: Date.parse('2026-11-02T12:00:00Z') / 1000, description: null, source: 'po_A' },
    ],
  },
  '/v1/invoices': {
    has_more: false,
    data: [
      { id: 'in_1', number: 'HCC-1', created: Date.parse('2026-11-01T11:59:00Z') / 1000, status: 'paid', total: 2509, total_discount_amounts: [], total_taxes: [{ amount: 159 }], shipping_cost: { amount_subtotal: 450 }, payments: { data: [{ payment: { type: 'payment_intent', payment_intent: 'pi_1' } }] } },
    ],
  },
  '/v1/charges/ch_old': { id: 'ch_old', payment_intent: 'pi_old' },
  '/v1/invoice_payments': { data: [{ invoice: 'in_old' }] },
  '/v1/invoices/in_old': { id: 'in_old', number: 'HCC-0', created: Date.parse('2026-09-20T10:00:00Z') / 1000, status: 'paid', total: 1000, total_discount_amounts: [], total_taxes: [{ amount: 80 }], shipping_cost: null },
};

describe('Stripe connector', () => {
  it('follows charges and refunds to their invoices and skips manual payouts', async () => {
    const calls: string[] = [];
    const get: StripeGet = async (path, params = {}) => {
      calls.push(path);
      const key = path === '/v1/balance_transactions' ? `${path}?payout=${params.payout}` : path;
      if (!(key in STRIPE)) throw new Error(`no fixture for ${key}`);
      return STRIPE[key];
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = tempDir();
    const n = await syncStripe(books().sources[1]!, dir, { since: '2026-11-01', until: '2026-11-30' }, get);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped 1 manual payouts (po_M)'));
    expect(n).toMatchObject({ payouts: 1, txns: 2 });
    const d = loadSource(dir, 'club');
    expect(d.txns.map((t) => [t.type, t.orderId, t.refundId])).toEqual([['charge', 'in_1', ''], ['refund', 'in_old', 're_1']]);
    expect(d.orders.get('in_1')).toMatchObject({ subtotal: 1900, shipping: 450, tax: 159, total: 2509 });
    expect(d.refunds.get('re_1')).toMatchObject({ amount: 4, tax: 0 }); // 4 cents of a $10 invoice with $0.80 tax
    expect(calls.every((c) => c.startsWith('/v1/'))).toBe(true);
  });

  it('sends GET only, with the pinned version, and explains a key without access', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'The provided key does not have access' } }), { status: 403 }));
    const get = stripeApi({ key: 'rk_test_x', fetch });
    await expect(get('/v1/payouts')).rejects.toThrow('restricted key have read access');
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['stripe-version']).toBe('2025-03-31.basil');
    expect(() => stripeApi({ key: 'pk_live_x' })).toThrow('secret or restricted key');
  });
});

