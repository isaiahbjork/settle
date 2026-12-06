/**
 * Everything settle can't tie out on its own is an exception with a reason a
 * bookkeeper can act on. Severity decides what happens to the payout's entry:
 *   hold    the entry is not exported until this is fixed (the numbers would be wrong)
 *   review  the entry is right, but a person should look (money moved oddly)
 *   info    explained and tied out; listed so the report shows its work
 */
import type { Cents } from './money.js';

export type Severity = 'hold' | 'review' | 'info';

export const EXCEPTION_KINDS = {
  // deposits
  missing_deposit: 'Deposit never arrived',
  amount_mismatch: "Deposit amount doesn't match",
  unmatched_deposit: 'Deposit with no payout',
  combined_deposit: 'One deposit for several payouts',
  in_transit: 'In transit at month end',
  // payouts
  failed_payout: 'Payout reversed',
  payout_total: "Payout doesn't add up",
  // lines
  refund_without_order: 'Refund with no order',
  charge_without_order: 'Charge with no order',
  charge_order_mismatch: "Charge doesn't match its order",
  chargeback: 'Chargeback',
  chargeback_won: 'Chargeback won',
  partial_payment: 'Order paid partly another way',
  unknown_type: 'Unknown transaction type',
} as const;
export type ExceptionKind = keyof typeof EXCEPTION_KINDS;

export interface SettleException {
  kind: ExceptionKind;
  severity: Severity;
  source: string;
  /** The payout this is about, if any (its entry is held when severity is 'hold'). */
  payoutId?: string;
  /** Bank line(s), transaction(s) or order this is about. */
  refs: string[];
  date: string;
  amount: Cents;
  /** What happened, in a sentence. */
  message: string;
  /** What to do about it. */
  action: string;
}

const RANK: Record<Severity, number> = { hold: 0, review: 1, info: 2 };

export function sortExceptions(xs: SettleException[]): SettleException[] {
  return [...xs].sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.date.localeCompare(b.date) || a.source.localeCompare(b.source) || a.message.localeCompare(b.message));
}
