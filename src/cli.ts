#!/usr/bin/env node
/**
 * settle: Shopify Payments and Stripe payouts tied to the bank deposit, split
 * into journal entries a person approves, exported for QuickBooks Online or
 * Xero, with a month-end tie-out to the cent. Read-only toward every system.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadBooks, type Books } from './config.js';
import { addDays, isIsoDate } from './dates.js';
import { EXCEPTION_KINDS } from './exceptions.js';
import { exportPlan, approve, readApproval } from './export/run.js';
import type { Target } from './export/formats.js';
import { formatUsd } from './money.js';
import { loadWorkspace, makePlan, planDir, writePlan, type Plan } from './plan.js';
import { renderReport } from './report/html.js';
import { sampleFiles } from './sample/generate.js';
import { tieOut, type TieOut } from './tieout.js';
import { syncShopify } from './connectors/shopify.js';
import { syncStripe } from './connectors/stripe.js';

const HELP = `settle: payouts tied to the bank, entries ready for QuickBooks or Xero

  settle check                                  check books.yml, the chart of accounts, the data and the statement
  settle plan    --period 2026-11               build the month's entries, matches and exceptions (writes out/2026-11/)
  settle approve --period 2026-11 --hash <h> --by "Name"
                                                approve exactly the plan you reviewed
  settle export  --period 2026-11 --to qbo      write the import file (qbo or xero); skips entries already exported
  settle tieout  --period 2026-11               the month-end tie-out, recomputed in SQL; writes report.html
  settle sync    shopify|stripe --since 2026-09-01 [--until 2026-12-04]
                                                read payouts from the API into the data folder (read-only)
  settle sample                                 regenerate the sample data (fixed seed)

Options: --books <file> (default ./books.yml), --out <dir> (default out/ beside books.yml)`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      books: { type: 'string', default: 'books.yml' },
      out: { type: 'string' },
      period: { type: 'string' },
      hash: { type: 'string' },
      by: { type: 'string' },
      to: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      source: { type: 'string' },
    },
  });
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return 0;
  }
  if (cmd === 'sample') return sample();

  const books = loadBooks(resolve(values.books!));
  const env = join(dirname(books.file), '.env');
  if (existsSync(env)) process.loadEnvFile(env); // tokens for `settle sync`, beside books.yml
  const period = () => {
    if (!values.period) throw new Error(`--period is required (a month like 2026-11)`);
    return values.period;
  };
  const outDir = (p: string) => planDir(books, p, values.out ? resolve(values.out) : undefined);
  const rel = (f: string) => relative(process.cwd(), f) || '.';

  switch (cmd) {
    case 'check': {
      const ws = loadWorkspace(books);
      console.log(`${books.company}: books.yml OK${books.chartFile ? ', every mapped account is in the chart of accounts' : ''}.`);
      for (const s of books.sources) {
        const d = ws.data.get(s.id)!;
        const dates = d.payouts.map((p) => p.date).sort();
        console.log(`  ${s.id.padEnd(16)} ${String(d.payouts.length).padStart(4)} payouts ${dates[0] ?? '-'} to ${dates[dates.length - 1] ?? '-'}, ${d.txns.length} transactions, ${d.orders.size} orders`);
      }
      console.log(`  bank statement   ${ws.statement.lines.length} lines, ${ws.statement.start} to ${ws.statement.end}`);
      return 0;
    }
    case 'plan': {
      const p = period();
      const ws = loadWorkspace(books);
      const run = makePlan(ws, p);
      const dir = outDir(p);
      writePlan(ws, run, dir);
      printPlan(books, run.plan, rel(dir));
      return 0;
    }
    case 'approve': {
      const p = period();
      if (!values.hash || !values.by) throw new Error('approve needs --hash (from `settle plan`) and --by "Name"');
      const { plan } = makePlan(loadWorkspace(books), p);
      const a = approve(plan, outDir(p), { hash: values.hash, by: values.by, log: join(dirname(books.ledgerFile), 'approvals.jsonl') });
      console.log(`Approved ${a.period} (${a.entries} entries, plan ${a.hash.slice(0, 12)}) by ${a.by} at ${a.at}.`);
      if (a.held.length) console.log(`${a.held.length} held ${a.held.length === 1 ? 'entry stays' : 'entries stay'} out of the export until fixed: ${a.held.join(', ')}`);
      console.log(`Next: settle export --period ${a.period} --to qbo   (or --to xero)`);
      return 0;
    }
    case 'export': {
      const p = period();
      const target = values.to as Target;
      if (target !== 'qbo' && target !== 'xero') throw new Error('--to must be qbo or xero');
      const { plan } = makePlan(loadWorkspace(books), p);
      const dir = outDir(p);
      const r = exportPlan(books, plan, dir, target, { ledger: books.ledgerFile });
      const lines = r.exported.reduce((a, e) => a + e.lines.length, 0);
      if (r.files.length) {
        console.log(`Wrote ${r.exported.length} entries (${lines} lines) for ${target === 'qbo' ? 'QuickBooks Online' : 'Xero'}:`);
        for (const f of r.files) console.log(`  ${rel(f)}`);
      } else console.log('Nothing new to export.');
      if (r.alreadyExported.length) console.log(`Skipped ${r.alreadyExported.length} entries already exported (${rel(books.ledgerFile)}).`);
      if (r.held.length) console.log(`Held back ${r.held.length}: ${r.held.map((e) => e.journalNo).join(', ')} (see the plan's exceptions).`);
      for (const c of r.changedSinceExport) {
        console.log(`CHANGED: ${c.entry.journalNo} differs from what was exported in ${c.exportedIn} on ${c.at.slice(0, 10)}. Not re-exported; post a correcting entry by hand.`);
      }
      if (r.files.length && target === 'qbo') console.log('Import: QuickBooks > Settings > Import data > Journal entries. Turn on "Warn if duplicate journal number is used" first.');
      if (r.files.length && target === 'xero') console.log('Import: Xero > Accounting > Manual journals > Import.');
      return r.changedSinceExport.length ? 1 : 0;
    }
    case 'tieout': {
      const p = period();
      const ws = loadWorkspace(books);
      const run = makePlan(ws, p);
      const dir = outDir(p);
      writePlan(ws, run, dir);
      const t = await tieOut(books, p, dir);
      writeFileSync(join(dir, 'tieout.json'), JSON.stringify(t, null, 2) + '\n');
      writeFileSync(join(dir, 'report.html'), renderReport({ books, plan: run.plan, tie: t, approval: readApproval(dir) }));
      printTieOut(books, t);
      console.log(`\nReport: ${rel(join(dir, 'report.html'))}`);
      return t.checks.every((c) => c.ok) ? 0 : 1;
    }
    case 'sync': {
      const which = positionals[0];
      if (!values.since || !isIsoDate(values.since)) throw new Error('sync needs --since (a date like 2026-09-01)');
      const until = values.until ?? new Date().toISOString().slice(0, 10);
      const sources = books.sources.filter((s) => (which === 'shopify' ? s.kind === 'shopify_payments' : which === 'stripe' ? s.kind === 'stripe' : false) && (!values.source || s.id === values.source));
      if (!sources.length) throw new Error(`No ${which ?? '?'} sources in books.yml${values.source ? ` with id ${values.source}` : ''}. Use: settle sync shopify|stripe`);
      // A week early, so payouts still in transit on the first day are in the data and their deposits match.
      const from = addDays(values.since, -7);
      console.log(`Reading ${from} to ${until} (a week before --since, for payouts in transit on ${values.since}).`);
      for (const s of sources) {
        const dir = join(books.dataDir, s.id);
        mkdirSync(dir, { recursive: true });
        const n = which === 'shopify' ? await syncShopify(s, dir, { since: from, until }) : await syncStripe(s, dir, { since: from, until });
        console.log(`${s.id}: ${n.payouts} payouts, ${n.txns} transactions, ${n.orders} orders -> ${rel(dir)}`);
      }
      return 0;
    }
    default:
      console.error(`Unknown command '${cmd}'.\n\n${HELP}`);
      return 2;
  }
}

function sample(): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'sample');
  for (const [file, text] of sampleFiles()) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  console.log(`Wrote the sample data to ${relative(process.cwd(), root) || '.'}`);
  return 0;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
const lpad = (s: string, n: number) => (s.length >= n ? s : ' '.repeat(n - s.length) + s);

function printPlan(books: Books, plan: Plan, dir: string): void {
  console.log(`${plan.company}, ${plan.period}: ${plural(plan.entries.length, 'payout')} from ${plural(books.sources.length, 'account')}, one journal entry each`);
  console.log('');
  console.log(`  ${pad('source', 24)}${lpad('payouts', 8)}${lpad('net', 15)}${lpad('sales', 15)}${lpad('fees', 12)}${lpad('held', 6)}`);
  for (const s of books.sources) {
    const es = plan.entries.filter((e) => e.source === s.id);
    const net = es.reduce((a, e) => a + e.lines[0]!.amount, 0);
    const sales = -es.reduce((a, e) => a + e.lines.filter((l) => l.label === 'Sales').reduce((b, l) => b + l.amount, 0), 0);
    const fees = es.reduce((a, e) => a + e.lines.filter((l) => l.category === 'fees').reduce((b, l) => b + l.amount, 0), 0);
    console.log(`  ${pad(s.name, 24)}${lpad(String(es.length), 8)}${lpad(formatUsd(net), 15)}${lpad(formatUsd(sales), 15)}${lpad(formatUsd(fees), 12)}${lpad(String(es.filter((e) => e.held).length), 6)}`);
  }
  const shown = plan.exceptions.filter((x) => x.severity !== 'info');
  const info = plan.exceptions.length - shown.length;
  console.log('');
  console.log(shown.length ? `Needs a person (${shown.length}):` : 'Nothing needs a person.');
  for (const x of shown) {
    console.log(`  ${x.severity === 'hold' ? 'HOLD  ' : 'review'}  ${EXCEPTION_KINDS[x.kind]}: ${x.message}`);
  }
  if (info) {
    const kinds = new Map<string, number>();
    for (const x of plan.exceptions.filter((x) => x.severity === 'info')) kinds.set(EXCEPTION_KINDS[x.kind], (kinds.get(EXCEPTION_KINDS[x.kind]) ?? 0) + 1);
    console.log(`Explained, no action (${info}): ${[...kinds].map(([k, n]) => `${k.toLowerCase()} ${n}`).join(', ')}`);
  }
  console.log('');
  console.log(`Plan ${plan.hash.slice(0, 12)} written to ${dir}/ (plan.json, journal-lines.csv, splits.csv, exceptions.csv).`);
  console.log(`To approve it: settle approve --period ${plan.period} --hash ${plan.hash.slice(0, 12)} --by "Your name"`);
}

function printTieOut(books: Books, t: TieOut): void {
  const name = new Map(books.sources.map((s) => [s.id, s.name]));
  console.log(`Tie-out ${t.period} (recomputed in DuckDB from the files):`);
  for (const c of t.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'}  ${pad(c.name, 52)} ${c.detail}`);
  console.log('');
  console.log(`  ${pad('clearing account', 24)}${lpad('opening', 13)}${lpad('+ payouts', 14)}${lpad('- deposits', 14)}${lpad('= closing', 13)}${lpad('unexplained', 13)}`);
  for (const s of t.sources) {
    const c = s.clearing;
    console.log(`  ${pad(name.get(s.source)!, 24)}${lpad(formatUsd(c.opening), 13)}${lpad(formatUsd(c.payouts + c.returned), 14)}${lpad(formatUsd(c.deposits), 14)}${lpad(formatUsd(c.closing), 13)}${lpad(formatUsd(c.unexplained), 13)}`);
  }
  console.log('');
  console.log(`  ${pad('sales tax', 24)}${lpad('order basis', 14)}${lpad('booked', 13)}${lpad('timing', 13)}${lpad('other way', 13)}${lpad('unexplained', 13)}`);
  for (const s of t.sources) {
    const x = s.tax;
    const other = x.otherWay.reduce((a, o) => a + o.tax, 0) + x.partlyOtherWay - x.refundedOtherWay;
    const timing = x.paidOutLater - x.orderedEarlier - x.refundPaidOutLater + x.refundedEarlier - x.refundEstimated;
    console.log(`  ${pad(name.get(s.source)!, 24)}${lpad(formatUsd(x.reportBasis), 14)}${lpad(formatUsd(x.booked), 13)}${lpad(formatUsd(timing), 13)}${lpad(formatUsd(other), 13)}${lpad(formatUsd(x.unexplained), 13)}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
