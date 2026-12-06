/**
 * Builds the GitHub Pages site into _site/: the month-end report for each
 * sample month (November is the front page) and November's full import files.
 * Every page is `settle tieout`'s own report for that month, built from the
 * sample data at build time.
 *
 *   npx tsx scripts/build-site.ts
 */
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBooks } from '../src/config.js';
import { chunk, LIMITS, qboCsv, xeroCsv } from '../src/export/formats.js';
import { loadWorkspace, makePlan, writePlan } from '../src/plan.js';
import { esc, monthName, renderReport } from '../src/report/html.js';
import { tieOut } from '../src/tieout.js';

const ROOT = join(import.meta.dirname, '..');
const SITE = join(ROOT, '_site');
const URL = 'https://isaiahbjork.github.io/settle/';
const MONTHS = ['2026-09', '2026-10', '2026-11'];
const FRONT = '2026-11';
const href = (m: string) => (m === FRONT ? './' : `${m}.html`);

function head(title: string, description: string, path: string): string {
  return [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="settle">',
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${URL}${path}">`,
    `<meta property="og:image" content="${URL}og.png">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="A month-end payouts tie-out: every check passing, the clearing accounts rolled forward, signed Isaiah Bjorklund.">',
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`,
    `<meta name="twitter:image" content="${URL}og.png">`,
  ].join('\n');
}

rmSync(SITE, { recursive: true, force: true });
mkdirSync(join(SITE, 'files'), { recursive: true });
const books = loadBooks(join(ROOT, 'books.yml'));
const ws = loadWorkspace(books);
const work = join(tmpdir(), `settle-site-${process.pid}`);

for (const period of MONTHS) {
  const run = makePlan(ws, period);
  const dir = join(work, period);
  writePlan(ws, run, dir);
  const tie = await tieOut(books, period, dir);
  if (!tie.checks.every((c) => c.ok)) throw new Error(`${period} doesn't tie out: ${tie.checks.filter((c) => !c.ok).map((c) => c.detail).join('; ')}`);
  const title = `Payouts tie-out, ${monthName(period)}: settle`;
  const description = `Shopify Payments and Stripe payouts for ${monthName(period)} tied to the bank deposit and split into journal entries for QuickBooks Online or Xero. Sample data.`;
  let files = '';
  if (period === FRONT) {
    const ready = run.plan.entries.filter((e) => !e.held);
    // Split the way `settle export` splits them: under each importer's row limit, never splitting an entry.
    const write = (target: 'qbo' | 'xero', name: string, render: typeof qboCsv) =>
      chunk(ready, LIMITS[target]).map((part, i, all) => {
        const file = `${period}-${name}${all.length > 1 ? `-part${i + 1}` : ''}.csv`;
        writeFileSync(join(SITE, 'files', file), render(books, part));
        return file;
      });
    const link = (files: string[], label: string) => files.map((f, i) => `<a href="files/${f}">${label}${files.length > 1 ? ` (part ${i + 1})` : ''}</a>`).join(' · ');
    files = ` The month's import files: ${link(write('qbo', 'quickbooks-journal-entries', qboCsv), 'QuickBooks')} · ${link(write('xero', 'xero-manual-journals', xeroCsv), 'Xero')} (the CLI writes these only after a person approves the plan).`;
  }
  const html = renderReport({
    books,
    plan: run.plan,
    tie,
    approval: null,
    head: head(title, description, period === FRONT ? '' : `${period}.html`),
    months: MONTHS.map((m) => ({ period: m, href: href(m) })),
    dataNote: `Sample data: three months of generated orders, payouts and a bank statement for three Shopify stores and a Stripe subscription account, with problems planted for the tie-out to find. No real payouts or accounts.${files}`,
    footer: `This page is <code>settle tieout --period ${period}</code>'s own report, built by CI from the sample data. <a href="https://github.com/isaiahbjork/settle">github.com/isaiahbjork/settle</a> · MIT · Isaiah Bjorklund. Not accounting advice: a bookkeeper should approve the account mapping in <code>books.yml</code>.`,
  });
  writeFileSync(join(SITE, period === FRONT ? 'index.html' : `${period}.html`), html);
}
rmSync(work, { recursive: true, force: true });
if (existsSync(join(ROOT, 'docs', 'og.png'))) copyFileSync(join(ROOT, 'docs', 'og.png'), join(SITE, 'og.png'));
writeFileSync(join(SITE, '.nojekyll'), '');
console.log(`Built ${SITE}`);
