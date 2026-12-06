import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBooks, type Books } from '../src/config.js';
import type { Order, Payout, Refund, SourceData, Txn } from '../src/model.js';

export const ROOT = join(import.meta.dirname, '..');

export const tempDir = (prefix = 'settle-test-') => mkdtempSync(join(tmpdir(), prefix));

/** A minimal books.yml: one Shopify source (HW) and one Stripe source (ST). */
export function books(extra = ''): Books {
  return parseBooks(
    `company: Test Co
currency: USD
data: data
bank: { files: [bank.ofx], window: 3 }
accounts:
  sales: { qbo: "Sales", xero: "200" }
  discounts: { qbo: "Sales:Discounts", xero: "205" }
  shipping: { qbo: "Shipping Income", xero: "210" }
  sales_tax: { qbo: "Sales Tax Payable", xero: "820" }
  refunds: { qbo: "Sales:Refunds", xero: "206" }
  fees: { qbo: "Merchant Fees", xero: "404" }
  chargebacks: { qbo: "Chargebacks", xero: "405" }
  adjustments: { qbo: "Processor Adjustments", xero: "406" }
sources:
  - { id: shop, name: Shop, kind: shopify_payments, code: HW, deposit_match: SHOPIFY, clearing: { qbo: "Clearing:Shopify", xero: "611" } }
  - { id: club, name: Club, kind: stripe, code: ST, deposit_match: STRIPE, clearing: { qbo: "Clearing:Stripe", xero: "612" } }
${extra}`,
    join(tempDir(), 'books.yml'),
  );
}

let n = 0;
export function txn(p: Partial<Txn> & Pick<Txn, 'type' | 'amount'>): Txn {
  const fee = p.fee ?? 0;
  return { source: 'shop', id: `t${++n}`, payoutId: 'P1', date: '2026-11-02', fee, net: p.amount - fee, orderId: '', refundId: '', relatedId: '', description: '', ...p };
}

export function order(p: Partial<Order> & Pick<Order, 'id' | 'subtotal'>): Order {
  const o = { source: 'shop', name: `#${p.id}`, date: '2026-11-01', discounts: 0, shipping: 0, tax: 0, total: 0, gateways: 'shopify_payments', ...p };
  o.total = p.total ?? o.subtotal - o.discounts + o.shipping + o.tax;
  return o;
}

export function data(p: { payouts?: Payout[]; txns?: Txn[]; orders?: Order[]; refunds?: Refund[] }): SourceData {
  return {
    window: null,
    payouts: p.payouts ?? [],
    txns: p.txns ?? [],
    orders: new Map((p.orders ?? []).map((o) => [o.id, o])),
    refunds: new Map((p.refunds ?? []).map((r) => [r.id, r])),
  };
}
