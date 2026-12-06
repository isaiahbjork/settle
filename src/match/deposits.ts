/**
 * Payouts -> bank deposits.
 *
 *   1. Exact: same amount, within the window (business days either side of the
 *      payout's date), description matching the source. Closest date wins; ties
 *      go to the earlier payout.
 *   2. Combined: a deposit no single payout explains, equal to the sum of 2-4
 *      payouts in its window (a bank that lists same-day transfers as one line).
 *   3. Near: a payout and a deposit left over in the same window, within 10% of
 *      each other. Matched, and reported as an amount mismatch.
 *   4. What's left: payouts with no deposit (in transit if the statement ends
 *      before their window does, missing otherwise) and deposits with no payout.
 *
 * Matching runs over all the data at once, so a month's report sees the same
 * matches whichever month is asked for.
 */
import type { Books, Source } from '../config.js';
import { businessDaysBetween, addBusinessDays } from '../dates.js';
import type { SettleException } from '../exceptions.js';
import { formatUsd, type Cents } from '../money.js';
import type { BankLine, Payout, Txn } from '../model.js';

export type MatchKind = 'exact' | 'combined' | 'mismatch';

export interface Match {
  depositId: string;
  depositDate: string;
  depositAmount: Cents;
  payouts: { source: string; id: string; date: string; amount: Cents }[];
  kind: MatchKind;
  /** deposit - sum of payouts (non-zero only for 'mismatch'). */
  difference: Cents;
}

export interface MatchResult {
  matches: Match[];
  exceptions: SettleException[];
  /** Payouts expected at the bank but not found: in transit (statement ends too soon) or missing. */
  unmatchedPayouts: { payout: Payout; status: 'in_transit' | 'missing' }[];
  unmatchedDeposits: BankLine[];
  /** Last day the bank statement covers. */
  statementEnd: string;
}

const MAX_COMBINED = 4;
const MAX_CANDIDATES = 14;

