# settle

Shopify Payments and Stripe payouts tied to the bank deposit, split into journal entries for QuickBooks Online or Xero, with a month-end tie-out to the cent.

Each payout becomes one journal entry through a clearing account, split into sales, discounts, shipping, sales tax, refunds, fees, chargebacks and adjustments, each posted to the account `books.yml` maps it to. Each payout is matched to its bank deposit. Whatever doesn't tie out (a deposit that never arrived, an amount that's off, a refund with no order, a chargeback, a failed payout) is listed with what to do about it. A person approves the month's plan by its hash, and `settle export` writes the import file. settle reads from Shopify, Stripe and your bank exports and never writes to the books: it has no QuickBooks or Xero credentials at all.

**[November's report](https://isaiahbjork.github.io/settle/)** · [October](https://isaiahbjork.github.io/settle/2026-10.html) · [September](https://isaiahbjork.github.io/settle/2026-09.html) · [the month's QuickBooks import file](https://isaiahbjork.github.io/settle/files/2026-11-quickbooks-journal-entries.csv) · all on the bundled sample data

![A terminal: settle plan lists 76 payouts and three things that need a person; the plan is approved by its hash; the export writes 76 entries and, run again, skips all 76; the tie-out passes seven checks. Then the HTML report: totals, checks, exceptions, the clearing roll-forward, the sales tax reconciliation and one payout as QuickBooks will import it.](docs/settle.gif)

The terminal is a real session on the sample data, and the page after it is the report that session wrote.

## Quickstart

Node 22. No accounts or keys: three months of sample data come with it.

```bash
git clone https://github.com/isaiahbjork/settle && cd settle && npm install
npm run settle -- plan --period 2026-11
npm run settle -- tieout --period 2026-11      # writes out/2026-11/report.html
```

`npm run build && npm link` gives you a plain `settle` command, which the rest of this page uses. The whole month:

```bash
settle plan    --period 2026-11                                  # entries, matches, exceptions; prints the plan's hash
settle approve --period 2026-11 --hash e36cd64ae7c6 --by "Dana"  # a person approves exactly that plan
settle export  --period 2026-11 --to qbo                         # or --to xero; run it again and it skips what it already wrote
settle tieout  --period 2026-11                                  # the checks, recomputed in SQL, and the report
```

## What November looks like

On the sample data, `settle tieout --period 2026-11` reports:

| Check | Result |
| --- | --- |
| Payouts = entries | 76 payouts, $115,025.37; 76 entries, $115,025.37 |
| Every entry balances | debits = credits = $124,048.36 over 526 lines |
| Every transaction booked in full | all 2,492 raw transactions in the month's payouts, to the cent |
| Every line is the sum of its splits | 450 lines from 8,854 transaction splits |
| Fees, tax and chargebacks rebuilt from the raw files | fees $4,241.64, tax collected $6,323.70, tax refunded $130.59, chargebacks $135.01, the same both ways |
| Clearing balance fully explained | $9,094.60 at month end = $6,989.76 deposited after month end + $2,086.09 with no deposit + $18.75 short |
| Sales tax bridged to the order-date report | $7,125.82 by order date, $6,193.11 booked; the $932.71 between is all in named buckets |

The $932.71 is $538.02 of tax on PayPal orders and $167.54 on gift-card orders (neither passes through these payouts: PayPal's comes from PayPal's statement, and a gift card redemption needs an entry of its own against gift card liability), $18.39 on orders paid partly another way, less $9.69 refunded another way; then timing: $858.77 on November orders paid out in December, less $646.11 on October orders paid out in November, plus $5.79 on October refunds paid out in November. Every line of every entry traces to its transactions in `splits.csv`.

## How it works

**One payout, one entry.** The entry debits the source's clearing account with the payout and credits or debits everything inside it. A Dew Theory payout from the sample data, as QuickBooks will import it:

| Account | Debit | Credit | Description |
| --- | ---: | ---: | --- |
| Payment Processor Clearing:Shopify Payments - Dew Theory | 1,574.86 | | Dew Theory payout 121001853 |
| Sales | | 1,626.00 | Sales, 21 orders |
| Shipping Income | | 55.60 | Shipping charged, 8 orders |
| Sales Tax Collected - Online | | 101.24 | Sales tax collected, 19 orders |
| Merchant Fees | 57.97 | | Processing fees, 21 transactions |
| Chargebacks | 135.01 | | Chargebacks, 1 dispute |
| Merchant Fees | 15.00 | | Chargeback fees, 1 dispute |

Charges are split by their order (Shopify) or invoice (Stripe): full-price sales, discounts, shipping and tax. Refunds are split by their refund record into goods, shipping and the tax given back. A failed payout's money, returned in a later payout, credits clearing in that later entry, so clearing stays right. When the bank deposit is recorded against the clearing account it nets to zero, and the clearing balance at month end is exactly the money still on its way.

**Deposits.** Each payout is matched to a bank line (a credit, or a debit for a withdrawal, when refunds and chargebacks outran sales) whose description fits its source (`deposit_match` in `books.yml`) within 3 business days either way, counted on the Federal Reserve's calendar (a Sunday holiday moves to Monday, a Saturday one doesn't move). Exact amounts first, closest date wins. Then a deposit no single payout explains is tried as 2 to 4 payouts together, for banks that list same-day transfers as one line. Then a leftover payout and deposit within 10% of each other are paired and reported as a mismatch. What's still left is a payout in transit (the statement ends before its window does), a missing deposit, or a processor-looking deposit with no payout behind it.

