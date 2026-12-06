/**
 * The month-end report: one self-contained HTML page (no scripts) with the
 * tie-out checks, what needs a person, the clearing roll-forward per source,
 * the sales tax reconciliation, and one payout's import rows with the
 * transactions behind them. `settle tieout` writes it; the Pages site is the
 * same page for the sample months.
 */
import type { Books } from '../config.js';
import { EXCEPTION_KINDS, type SettleException } from '../exceptions.js';
import type { Approval } from '../export/run.js';
import { qboColumns, qboRows, XERO_COLUMNS, xeroRows } from '../export/formats.js';
import type { Entry } from '../ledger/split.js';
import { formatUsd } from '../money.js';
import type { Plan } from '../plan.js';
import type { TieOut } from '../tieout.js';

export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (period: string) => `${MONTHS[Number(period.slice(5)) - 1]} ${period.slice(0, 4)}`;
const short = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]!.slice(0, 3)} ${Number(date.slice(8))}`;

const usd = (c: number) => esc(formatUsd(c));
/** Accounting style: negatives in parentheses, zero as a dash. */
const acct = (c: number) => (c === 0 ? '<span class="zero">–</span>' : c < 0 ? `(${usd(-c)})` : usd(c));
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export interface ReportInput {
  books: Books;
  plan: Plan;
  tie: TieOut;
  approval: Approval | null;
  /** Extra <head> tags (the Pages site adds link-card tags). */
  head?: string;
  /** Links to other months: period -> href. */
  months?: { period: string; href: string }[];
  /** A line under the title saying where the data came from. */
  dataNote?: string;
  /** Footer HTML. */
  footer?: string;
}

/** The payout shown line by line: one with a chargeback if the month has one, else the largest. */
export function featuredEntry(plan: Plan): Entry | undefined {
  const withDispute = plan.entries.find((e) => e.lines.some((l) => l.label === 'Chargebacks'));
  return withDispute ?? [...plan.entries].sort((a, b) => b.lines[0]!.amount - a.lines[0]!.amount)[0];
}

export function renderReport(r: ReportInput): string {
  const { books, plan, tie } = r;
  const name = new Map(books.sources.map((s) => [s.id, s.name]));
  const ok = tie.checks.every((c) => c.ok);
  const action = plan.exceptions.filter((x) => x.severity !== 'info');
  const info = plan.exceptions.filter((x) => x.severity === 'info');
  const payouts = tie.sources.reduce((a, s) => a + s.payouts.total, 0);
  const entriesTotal = tie.sources.reduce((a, s) => a + s.entries.total, 0);
  const deposits = tie.sources.reduce((a, s) => a + s.clearing.deposits, 0);
  const closing = tie.sources.reduce((a, s) => a + s.clearing.closing, 0);
  const held = plan.entries.filter((e) => e.held).length;

  const title = `${books.company}: ${monthName(plan.period)} payouts tie-out`;
  const featured = featuredEntry(plan);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${r.head ?? `<title>${esc(title)}</title>`}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body>
<header>
  <div class="top">
    <span class="brand">settle · ${esc(books.company)}</span>
    ${r.months?.length ? `<nav class="months">${r.months.map((m) => `<a href="${esc(m.href)}"${m.period === plan.period ? ' aria-current="page"' : ''}>${esc(monthName(m.period).split(' ')[0]!.slice(0, 3))}</a>`).join('')}</nav>` : ''}
  </div>
  <h1>${esc(monthName(plan.period))}: ${ok ? 'payouts, deposits and entries <em>tie out to the cent</em>.' : '<em class="bad">the tie-out found a difference</em>.'}</h1>
  <p class="lede">${plural(plan.entries.length, 'payout')} from ${plural(books.sources.length, 'account')}, ${plural(plan.entries.length, 'journal entry', 'journal entries')} through clearing, matched against ${plan.statement.lines} lines of the bank statement. ${action.length ? `<strong>${action.length} ${action.length === 1 ? 'thing needs' : 'things need'} a person</strong>; ${info.length} more are explained below.` : 'Nothing needs a person.'}</p>
  ${r.dataNote ? `<p class="note">${r.dataNote}</p>` : ''}
</header>

<main>
<section class="cards" aria-label="Totals">
  <div class="card"><span>Payouts</span><b>${usd(payouts)}</b><small>${tie.sources.reduce((a, s) => a + s.payouts.n, 0)} from ${plural(books.sources.length, 'account')}</small></div>
  <div class="card"><span>Journal entries</span><b>${usd(entriesTotal)}</b><small>${payouts === entriesTotal ? 'equal to payouts' : `<span class="bad">${usd(entriesTotal - payouts)} off</span>`}${held ? `, ${held} held` : ''}</small></div>
  <div class="card"><span>Deposited this month</span><b>${usd(deposits)}</b><small>applied to payouts</small></div>
  <div class="card"><span>In clearing at ${esc(short(lastDay(tie.end)))}</span><b>${usd(closing)}</b><small>${tie.sources.every((s) => s.clearing.unexplained === 0) ? 'every cent explained' : '<span class="bad">not fully explained</span>'}</small></div>
</section>

<section>
  <h2>Checks</h2>
  <p class="sub">Recomputed in SQL (DuckDB) from the raw processor files, the bank statement and the plan's own files, separately from the code that built the entries.</p>
  <ul class="checks">
    ${tie.checks.map((c) => `<li class="${c.ok ? 'ok' : 'fail'}"><span class="mark" aria-hidden="true">${c.ok ? '✓' : '✕'}</span><span class="name">${esc(c.name)}</span><span class="detail">${esc(c.detail)}</span></li>`).join('\n    ')}
  </ul>
</section>

<section>
  <h2>Needs a person <span class="count">${action.length}</span></h2>
  ${action.length ? `<ol class="exceptions">${action.map((x) => exceptionHtml(x, name)).join('')}</ol>` : '<p class="sub">Nothing this month.</p>'}
  ${info.length ? `<details class="info"><summary>Explained, no action needed <span class="count">${info.length}</span> <span class="kinds">${groupKinds(info)}</span></summary>${infoHtml(info, name)}</details>` : ''}
</section>

<section>
  <h2>Clearing accounts</h2>
  <p class="sub">Each payout's entry debits its clearing account; the bank deposit, recorded against the same account, clears it. What's left at month end is money on its way, and the report says which.</p>
  <div class="table"><table>
    <thead><tr><th></th>${tie.sources.map((s) => `<th class="r">${esc(name.get(s.source)!)}</th>`).join('')}<th class="r">Total</th></tr></thead>
    <tbody>
      ${rollRow('Opening balance', tie, (s) => s.clearing.opening)}
      ${rollRow('Payouts (entries)', tie, (s) => s.clearing.payouts)}
      ${tie.sources.some((s) => s.clearing.returned) ? rollRow('Failed payout returned', tie, (s) => s.clearing.returned) : ''}
      ${rollRow('Deposits', tie, (s) => -s.clearing.deposits)}
      ${rollRow('Closing balance', tie, (s) => s.clearing.closing, 'total')}
      <tr class="group"><td colspan="${tie.sources.length + 2}">Made of</td></tr>
      ${rollRow('Deposited after month end', tie, (s) => s.clearing.depositedAfter, 'sub')}
      ${rollRow('No deposit found', tie, (s) => s.clearing.noDeposit, 'sub')}
      ${rollRow('Deposit short of payout', tie, (s) => s.clearing.short, 'sub')}
      ${rollRow('Failed, not yet returned', tie, (s) => s.clearing.failed, 'sub')}
      ${rollRow('Unexplained', tie, (s) => s.clearing.unexplained, 'total')}
    </tbody>
  </table></div>
  <p class="sub">settle doesn't read your books. Once the month's entries and deposits are recorded, each clearing account in QuickBooks or Xero should show the closing balance above; that comparison is the sign-off.</p>
  ${tie.deposits.some((d) => d.unapplied) ? `<p class="sub">Processor-looking deposits not applied to any payout: ${tie.deposits.filter((d) => d.unapplied).map((d) => `${usd(d.unapplied)} matching /${esc(d.pattern)}/`).join(', ')} (listed above).</p>` : ''}
</section>

<section>
  <h2>Sales tax</h2>
  <p class="sub">Tax on the month's orders and refunds, by order date (how the processors' tax reports count it), against the tax the payout entries booked. Every difference is put in a named bucket.</p>
  <div class="table"><table>
    <thead><tr><th></th>${tie.sources.map((s) => `<th class="r">${esc(name.get(s.source)!)}</th>`).join('')}<th class="r">Total</th></tr></thead>
    <tbody>
      ${rollRow('Tax on orders this month', tie, (s) => s.tax.ordersTax)}
      ${rollRow('Tax refunded this month', tie, (s) => -s.tax.refundsTax)}
      ${rollRow('Order-date basis', tie, (s) => s.tax.reportBasis, 'total')}
      <tr class="group"><td colspan="${tie.sources.length + 2}">Not booked from payouts</td></tr>
      ${gatewayRows(tie)}
      ${rollRow('Orders paid partly another way', tie, (s) => -s.tax.partlyOtherWay, 'sub')}
      ${rollRow('Refunds made another way', tie, (s) => s.tax.refundedOtherWay, 'sub')}
      <tr class="group"><td colspan="${tie.sources.length + 2}">Timing</td></tr>
      ${rollRow('Ordered this month, paid out next', tie, (s) => -s.tax.paidOutLater, 'sub')}
      ${rollRow('Ordered last month, paid out this', tie, (s) => s.tax.orderedEarlier, 'sub')}
      ${rollRow('Refunded this month, paid out next', tie, (s) => s.tax.refundPaidOutLater, 'sub')}
      ${rollRow('Refunded last month, paid out this', tie, (s) => -s.tax.refundedEarlier, 'sub')}
      ${tie.sources.some((s) => s.tax.refundEstimated) ? rollRow('Refund tax estimated from the order', tie, (s) => s.tax.refundEstimated, 'sub') : ''}
      ${rollRow('Booked from payouts', tie, (s) => s.tax.booked, 'total')}
      ${rollRow('Unexplained', tie, (s) => s.tax.unexplained, 'total')}
    </tbody>
  </table></div>
  <p class="sub">Orders paid by PayPal or a gift card never pass through these payouts. Their sales and tax need entries of their own (from PayPal's statement; a redemption against gift card liability), or the sales tax liability will be short.</p>
</section>

${featured ? featuredSection(books, plan, featured, name) : ''}

<section>
  <h2>All entries <span class="count">${plan.entries.length}</span></h2>
  <details><summary>Every payout this month, its entry and where its deposit landed</summary>
  <div class="table"><table>
    <thead><tr><th>Journal No.</th><th>Date</th><th>Account</th><th class="r">Net</th><th class="r">Lines</th><th>Deposit</th></tr></thead>
    <tbody>${plan.entries.map((e) => `<tr${e.held ? ' class="held"' : ''}><td><code>${esc(e.journalNo)}</code></td><td>${esc(e.date)}</td><td>${esc(name.get(e.source)!)}</td><td class="r">${usd(e.lines[0]!.amount)}</td><td class="r">${e.lines.length}</td><td>${depositCell(plan, e)}</td></tr>`).join('')}</tbody>
  </table></div>
  </details>
</section>

<section class="approval">
  <h2>Approval</h2>
  ${
    r.approval && r.approval.hash === plan.hash
      ? `<p>Approved by <strong>${esc(r.approval.by)}</strong> on ${esc(r.approval.at.slice(0, 10))} (plan <code>${esc(plan.hash.slice(0, 12))}</code>). Export writes only these entries, and skips any already exported.</p>`
      : `<p>Not approved yet. Nothing can be exported until a person approves this exact plan:</p><pre><code>settle approve --period ${esc(plan.period)} --hash ${esc(plan.hash.slice(0, 12))} --by "Your name"</code></pre>`
  }
</section>
</main>
${r.footer ? `<footer>${r.footer}</footer>` : ''}
</body>
</html>
`;
}