export function matchDeposits(
  books: Books,
  payouts: Payout[],
  bank: BankLine[],
  txns: Txn[],
  statement: { start: string; end: string },
): MatchResult {
  const window = books.bank.window;
  const sources = new Map(books.sources.map((s) => [s.id, s]));
  const pattern = new Map(books.sources.map((s) => [s.id, new RegExp(s.deposit_match, 'i')]));
  const fits = (p: Payout, d: BankLine) => pattern.get(p.source)!.test(d.description) && Math.abs(businessDaysBetween(p.date, d.date)) <= window;
  // Credits for ordinary payouts; debits too, for withdrawals (a payout that takes money back when refunds and chargebacks outrun sales).
  const isProcessorLine = (d: BankLine) => d.amount !== 0 && [...pattern.values()].some((re) => re.test(d.description));

  const expected = payouts.filter((p) => p.status === 'paid' || p.status === 'in_transit').sort(byDateThenId);
  const deposits = bank.filter(isProcessorLine).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const usedP = new Set<string>();
  const usedD = new Set<string>();
  const key = (p: Payout) => `${p.source}/${p.id}`;
  const matches: Match[] = [];
  const exceptions: SettleException[] = [];
  const brief = (p: Payout) => ({ source: p.source, id: p.id, date: p.date, amount: p.amount });

  // 1. exact
  const pairs: { p: Payout; d: BankLine; dist: number }[] = [];
  for (const p of expected) for (const d of deposits) if (d.amount === p.amount && fits(p, d)) pairs.push({ p, d, dist: Math.abs(businessDaysBetween(p.date, d.date)) });
  pairs.sort((a, b) => a.dist - b.dist || byDateThenId(a.p, b.p) || a.d.date.localeCompare(b.d.date) || a.d.id.localeCompare(b.d.id));
  for (const { p, d } of pairs) {
    if (usedP.has(key(p)) || usedD.has(d.id)) continue;
    usedP.add(key(p));
    usedD.add(d.id);
    matches.push({ depositId: d.id, depositDate: d.date, depositAmount: d.amount, payouts: [brief(p)], kind: 'exact', difference: 0 });
  }

  // 2. combined
  for (const d of deposits) {
    if (usedD.has(d.id) || d.amount < 0) continue;
    const pool = expected
      .filter((p) => !usedP.has(key(p)) && fits(p, d) && p.amount > 0 && p.amount < d.amount)
      .sort((a, b) => Math.abs(businessDaysBetween(a.date, d.date)) - Math.abs(businessDaysBetween(b.date, d.date)) || byDateThenId(a, b))
      .slice(0, MAX_CANDIDATES);
    const found = subsetSum(pool, d.amount);
    if (!found) continue;
    for (const p of found) usedP.add(key(p));
    usedD.add(d.id);
    matches.push({ depositId: d.id, depositDate: d.date, depositAmount: d.amount, payouts: found.map(brief), kind: 'combined', difference: 0 });
    exceptions.push({
      kind: 'combined_deposit',
      severity: 'info',
      source: found[0]!.source,
      refs: [d.id, ...found.map((p) => p.id)],
      date: d.date,
      amount: d.amount,
      message: `The ${formatUsd(d.amount)} deposit on ${d.date} ("${d.description}") is ${found.length} payouts together: ${found.map((p) => `${p.id} (${formatUsd(p.amount)})`).join(' + ')}.`,
      action: 'Nothing. When recording it in the books, apply the one deposit to all of these payouts.',
    });
  }

  // 3. near
  const near: { p: Payout; d: BankLine; diff: number; dist: number }[] = [];
  for (const p of expected) {
    if (usedP.has(key(p))) continue;
    for (const d of deposits) {
      if (usedD.has(d.id) || !fits(p, d) || Math.sign(d.amount) !== Math.sign(p.amount)) continue;
      const diff = d.amount - p.amount;
      if (Math.abs(diff) <= Math.abs(p.amount) * 0.1) near.push({ p, d, diff, dist: Math.abs(businessDaysBetween(p.date, d.date)) });
    }
  }
  near.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff) || a.dist - b.dist || byDateThenId(a.p, b.p));
  for (const { p, d, diff } of near) {
    if (usedP.has(key(p)) || usedD.has(d.id)) continue;
    usedP.add(key(p));
    usedD.add(d.id);
    matches.push({ depositId: d.id, depositDate: d.date, depositAmount: d.amount, payouts: [brief(p)], kind: 'mismatch', difference: diff });
    exceptions.push({
      kind: 'amount_mismatch',
      severity: 'review',
      source: p.source,
      payoutId: p.id,
      refs: [p.id, d.id],
      date: d.date,
      amount: diff,
      message: `Payout ${p.id} for ${formatUsd(p.amount)} (${p.date}) arrived as ${formatUsd(d.amount)} on ${d.date}: ${formatUsd(Math.abs(diff))} ${diff < 0 ? 'short' : 'over'}. Nothing else in the window fits.`,
      action: `Ask the bank about the ${formatUsd(Math.abs(diff))} and compare the payout detail in ${processorName(sources.get(p.source)!)}. The entry books the payout as paid; the difference stays in the clearing account until it's explained.`,
    });
  }

  // 4. leftovers
  const unmatchedPayouts: MatchResult['unmatchedPayouts'] = [];
  for (const p of expected) {
    if (usedP.has(key(p))) continue;
    const due = addBusinessDays(p.date, window);
    if (due > statement.end) {
      unmatchedPayouts.push({ payout: p, status: 'in_transit' });
      continue;
    }
    unmatchedPayouts.push({ payout: p, status: 'missing' });
    exceptions.push({
      kind: 'missing_deposit',
      severity: 'review',
      source: p.source,
      payoutId: p.id,
      refs: [p.id],
      date: p.date,
      amount: p.amount,
      message:
        p.amount >= 0
          ? `Payout ${p.id} for ${formatUsd(p.amount)} on ${p.date} is marked ${p.status} by ${processorName(sources.get(p.source)!)}, but no deposit for it reached the bank by ${due} (${window} business days later).`
          : `Withdrawal ${p.id} for ${formatUsd(-p.amount)} on ${p.date} is marked ${p.status} by ${processorName(sources.get(p.source)!)}, but no matching debit left the bank by ${due} (${window} business days later).`,
      action: `Check the payout's trace number and status in ${processorName(sources.get(p.source)!)}, and the bank account it was sent to. Until it arrives it stays in the clearing account.`,
    });
  }
  // Unmatched debits are left alone: processor bills and app charges share the payout descriptor.
  const unmatchedDeposits = deposits.filter((d) => !usedD.has(d.id) && d.amount > 0 && d.date >= statement.start);
  const firstPayout = expected[0]?.date ?? statement.start;
  for (const d of unmatchedDeposits) {
    if (businessDaysBetween(firstPayout, d.date) < window) continue; // could belong to a payout from before the data starts
    // Several sources can share a descriptor (three Shopify stores all read SHOPIFY), so name every one it could be.
    const from = books.sources.filter((s) => pattern.get(s.id)!.test(d.description));
    exceptions.push({
      kind: 'unmatched_deposit',
      severity: 'review',
      source: from[0]!.id,
      refs: [d.id],
      date: d.date,
      amount: d.amount,
      message: `A ${formatUsd(d.amount)} deposit on ${d.date} ("${d.description}") looks like it came from ${from.length > 1 ? `a payment processor (it reads like ${from.map((s) => s.name).join(', ')})` : 'a payment processor'}, but no payout in the data accounts for it.`,
      action: "Find out what it is (a loan or cash advance, a payout from an account that isn't in books.yml, a reserve release) and book it by hand. Don't apply it to the clearing account.",
    });
  }

  // failed payouts: not expected at the bank; say where the money went
  for (const p of payouts.filter((x) => x.status === 'failed' || x.status === 'canceled')) {
    const back = txns.find((t) => t.type === 'payout_failure' && t.relatedId === p.id && t.source === p.source);
    exceptions.push({
      kind: 'failed_payout',
      severity: 'review',
      source: p.source,
      payoutId: p.id,
      refs: [p.id, ...(back ? [back.payoutId] : [])],
      date: p.date,
      amount: p.amount,
      message: back
        ? `Payout ${p.id} for ${formatUsd(p.amount)} on ${p.date} ${p.status === 'failed' ? 'failed' : 'was canceled'}; the money went back to the balance and left again in payout ${back.payoutId}. No deposit is expected for ${p.id}.`
        : `Payout ${p.id} for ${formatUsd(p.amount)} on ${p.date} ${p.status === 'failed' ? 'failed' : 'was canceled'}, and no later payout in the data returns it yet.`,
      action: back
        ? 'Check the bank details on file with the processor so the next one goes through. The entries already move the money through clearing.'
        : 'Check the bank details on file with the processor. The money stays in the clearing account until a later payout returns it.',
    });
  }

  matches.sort((a, b) => a.depositDate.localeCompare(b.depositDate) || a.depositId.localeCompare(b.depositId));
  return { matches, exceptions, unmatchedPayouts, unmatchedDeposits, statementEnd: statement.end };
}

function byDateThenId(a: Payout, b: Payout): number {
  return a.date.localeCompare(b.date) || a.source.localeCompare(b.source) || a.id.localeCompare(b.id);
}

/** The smallest set of 2..4 payouts summing exactly to `target`, preferring the earliest-listed (closest) ones. */
function subsetSum(pool: Payout[], target: Cents): Payout[] | null {
  for (let size = 2; size <= Math.min(MAX_COMBINED, pool.length); size++) {
    const pick: number[] = [];
    const walk = (start: number, left: Cents): boolean => {
      if (pick.length === size) return left === 0;
      for (let i = start; i < pool.length; i++) {
        if (pool[i]!.amount > left) continue;
        pick.push(i);
        if (walk(i + 1, left - pool[i]!.amount)) return true;
        pick.pop();
      }
      return false;
    };
    if (walk(0, target)) return pick.map((i) => pool[i]!);
  }
  return null;
}

export const processorName = (s: Source) => (s.kind === 'stripe' ? 'Stripe' : 'Shopify Payments');
