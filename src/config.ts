/**
 * books.yml: where the data is, which payout sources there are, and the posting
 * rules (which account each part of a payout goes to). Checked in full before
 * anything runs; every problem is reported with its path in the file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

/** The parts a payout is split into. Each maps to one account. */
export const CATEGORIES = ['sales', 'discounts', 'shipping', 'sales_tax', 'refunds', 'fees', 'chargebacks', 'adjustments'] as const;
export type Category = (typeof CATEGORIES)[number] | 'clearing';

const Account = z
  .object({
    /** The QuickBooks Online account's full name: sub-accounts as "Parent:Child". */
    qbo: z.string().min(1),
    /** The Xero account code. Needed only for Xero exports. */
    xero: z.string().regex(/^[A-Za-z0-9]{1,10}$/, 'a Xero account code is 1-10 letters or digits').optional(),
  })
  .strict();
export type Account = z.infer<typeof Account>;

const Accounts = z.object(Object.fromEntries(CATEGORIES.map((c) => [c, Account])) as Record<(typeof CATEGORIES)[number], typeof Account>).strict();

const Source = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use lowercase letters, digits and dashes'),
    name: z.string().min(1),
    kind: z.enum(['shopify_payments', 'stripe']),
    /** Prefix for journal numbers, e.g. HW -> HW-1234567890. */
    code: z.string().regex(/^[A-Z][A-Z0-9]{1,3}$/, '2-4 capital letters or digits, starting with a letter'),
    /** Regex (case-insensitive) a bank line's description must match to be this source's deposit. */
    deposit_match: z.string().min(1),
    /** The clearing account for this source's payouts. */
    clearing: Account,
    /** QuickBooks class for this source's lines (class tracking must be on). */
    class: z.string().min(1).optional(),
    /** Per-source account overrides. */
    accounts: Accounts.partial().optional(),
    /** Shopify: the store's myshopify.com domain, for `settle sync`. */
    shop: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/, 'must be a myshopify.com domain').optional(),
    /**
     * A charge with no order or invoice behind it (Stripe Checkout, Payment Links):
     * hold the payout's entry (default; its tax can't be split), or book it all to sales and ask for a review.
     */
    charges_without_order: z.enum(['hold', 'sales']).default('hold'),
    /** Timezone the processor reports dates in (Shopify: the store's). */
    timezone: z.string().default('America/New_York'),
  })
  .strict();
export type Source = z.infer<typeof Source>;

const DateFormat = z.enum(['MM/DD/YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD']);
export type DateFormat = z.infer<typeof DateFormat>;

const Books = z
  .object({
    company: z.string().min(1),
    currency: z.literal('USD', { message: 'only USD books are supported' }),
    /** Folder holding one subfolder per source (relative to books.yml). */
    data: z.string().min(1),
    bank: z
      .object({
        /** OFX/QFX or CSV statement(s) of the account payouts land in. */
        files: z.array(z.string().min(1)).min(1),
        /** For CSV statements: which columns hold what. */
        csv: z
          .object({
            date: z.string(),
            description: z.string(),
            amount: z.string().optional(),
            credit: z.string().optional(),
            debit: z.string().optional(),
            id: z.string().optional(),
            date_format: DateFormat.default('MM/DD/YYYY'),
          })
          .strict()
          .optional(),
        /** A payout may land this many business days either side of its date. */
        window: z.number().int().min(0).max(10).default(3),
      })
      .strict(),
    /** Where exported entries are recorded, so nothing is exported twice. Keep it with books.yml (commit it). */
    ledger: z.string().min(1).default('exported.jsonl'),
    /** QuickBooks chart of accounts (Account List report exported to CSV). Every mapped account must be in it. */
    chart_of_accounts: z.string().min(1).optional(),
    accounts: Accounts,
    sources: z.array(Source).min(1),
    export: z
      .object({
        qbo: z.object({ date_format: DateFormat.default('MM/DD/YYYY') }).strict().default({ date_format: 'MM/DD/YYYY' }),
        xero: z
          .object({
            date_format: DateFormat.default('MM/DD/YYYY'),
            /** Tax rate name for journal lines (must match the org's Tax Rates list); blank leaves it empty. */
            tax_rate: z.string().default(''),
          })
          .strict()
          .default({ date_format: 'MM/DD/YYYY', tax_rate: '' }),
      })
      .strict()
      .default({ qbo: { date_format: 'MM/DD/YYYY' }, xero: { date_format: 'MM/DD/YYYY', tax_rate: '' } }),
  })
  .strict();

export type BooksFile = z.infer<typeof Books>;

export interface Books extends BooksFile {
  /** Absolute paths, resolved against books.yml's folder. */
  dataDir: string;
  bankFiles: string[];
  chartFile: string | null;
  ledgerFile: string;
  file: string;
}

export function parseBooks(text: string, file: string): Books {
  const parsed = Books.safeParse(parse(text));
  if (!parsed.success) {
    throw new Error(`${file} is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join('.') || '(top)'}: ${i.message}`).join('\n')}`);
  }
  const b = parsed.data;
  const problems: string[] = [];
  const ids = new Set<string>();
  const codes = new Set<string>();
  for (const [i, s] of b.sources.entries()) {
    if (ids.has(s.id)) problems.push(`sources.${i}.id: '${s.id}' is used twice`);
    if (codes.has(s.code)) problems.push(`sources.${i}.code: '${s.code}' is used twice; journal numbers would collide`);
    ids.add(s.id);
    codes.add(s.code);
    try {
      new RegExp(s.deposit_match, 'i');
    } catch {
      problems.push(`sources.${i}.deposit_match: '${s.deposit_match}' is not a valid regular expression`);
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: s.timezone });
    } catch {
      problems.push(`sources.${i}.timezone: '${s.timezone}' is not an IANA timezone`);
    }
  }
  const csv = b.bank.csv;
  if (csv && !csv.amount && !(csv.credit && csv.debit)) problems.push('bank.csv: give either amount, or both credit and debit columns');
  if (problems.length) throw new Error(`${file} is not valid:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  const dir = dirname(resolve(file));
  return {
    ...b,
    file: resolve(file),
    dataDir: resolve(dir, b.data),
    bankFiles: b.bank.files.map((f) => resolve(dir, f)),
    chartFile: b.chart_of_accounts ? resolve(dir, b.chart_of_accounts) : null,
    ledgerFile: resolve(dir, b.ledger),
  };
}

export function loadBooks(file: string): Books {
  if (!existsSync(file)) throw new Error(`No ${file}. Copy books.example.yml (or use the sample books.yml) and set your accounts.`);
  return parseBooks(readFileSync(file, 'utf8'), file);
}

/** The account a category posts to for a source (its override, else the shared mapping). */
export function accountFor(books: Books, source: Source, category: Category): Account {
  if (category === 'clearing') return source.clearing;
  return source.accounts?.[category] ?? books.accounts[category];
}
