/**
 * `settle plan`: every journal entry for a month's payouts, every deposit
 * match, every exception, and a hash of the entries a person approves.
 *
 * Nothing here writes to an accounting system. The plan is files on disk:
 *   out/<month>/plan.json          the whole plan (what approve and export read)
 *   out/<month>/journal-lines.csv  one row per entry line
 *   out/<month>/splits.csv         one row per transaction per line: where each line's number came from
 *   out/<month>/matches.csv        payout <-> deposit matches (all months, so balances can roll forward)
 *   out/<month>/bank-lines.csv     the statement, normalized
 *   out/<month>/exceptions.csv     the exceptions, worst first
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Books, Source } from './config.js';
import { addBusinessDays, addDays, monthRange } from './dates.js';
import { sortExceptions, type SettleException } from './exceptions.js';
import { loadStatements, type Statement } from './io/bank.js';
import { checkMapping, loadChart } from './io/coa.js';
import { toCsv } from './io/csv.js';
import { buildEntries, type Entry, type Split } from './ledger/split.js';
import { matchDeposits, type Match, type MatchResult } from './match/deposits.js';
import { loadSource, type Payout, type SourceData, type Txn } from './model.js';
import { formatUsd, toDecimal } from './money.js';

export interface Workspace {
  books: Books;
  data: Map<string, SourceData>;
  statement: Statement;
}

export function loadWorkspace(books: Books): Workspace {
  if (books.chartFile) {
    const problems = checkMapping(books, loadChart(books.chartFile));
    if (problems.length) throw new Error(`books.yml posts to accounts QuickBooks won't accept:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  }
  const data = new Map(books.sources.map((s) => [s.id, loadSource(join(books.dataDir, s.id), s.id)]));
  return { books, data, statement: loadStatements(books) };
}

export interface Plan {
  period: string;
  company: string;
  /** sha256 of the period's entries; approval and export check it. */
  hash: string;
  statement: { start: string; end: string; lines: number };
  entries: Entry[];
  exceptions: SettleException[];
  /** Matches whose deposit or any payout falls in the period. */
  matches: Match[];
  sources: { id: string; name: string; kind: Source['kind']; code: string }[];
}

export interface PlanRun {
  plan: Plan;
  /** Each period entry's splits, by journal number. */
  splits: Map<string, Split[]>;
  all: { entries: Entry[]; match: MatchResult };
}

/** The dates each source's data and the bank statement cover. */
export function coverage(ws: Workspace): { sources: { id: string; from: string; to: string }[]; statement: { start: string; end: string } } {
  const sources = ws.books.sources.map((s) => {
    const d = ws.data.get(s.id)!;
    if (d.window) return { id: s.id, ...d.window };
    // No sync.json (files made by hand): the first and last day with any activity.
    const dates = [...d.txns.map((t) => t.date), ...[...d.orders.values()].map((o) => o.date)].sort();
    return { id: s.id, from: dates[0] ?? '', to: dates[dates.length - 1] ?? '' };
  });
  return { sources, statement: { start: ws.statement.start, end: ws.statement.end } };
}

/**
 * A month can only be planned and tied out if every source's orders and
 * transactions, and the bank statement, cover all of it. Otherwise the checks
 * would pass on missing data.
 */
export function checkCovered(ws: Workspace, period: string): void {
  const { start, end } = monthRange(period);
  const last = addDays(end, -1);
  const cov = coverage(ws);
  const gaps = cov.sources.filter((s) => !s.from || s.from > start || s.to < last).map((s) => (s.from ? `${s.id} has data from ${s.from} to ${s.to}` : `${s.id} has no data`));
  if (cov.statement.start > start || cov.statement.end < last) gaps.push(`the bank statement runs ${cov.statement.start} to ${cov.statement.end}`);
  for (const g of ws.statement.gaps ?? []) {
    // A month-end payout's deposit can land up to the matching window later, so a gap just past the month matters too.
    if (g.from <= addBusinessDays(last, ws.books.bank.window) && g.to >= start) gaps.push(`no statement file covers ${g.from} to ${g.to}`);
  }
  if (gaps.length) throw new Error(`${period} isn't fully covered by the data: ${gaps.join('; ')}. Sync (and download the statement) through ${last} first.`);
}