function featuredSection(books: Books, plan: Plan, featured: Entry, name: Map<string, string>): string {
  return `<section>
  <h2>One payout, as it will be imported</h2>
  <p class="sub">${esc(name.get(featured.source)!)} payout <code>${esc(featured.payoutId)}</code> on ${esc(featured.date)}: ${featured.lines[0]!.txns.length} transactions, one entry. ${depositLine(plan, featured)}</p>
  <div class="table"><table class="import">
    <thead><tr>${qboColumns(books).map((c) => `<th${c === 'Debits' || c === 'Credits' ? ' class="r"' : ''}>${esc(c)}</th>`).join('')}</tr></thead>
    <tbody>${qboRows(books, [featured])
      .map((row) => `<tr>${qboColumns(books).map((c) => `<td${c === 'Debits' || c === 'Credits' ? ' class="r"' : c === 'Account Name' || c === 'Description' ? ' class="wrap"' : ''}>${esc(row[c] ?? '')}</td>`).join('')}</tr>`)
      .join('')}</tbody>
    <tfoot><tr><td colspan="3">Total</td><td class="r">${usd(featured.lines.filter((l) => l.amount > 0).reduce((a, l) => a + l.amount, 0))}</td><td class="r">${usd(-featured.lines.filter((l) => l.amount < 0).reduce((a, l) => a + l.amount, 0))}</td><td colspan="${qboColumns(books).length - 5}"></td></tr></tfoot>
  </table></div>
  <details><summary>The same entry for Xero</summary>
  <div class="table"><table class="import">
    <thead><tr>${XERO_COLUMNS.slice(0, 6).map((c) => `<th${c === '*Amount' ? ' class="r"' : ''}>${esc(c)}</th>`).join('')}</tr></thead>
    <tbody>${xeroRows(books, [featured]).map((row) => `<tr>${XERO_COLUMNS.slice(0, 6).map((c) => `<td${c === '*Amount' ? ' class="r"' : c === '*Narration' || c === 'Description' ? ' class="wrap"' : ''}>${esc(row[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>
  </details>
</section>`;
}

function lastDay(end: string): string {
  const d = new Date(`${end}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function exceptionHtml(x: SettleException, name: Map<string, string>): string {
  return `<li class="x ${x.severity}">
    <div class="xh"><span class="sev">${x.severity === 'hold' ? 'Held' : x.severity === 'review' ? 'Review' : 'Explained'}</span><span class="kind">${esc(EXCEPTION_KINDS[x.kind])}</span><span class="src">${esc(name.get(x.source) ?? x.source)} · ${esc(short(x.date))}</span><span class="amt"><small>${esc(AMOUNT_LABEL[x.kind] ?? '')}</small> ${usd(x.amount)}</span></div>
    <p>${esc(x.message)}</p>
    <p class="act">${esc(x.action)}</p>
  </li>`;
}

/** Explained items: a card each when there are a few of a kind, a compact table when there are many. */
function infoHtml(xs: SettleException[], name: Map<string, string>): string {
  const kinds = [...new Set(xs.map((x) => x.kind))];
  return kinds
    .map((k) => {
      const of = xs.filter((x) => x.kind === k);
      if (of.length <= 3) return `<ol class="exceptions quiet">${of.map((x) => exceptionHtml(x, name)).join('')}</ol>`;
      return `<h3 class="group-h">${esc(EXCEPTION_KINDS[k])} <span class="count">${of.length}</span></h3>
  <div class="table"><table><thead><tr><th>Date</th><th>Account</th><th>What happened</th><th class="r">${esc(AMOUNT_LABEL[k] ?? 'Amount')}</th></tr></thead>
  <tbody>${of.map((x) => `<tr><td>${esc(x.date)}</td><td>${esc(name.get(x.source) ?? x.source)}</td><td class="wrap">${esc(x.message)}</td><td class="r">${usd(x.amount)}</td></tr>`).join('')}</tbody></table></div>`;
    })
    .join('');
}

/** What an exception's amount is, by kind. */
const AMOUNT_LABEL: Partial<Record<SettleException['kind'], string>> = {
  missing_deposit: 'payout',
  amount_mismatch: 'difference',
  unmatched_deposit: 'deposit',
  combined_deposit: 'deposit',
  in_transit: 'payout',
  failed_payout: 'payout',
  payout_total: 'unaccounted',
  refund_without_order: 'refund',
  charge_without_order: 'charge',
  charge_order_mismatch: 'charge',
  chargeback: 'withdrawn',
  chargeback_won: 'returned',
  partial_payment: 'charge',
  unknown_type: 'amount',
};

function groupKinds(xs: SettleException[]): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(EXCEPTION_KINDS[x.kind], (m.get(EXCEPTION_KINDS[x.kind]) ?? 0) + 1);
  return [...m].map(([k, n]) => `${esc(k.toLowerCase())} ${n}`).join(' · ');
}

function rollRow(label: string, tie: TieOut, f: (s: TieOut['sources'][number]) => number, kind: '' | 'total' | 'sub' = ''): string {
  const vals = tie.sources.map(f);
  const total = vals.reduce((a, b) => a + b, 0);
  return `<tr class="${kind}"><td>${esc(label)}</td>${vals.map((v) => `<td class="r">${acct(v)}</td>`).join('')}<td class="r">${acct(total)}</td></tr>`;
}

function gatewayRows(tie: TieOut): string {
  const gateways = [...new Set(tie.sources.flatMap((s) => s.tax.otherWay.map((o) => o.gateway)))];
  const label = (g: string) => `Orders paid by ${g.replaceAll('_', ' ').replace('paypal', 'PayPal').replaceAll('+', ' + ')}`;
  return gateways.map((g) => rollRow(label(g), tie, (s) => -(s.tax.otherWay.find((o) => o.gateway === g)?.tax ?? 0), 'sub')).join('');
}

function depositFor(plan: Plan, e: Entry) {
  return plan.matches.find((m) => m.payouts.some((p) => p.source === e.source && p.id === e.payoutId));
}

function depositLine(plan: Plan, e: Entry): string {
  const m = depositFor(plan, e);
  if (!m) return 'No deposit for it on the statement.';
  return `Deposited ${esc(m.depositDate)} as ${usd(m.depositAmount)}${m.kind === 'combined' ? ' together with another payout' : m.kind === 'mismatch' ? `, ${usd(Math.abs(m.difference))} ${m.difference < 0 ? 'short' : 'over'}` : ''}.`;
}

function depositCell(plan: Plan, e: Entry): string {
  const m = depositFor(plan, e);
  const x = plan.exceptions.find((x) => x.payoutId === e.payoutId && x.source === e.source && (x.kind === 'failed_payout' || x.kind === 'missing_deposit'));
  if (x?.kind === 'failed_payout') return '<span class="tag bad">failed, returned in a later payout</span>';
  if (!m) return x ? '<span class="tag bad">missing</span>' : '<span class="tag">not yet</span>';
  const tag = m.kind === 'combined' ? ' <span class="tag">combined</span>' : m.kind === 'mismatch' ? ` <span class="tag bad">${usd(m.difference)}</span>` : '';
  return `${esc(m.depositDate)}${tag}`;
}

const CSS = `:root{--bg:#111;--panel:#151515;--panel2:#0d0d0d;--line:#232323;--line2:#2e2e2e;--text:#ededed;--muted:rgba(237,237,237,.64);--soft:rgba(237,237,237,.44);
--accent:#ec5c13;--good:#4ade80;--bad:#f87171;--warn:#fbbf24;--sans:'Geist',ui-sans-serif,system-ui,sans-serif;--mono:'Geist Mono',ui-monospace,Menlo,monospace}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 var(--sans);-webkit-font-smoothing:antialiased;font-feature-settings:"tnum" 1}
a{color:inherit}code{font:12.5px var(--mono);color:#e7e7e7}
header,main,footer{max-width:1180px;margin:0 auto;padding-left:28px;padding-right:28px}
header{padding-top:36px;padding-bottom:8px}
.top{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
.brand{font:500 12px var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--soft)}
.months{display:flex;gap:4px;border:1px solid var(--line2);border-radius:8px;padding:3px}
.months a{font:500 12.5px var(--mono);text-decoration:none;color:var(--muted);padding:5px 10px;border-radius:6px}
.months a[aria-current]{background:#222;color:var(--text)}
h1{font-weight:600;font-size:clamp(28px,4.2vw,46px);line-height:1.06;letter-spacing:-.035em;margin:18px 0 14px;max-width:860px}
h1 em{font-style:normal;color:var(--accent)}h1 em.bad{color:var(--bad)}
.lede{color:var(--muted);max-width:760px;margin:0 0 10px;font-size:16px}.lede strong{color:var(--text);font-weight:600}
.note{color:var(--soft);font-size:13px;margin:0;max-width:760px}
section{margin:34px 0 0}
h2{font-size:19px;font-weight:600;letter-spacing:-.015em;margin:0 0 6px;display:flex;align-items:center;gap:10px}
.count{font:500 12px var(--mono);color:var(--soft);border:1px solid var(--line2);border-radius:999px;padding:1px 8px}
.sub{color:var(--muted);font-size:14px;margin:0 0 14px;max-width:820px}
.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:26px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:4px;min-width:0}
.card span{font:500 11.5px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--soft)}
.card b{font:600 24px/1.2 var(--sans);letter-spacing:-.02em;overflow-wrap:anywhere}
.card small{color:var(--muted);font-size:13px}
.checks{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:10px;overflow:hidden}
.checks li{display:grid;grid-template-columns:26px minmax(0,300px) minmax(0,1fr);gap:10px;align-items:baseline;padding:10px 14px;border-bottom:1px solid var(--line);background:var(--panel)}
.checks li:last-child{border-bottom:0}
.mark{font-weight:700;color:var(--good)}.fail .mark{color:var(--bad)}
.checks .name{font-weight:500}.checks .detail{color:var(--muted);font-size:13.5px}
.exceptions{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.x{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--warn);border-radius:8px;padding:12px 16px}
.x.hold{border-left-color:var(--bad)}.x.info{border-left-color:var(--line2)}
.xh{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:baseline}
.sev{font:500 11px var(--mono);text-transform:uppercase;letter-spacing:.08em;color:var(--warn)}.hold .sev{color:var(--bad)}.info .sev{color:var(--soft)}
.kind{font-weight:600}.src{color:var(--soft);font-size:13px}.amt{margin-left:auto;font:13px var(--mono)}
.x p{margin:6px 0 0;font-size:14px;color:#dcdcdc}.x p.act{color:var(--muted)}
details{margin-top:12px}summary{cursor:pointer;color:var(--muted);font-size:14px;padding:6px 0}summary:hover{color:var(--text)}
summary .kinds{color:var(--soft);font-size:12.5px;margin-left:6px}
.quiet .x{padding:10px 14px}
.table{overflow-x:auto;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th{font:500 11px var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--soft);text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);white-space:nowrap;background:var(--panel2)}
td{padding:8px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
tbody tr:last-child td{border-bottom:0}
.r{text-align:right}td.r{font:13px var(--mono)}
td.wrap{white-space:normal;min-width:180px}
tr.total td{font-weight:600;border-top:1px solid var(--line2)}tr.total td.r{color:var(--text)}
tr.sub td:first-child{padding-left:26px;color:var(--muted)}
tr.group td{font:500 11px var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--soft);padding-top:14px;background:transparent}
tr.held td{color:var(--bad)}
.zero{color:var(--soft)}
tfoot td{font-weight:600;border-top:1px solid var(--line2);border-bottom:0}
.tag{font:11.5px var(--mono);border:1px solid var(--line2);border-radius:5px;padding:1px 6px;color:var(--muted)}.tag.bad{color:var(--bad);border-color:rgba(248,113,113,.35)}
.bad{color:var(--bad)}
.table + .sub{margin-top:12px}
.amt small{font:11px var(--sans);color:var(--soft);margin-right:4px}
.group-h{font-size:14px;font-weight:600;margin:14px 0 8px;display:flex;gap:8px;align-items:center}
.cards + section,.info .table{margin-top:10px}
/* the label column stays put while a wide table scrolls sideways on a phone */
.table td:first-child,.table th:first-child{position:sticky;left:0;z-index:1;background:var(--panel)}
.table th:first-child{background:var(--panel2)}
@media print{
  :root{--bg:#fff;--panel:#fff;--panel2:#f6f6f6;--line:#ddd;--line2:#ccc;--text:#111;--muted:#444;--soft:#666;--good:#15803d;--bad:#b91c1c;--warn:#a16207}
  body{font-size:12px}header,main,footer{max-width:none;padding-left:0;padding-right:0}
  .months,.approval pre{display:none}
  details::details-content{content-visibility:visible;display:contents}details>summary{list-style:none}
  .table{overflow:visible;border-color:#ccc}td,th{white-space:normal}tr,.checks li,.cards{break-inside:avoid}h2,h3,summary{break-after:avoid}h1 em{color:#111}
  code{color:#111}
}
.approval pre{background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:12px 14px;overflow-x:auto}
.approval p{color:var(--muted);margin:0 0 10px}
footer{padding-top:40px;padding-bottom:48px;color:var(--soft);font-size:13px}
footer a{color:var(--muted)}
@media (max-width:860px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.checks li{grid-template-columns:22px minmax(0,1fr)}.checks .detail{grid-column:2}}
@media (max-width:520px){header,main,footer{padding-left:16px;padding-right:16px}.card b{font-size:20px}.amt{margin-left:0}}`;