**Exceptions** have a severity that decides what happens to the entry:

| Severity | Meaning | Examples |
| --- | --- | --- |
| hold | The entry would be wrong, so it isn't exported | a charge whose order isn't in the data; a payout whose transactions don't add up to it |
| review | The entry is right; a person should look | a deposit that never arrived or arrived short; a chargeback; a refund with no order; a failed payout; a deposit with no payout; an unknown transaction type |
| info | Explained and tied out | in transit at month end; one deposit for several payouts; an order paid partly by gift card; a chargeback won |

**Approval and export.** `settle plan` writes the plan to `out/<month>/` (entries, every line's transactions, matches, exceptions) and prints a hash of the entries. The hash covers everything that ends up in the import file: every entry's number, date, memo and lines, each source's class, and the export settings. `settle approve` takes that hash and a name. `settle export` rebuilds the plan from the data and writes nothing unless the hash still matches, so a re-sync or a `books.yml` edit after approval means approving again. Journal numbers are the source's code plus the payout id (`DT-121001853`; Stripe ids by their last 12 characters, so none is longer than 21). Every exported entry is recorded in the ledger file (`ledger:` in `books.yml`; keep it beside `books.yml` and commit it) with a hash of its own rows in that file, and exporting the month again skips them. An entry whose rows would now be different is reported, not sent again; a `books.yml` change that doesn't touch its rows (another store's class, the other system's settings) doesn't count. Each approval is also appended to `approvals.jsonl` beside the ledger, so the record of who approved what outlives `out/`. Turn on QuickBooks' "Warn if duplicate journal number is used" as a second guard.

`plan` and `tieout` refuse a month the data doesn't fully cover (each source's synced dates, the bank statement, and any gap between statement downloads), rather than passing checks on missing data.

**The tie-out** is SQL over the files on disk, run in DuckDB: the processors' raw CSVs, the bank lines and the plan's journal lines, splits and matches. It shares no code with the TypeScript that built the entries, so the two have to agree. It rebuilds fees, sales tax and chargebacks from the raw transactions and rolls each clearing account forward from the beginning of the data. The sales tax check is a bridge: each bucket (other gateways, part-paid orders, orders paid out the next month, refunds) is computed on its own from the raw files, and together they have to account for the whole gap between the order-date basis and the booked entries. On consistent files they do so by construction: the check can't catch much, but it names and sizes every dollar of the difference, which is what a bookkeeper needs to explain the booked tax against the order report. Two tests change the files to prove it notices: moving a dollar from fees to sales in one entry (the entry still balances) fails two checks, and a sync that missed one transaction fails "Payouts = entries".