export function makePlan(ws: Workspace, period: string): PlanRun {
  checkCovered(ws, period);
  const { start, end } = monthRange(period);
  const inPeriod = (d: string) => d >= start && d < end;
  const { books } = ws;

  const payouts: Payout[] = [];
  const txns: Txn[] = [];
  const entries: Entry[] = [];
  const splits = new Map<string, Split[]>();
  const exceptions: SettleException[] = [];
  for (const source of books.sources) {
    const data = ws.data.get(source.id)!;
    payouts.push(...data.payouts);
    txns.push(...data.txns);
    const built = buildEntries({ books, source, data }, data.payouts);
    entries.push(...built.entries);
    for (const [k, v] of built.splits) splits.set(k, v);
    exceptions.push(...built.exceptions);
  }
  const match = matchDeposits(books, payouts, ws.statement.lines, txns, ws.statement);
  exceptions.push(...match.exceptions);

  const periodEntries = entries.filter((e) => inPeriod(e.date)).sort((a, b) => a.date.localeCompare(b.date) || a.journalNo.localeCompare(b.journalNo));
  const periodPayouts = new Set(periodEntries.map((e) => `${e.source}/${e.payoutId}`));
  const periodExceptions = sortExceptions(exceptions.filter((x) => (x.payoutId ? periodPayouts.has(`${x.source}/${x.payoutId}`) : inPeriod(x.date))));
  // In transit at month end: paid in the period, deposited after it (or not yet).
  for (const e of periodEntries) {
    const m = match.matches.find((m) => m.payouts.some((p) => p.source === e.source && p.id === e.payoutId));
    const pending = match.unmatchedPayouts.find((u) => u.payout.source === e.source && u.payout.id === e.payoutId && u.status === 'in_transit');
    if ((m && m.depositDate >= end) || pending) {
      const p = payouts.find((x) => x.source === e.source && x.id === e.payoutId)!;
      periodExceptions.push({
        kind: 'in_transit',
        severity: 'info',
        source: e.source,
        payoutId: e.payoutId,
        refs: m ? [e.payoutId, m.depositId] : [e.payoutId],
        date: e.date,
        amount: p.amount,
        message: m
          ? `Payout ${e.payoutId} for ${formatUsd(p.amount)} on ${e.date} reached the bank on ${m.depositDate}, after month end.`
          : `Payout ${e.payoutId} for ${formatUsd(p.amount)} on ${e.date} hasn't reached the bank by the statement's last day (${ws.statement.end}); it's within its window.`,
        action: 'Nothing. It sits in the clearing account at month end and clears next month.',
      });
    }
  }
  const periodMatches = match.matches.filter((m) => inPeriod(m.depositDate) || m.payouts.some((p) => inPeriod(p.date)));

  const plan: Plan = {
    period,
    company: books.company,
    hash: hashEntries(periodEntries, books),
    statement: { start: ws.statement.start, end: ws.statement.end, lines: ws.statement.lines.length },
    entries: periodEntries,
    exceptions: sortExceptions(periodExceptions),
    matches: periodMatches,
    sources: books.sources.map((s) => ({ id: s.id, name: s.name, kind: s.kind, code: s.code })),
  };
  return { plan, splits: new Map(periodEntries.map((e) => [e.journalNo, splits.get(e.journalNo)!])), all: { entries, match } };
}


/**
 * The approval covers everything that ends up in an import file: each entry's
 * number, date, memo, hold state and lines, each source's class, and the export
 * settings (date formats, Xero tax rate). Change any of them and the plan must
 * be approved again.
 */
export function hashEntries(entries: Entry[], books: Books): string {
  const canonical = {
    export: books.export,
    classes: Object.fromEntries(books.sources.map((s) => [s.id, s.class ?? ''])),
    entries: entries.map((e) => ({
      j: e.journalNo,
      s: e.source,
      d: e.date,
      m: e.memo,
      h: e.held,
      l: e.lines.map((l) => [l.account.qbo, l.account.xero ?? '', l.amount, l.description]),
    })),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function entryHash(e: Entry, books: Books): string {
  return hashEntries([e], books).slice(0, 16);
}

export function planDir(books: Books, period: string, out?: string): string {
  return join(out ?? join(dirname(books.file), 'out'), period);
}

/** Writes the plan's files; returns the folder. */
export function writePlan(ws: Workspace, run: PlanRun, dir: string): void {
  const { plan } = run;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');

  const classOf = new Map(ws.books.sources.map((s) => [s.id, s.class ?? '']));
  writeFileSync(
    join(dir, 'journal-lines.csv'),
    toCsv(
      ['journal_no', 'source', 'payout_id', 'date', 'held', 'line', 'label', 'category', 'account', 'xero_code', 'class', 'amount', 'description'],
      plan.entries.flatMap((e) =>
        e.lines.map((l, i) => ({
          journal_no: e.journalNo,
          source: e.source,
          payout_id: e.payoutId,
          date: e.date,
          held: e.held,
          line: i + 1,
          label: l.label,
          category: l.category,
          account: l.account.qbo,
          xero_code: l.account.xero ?? '',
          class: classOf.get(e.source),
          amount: toDecimal(l.amount),
          description: l.description,
        })),
      ),
    ),
  );

  writeFileSync(
    join(dir, 'splits.csv'),
    toCsv(
      ['journal_no', 'source', 'payout_id', 'txn_id', 'txn_type', 'order_id', 'line', 'category', 'amount'],
      plan.entries.flatMap((e) =>
        (run.splits.get(e.journalNo) ?? []).map((s) => ({
          journal_no: s.journalNo,
          source: e.source,
          payout_id: e.payoutId,
          txn_id: s.txnId,
          txn_type: s.txnType,
          order_id: s.orderId,
          line: s.label,
          category: s.category,
          amount: toDecimal(s.amount),
        })),
      ),
    ),
  );

  writeFileSync(
    join(dir, 'matches.csv'),
    toCsv(
      ['deposit_id', 'deposit_date', 'deposit_amount', 'kind', 'difference', 'source', 'payout_id', 'payout_date', 'payout_amount'],
      run.all.match.matches.flatMap((m) =>
        m.payouts.map((p) => ({
          deposit_id: m.depositId,
          deposit_date: m.depositDate,
          deposit_amount: toDecimal(m.depositAmount),
          kind: m.kind,
          difference: toDecimal(m.difference),
          source: p.source,
          payout_id: p.id,
          payout_date: p.date,
          payout_amount: toDecimal(p.amount),
        })),
      ),
    ),
  );

  writeFileSync(
    join(dir, 'bank-lines.csv'),
    toCsv(['id', 'date', 'amount', 'description'], ws.statement.lines.map((l) => ({ ...l, amount: toDecimal(l.amount) }))),
  );

  writeFileSync(
    join(dir, 'exceptions.csv'),
    toCsv(
      ['severity', 'kind', 'source', 'payout_id', 'date', 'amount', 'refs', 'message', 'action'],
      plan.exceptions.map((x) => ({ ...x, payout_id: x.payoutId ?? '', amount: toDecimal(x.amount), refs: x.refs.join(' ') })),
    ),
  );
}