```mermaid
flowchart LR
  SP[Shopify Payments<br/>Admin GraphQL, read-only] --> D
  ST[Stripe<br/>REST, GET only] --> D
  G[Sample generator<br/>seeded, 3 months] --> D
  D[data/source/<br/>payouts · transactions<br/>orders · refunds] --> P
  BK[Bank statement<br/>OFX or CSV] --> P
  Y[books.yml<br/>account mapping] --> P
  C[QuickBooks<br/>Account List CSV] --> P
  P[settle plan<br/>entries · matches<br/>exceptions · hash] --> A[settle approve<br/>a person, by hash]
  A --> E[settle export<br/>QuickBooks or Xero CSV<br/>each entry once]
  P --> T[settle tieout<br/>DuckDB SQL over the files] --> R[report.html]
```

## Why not A2X?

A2X and apps like it post Shopify and Stripe payouts to QuickBooks well, and for many stores they're the right answer. settle is for when you need something they don't show:

- **The tie-out in plain view.** Payouts = deposits = entries for every account, the clearing balance explained to the cent, sales tax against the order-date report, and every exception with what to do.
- **Shopify and Stripe in one close**, several stores and one bank account, matched together (one bank line can be two stores' payouts).
- **Your own account mapping** in a file a bookkeeper reviews and that lives in version control, checked against your chart of accounts before anything is written.
- **A person in charge.** Nothing posts on its own: the month is approved by its hash and imported by hand, and settle has no access to the books.
- **A check on what an app already posted.** settle's numbers come from the processors and the bank alone, so its per-payout totals can be set beside an app's entries. That comparison is by hand today.

## Why it's built this way

- **Integer cents, parsed exactly.** Every amount is read from a decimal string into cents and never passes through a float. Proportional splits (part of an order, a Stripe refund's tax) use one rounding rule in integer arithmetic (BigInt in TypeScript, a HUGEINT macro in the SQL), so the two agree to the cent.
- **Plain files in between.** Connectors write four CSVs per source; the plan writes its own CSVs; the tie-out reads both. Anyone can open them in a spreadsheet, and every line of an entry lists the transactions behind it.
- **Read-only, by construction.** The Shopify client refuses mutations, the Stripe client only sends GET, and there is no QuickBooks or Xero client. The output toward the books is a file a person uploads.
- **Errors say what to do.** `books.yml` is checked in full before anything runs; an account QuickBooks would reject is reported with the fix (`'Merchant Fees' isn't in the chart of accounts, but 'Expenses:Merchant Fees' is. Sub-accounts need their full name, parent first.`), and a clearing account set up as a Bank account is refused, since Xero won't take one in a manual journal.
- **Matching over all the data at once**, so a month's report sees the same matches whichever month you ask for, and the clearing balance rolls from one month into the next.

## books.yml

```yaml
company: Hearthwood Brands
currency: USD
data: data/sample                        # one folder per source
bank:
  files: [data/sample/bank/operating-checking.ofx]
  window: 3                              # business days either side of the payout date
chart_of_accounts: data/sample/books/account-list.csv
ledger: out/exported.jsonl               # every exported entry; for real books keep it beside books.yml

accounts:                                # QuickBooks full name; Xero code
  sales:       { qbo: "Sales",             xero: "200" }
  discounts:   { qbo: "Sales:Discounts",   xero: "205" }
  shipping:    { qbo: "Shipping Income",   xero: "210" }
  sales_tax:   { qbo: "Sales Tax Collected - Online", xero: "SALESTAX" }   # its own liability account
  refunds:     { qbo: "Sales:Refunds",     xero: "206" }
  fees:        { qbo: "Merchant Fees",     xero: "404" }
  chargebacks: { qbo: "Chargebacks",       xero: "405" }
  adjustments: { qbo: "Processor Adjustments", xero: "406" }

sources:
  - id: dew-theory
    name: Dew Theory
    kind: shopify_payments                # or stripe
    code: DT                              # journal numbers: DT-<payout id>
    deposit_match: "SHOPIFY"              # how its deposits read on the bank statement
    clearing: { qbo: "Payment Processor Clearing:Shopify Payments - Dew Theory", xero: "CLRDT" }
    class: Dew Theory                     # QuickBooks class (optional)
    charges_without_order: hold           # or sales: book a charge with no order or invoice to sales, for review
    accounts: { sales: { qbo: "Sales:Skincare", xero: "201" } }   # per-source overrides (optional)
```

Sales tax goes to a liability account of its own: QuickBooks' automated sales tax manages its Sales Tax Payable account itself, and Xero's default Sales Tax account is a system account. An account of your own keeps the tax the processors collected separate and easy to reconcile with your filings. Clearing accounts are Other Current Assets, not Bank accounts (`settle check` refuses a Bank-type clearing account). The full sample file is [`books.yml`](books.yml), and [`books.example.yml`](books.example.yml) is a starting point for your own. A bookkeeper should approve the mapping; settle applies it and doesn't give accounting advice.

## Connecting real accounts

```bash
settle sync shopify --since 2026-09-01 --until 2026-12-04   # each Shopify source: needs shop: in books.yml and SHOPIFY_TOKEN_<ID> (environment or .env)
settle sync stripe  --since 2026-09-01 --until 2026-12-04   # needs STRIPE_API_KEY
settle check                                                # books.yml, chart of accounts, data and statement, all at once
```

A sync reads from a week before `--since`, so payouts in transit on the first day are in the data, and merges into what's already there by id (a payout that went from in transit to paid is replaced, older rows stay). A sync that would leave days with no data between it and what's there is refused before it reads anything. Each source folder's `sync.json` records the dates covered.

- **Shopify Payments** through the Admin GraphQL API (2026-10): payouts, the balance transactions in them, and the orders and refunds they point at, plus every order created in the window for the sales tax check. A custom app token with `read_shopify_payments_payouts`, `read_orders` and `read_all_orders`. The transport is [shop-metrics-mcp](https://github.com/isaiahbjork/shop-metrics-mcp)'s (throttle-aware retries, readable errors). All four queries validate against the 2026-10 schema; orders are fetched 10 at a time, and a batch Shopify refuses as too costly is halved until it fits.
- **Stripe** over REST, GET only, pinned to `2025-03-31.basil`: automatic payouts, their balance transactions, and each charge's invoice through its PaymentIntent and invoice payments. Stripe's own fees (Billing, Radar, Tax) are booked to fees, and dates are in the source's timezone. Use a restricted key with read access to Balance, Payouts, Charges and Invoices. Manual payouts are skipped with a warning, because Stripe can't list their transactions by payout.
- **The bank** as an OFX/QFX download (SGML or XML) or a CSV whose date, description and amount (or credit and debit) columns you name in `books.yml`. Overlapping downloads are merged: OFX lines by their transaction id, CSV lines by date, amount and description (counting repeats, so two identical lines on one day stay two). A week that no file covers is reported, and the months it touches are refused.
- **The chart of accounts** as QuickBooks' Account List report exported to CSV.

Neither connector has read a live account yet: the Shopify stores behind the sample data are development stores with no Shopify Payments payouts, and there's no Stripe account behind it. Both are tested end to end on fixtures built from the Shopify and Stripe API references, not on recorded traffic.

## Sample data

`data/sample/` is written by [`src/sample/generate.ts`](src/sample/generate.ts) from a fixed seed: orders, refunds, balance transactions and daily payouts from September to November 2026 for three Shopify Payments stores (Hearthwood Coffee, Dew Theory, Tangent Tonic, whose catalogs and prices are from three Shopify development stores built alongside this project) and a Stripe account billing Hearthwood's coffee subscription, plus the bank statement they all pay into and the QuickBooks chart of accounts. Orders are paid by card, PayPal, gift card or a mix. These go wrong on purpose, for the plan and the tie-out to find without being told:

- a Dew Theory payout (Nov 18) that never reaches the bank;
- a Tangent Tonic payout (Oct 14) that arrives $18.75 short;
- a Stripe refund (Nov 9) of a phone order charged by hand, with no invoice;
- a Dew Theory chargeback (Nov 12), still open, and a Hearthwood one (Sep 22) won on Oct 20;
- a Stripe payout due Oct 13 that the bank rejects, returned in the Oct 15 payout;
- two Shopify payouts (Nov 20) that the bank lists as one deposit;
- a Shopify Capital advance (Oct 21) that looks like a payout and isn't.

A test regenerates the data and compares it with the committed files.

## Tests

`npm test`: 62 tests, under 30 seconds. They cover amount parsing and rounding, the Federal Reserve calendar, every transaction type's split (including part-paid orders, refunds with and without records, Shopify's and Stripe's chargeback fees, failed payouts and unknown types), deposit matching (ties, the business-day window, withdrawals, and one withdrawal through plan and tie-out, combined deposits, mismatches, missing vs in transit, non-payout deposits), OFX and CSV statements (including overlapping downloads and a missing one), the chart-of-accounts check, `books.yml` errors, both import formats and their file splitting, approval (including changes outside the amounts) and the export ledger (which ignores `books.yml` changes outside an entry's rows), both connectors on fixtures (including merging two syncs, refusing one that leaves a gap, and an order batch that costs too much), refusing a month the data doesn't cover, the three sample months tying out with the clearing balance rolling from one month to the next, the two tampering tests, and the CLI end to end. CI runs typecheck, the tests, the sample month through the CLI, the build and `npm audit`.

## Limits

- The sample data is generated, and its planted problems were written by the same person as the checks. Finding them shows the pieces work together, not accuracy on real books.
- The import files follow QuickBooks Online's journal entry import instructions and Xero's manual journal import template as published import guides reproduce it. Neither has been imported into a live company yet. QuickBooks files are kept under 1,000 rows and Xero files under 300 lines, never splitting an entry.
- Entries are dated by payout (Shopify's issue date, Stripe's arrival date), so sales are recorded when paid out, not when ordered. The sales tax section shows the timing difference; there is no order-date (accrual) mode.
- settle doesn't read your books. The clearing closing balance it reports is what QuickBooks or Xero should show once the month is recorded; comparing the two is the sign-off, and it's by hand. Only QuickBooks' chart of accounts is checked; Xero codes aren't.
- Gift cards: a gift card sold through the processor is booked as a sale (it's a liability), and gift card redemptions aren't booked at all. Tips and duties land in sales.
- USD and one bank account only. No multi-currency payouts or presentment-currency conversion.
- A Shopify refund transaction is tied to the order's refund with the same amount, since Shopify doesn't name it. Stripe refunds carry no tax, so their tax is taken in the invoice's proportions, and so is a charge that paid only part of an order.
- Matching is by amount, date window and description. Two payouts of the same amount a day apart can swap deposits (the totals still tie); a near-miss within 10% is always shown for review, never cleared silently.
- Shopify names failed-payout returns differently across API versions; the two names mapped here aren't confirmed against the 2026-10 enum, and any other type arrives under its own name and is listed for review.
- An entry that changed after export has to be corrected by hand (settle says which), and the export ledger can't yet be rebuilt from what the books already hold.
- Posting through the QuickBooks or Xero API is a deliberate next step, not part of this build.

## Layout

```
books.yml                  the account mapping for the sample company
src/model.ts               the four normalized files per source, read and checked
src/ledger/split.ts        payout -> journal entry, with each transaction's split
src/match/deposits.ts      payouts -> bank deposits, and the exceptions
src/plan.ts                the month's plan, its hash, the files it writes
src/export/                approval, the export ledger, QuickBooks and Xero formats
src/tieout.ts              the month-end tie-out in DuckDB SQL
src/report/html.ts         the report page
src/connectors/            Shopify Payments (GraphQL) and Stripe (REST), read-only
src/io/                    bank statements (OFX, CSV), chart of accounts, CSV
src/sample/                the seeded sample generator
scripts/build-site.ts      the Pages site: each sample month's report
test/                      unit, connector, tie-out and CLI tests
```

## License

MIT
