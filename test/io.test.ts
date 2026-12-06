import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBooks } from '../src/config.js';
import { loadStatements, parseBankCsv, parseOfx } from '../src/io/bank.js';
import { checkMapping, parseChart } from '../src/io/coa.js';
import { books, ROOT, tempDir } from './helpers.js';

const SGML = `OFXHEADER:100
DATA:OFXSGML

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST><DTSTART>20261101<DTEND>20261130
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261103120000<TRNAMT>1,234.56<FITID>A1<NAME>SHOPIFY TRANSFER<MEMO>PAYOUT</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261104<TRNAMT>-50.00<FITID>A2<NAME>AT&amp;T</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

const XML = `<?xml version="1.0"?><OFX><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT</TRNTYPE><DTPOSTED>20261105</DTPOSTED><TRNAMT>99.10</TRNAMT><FITID>X1</FITID><NAME>STRIPE TRANSFER</NAME></STMTTRN>
</BANKTRANLIST></OFX>`;

describe('bank statements', () => {
  it('reads SGML and XML OFX', () => {
    const s = parseOfx(SGML, 'bank.ofx');
    expect(s.lines).toEqual([
      { id: 'A1', date: '2026-11-03', amount: 123456, description: 'SHOPIFY TRANSFER PAYOUT' },
      { id: 'A2', date: '2026-11-04', amount: -5000, description: 'AT&T' },
    ]);
    expect([s.start, s.end]).toEqual(['2026-11-01', '2026-11-30']);
    expect(parseOfx(XML, 'x.qfx')).toMatchObject({ lines: [{ id: 'X1', amount: 9910 }], start: '2026-11-05', end: '2026-11-05' });
  });

  it('reads CSV with an amount column, or credit and debit columns', () => {
    const one = parseBankCsv('Date,Description,Amount\n11/03/2026,SHOPIFY TRANSFER,"1,234.56"\n11/04/2026,RENT,-4800.00\n', 'b.csv', { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'MM/DD/YYYY' });
    expect(one.lines.map((l) => [l.date, l.amount])).toEqual([['2026-11-03', 123456], ['2026-11-04', -480000]]);
    const two = parseBankCsv('Posted,Details,Credit,Debit\n03/11/2026,STRIPE,99.10,\n04/11/2026,FEE,,12.00\n', 'b.csv', { date: 'Posted', description: 'Details', credit: 'Credit', debit: 'Debit', date_format: 'DD/MM/YYYY' });
    expect(two.lines.map((l) => [l.date, l.amount])).toEqual([['2026-11-03', 9910], ['2026-11-04', -1200]]);
    expect(() => parseBankCsv('Date,Description,Amount\n2026-11-03,X,1\n', 'b.csv', { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'MM/DD/YYYY' })).toThrow('b.csv row 2 Date');
  });

  it('merges overlapping CSV downloads without an id column, keeping repeated identical lines', () => {
    const dir = tempDir();
    const head = 'Date,Description,Amount\n';
    writeFileSync(join(dir, 'a.csv'), head + '11/01/2026,RENT,-4800.00\n11/02/2026,STRIPE TRANSFER,99.10\n11/02/2026,STRIPE TRANSFER,99.10\n11/03/2026,SHOPIFY TRANSFER,10.00\n');
    writeFileSync(join(dir, 'b.csv'), head + '11/02/2026,STRIPE TRANSFER,99.10\n11/02/2026,STRIPE TRANSFER,99.10\n11/03/2026,SHOPIFY TRANSFER,10.00\n11/04/2026,SHOPIFY TRANSFER,20.00\n');
    const base = books();
    const b = { ...base, bankFiles: [join(dir, 'a.csv'), join(dir, 'b.csv')], bank: { ...base.bank, csv: { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'MM/DD/YYYY' as const } } };
    const s = loadStatements(b);
    expect(s.lines.map((l) => `${l.date} ${l.amount}`)).toEqual(['2026-11-01 -480000', '2026-11-02 9910', '2026-11-02 9910', '2026-11-03 1000', '2026-11-04 2000']);
  });

  it('reports a stretch no statement file covers', () => {
    const dir = tempDir();
    const head = 'Date,Description,Amount\n';
    writeFileSync(join(dir, 'sep.csv'), head + '09/02/2026,SHOPIFY TRANSFER,10.00\n09/30/2026,SHOPIFY TRANSFER,11.00\n');
    writeFileSync(join(dir, 'oct.csv'), head + '10/03/2026,SHOPIFY TRANSFER,12.00\n10/30/2026,SHOPIFY TRANSFER,13.00\n');
    writeFileSync(join(dir, 'dec.csv'), head + '12/01/2026,SHOPIFY TRANSFER,14.00\n12/31/2026,SHOPIFY TRANSFER,15.00\n');
    const base = books();
    const b = { ...base, bankFiles: ['dec.csv', 'sep.csv', 'oct.csv'].map((f) => join(dir, f)), bank: { ...base.bank, csv: { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'MM/DD/YYYY' as const } } };
    const s = loadStatements(b);
    expect([s.start, s.end]).toEqual(['2026-09-02', '2026-12-31']);
    // Sep 30 -> Oct 3 is a seam; Oct 30 -> Dec 1 is November's missing download.
    expect(s.gaps).toEqual([{ from: '2026-10-31', to: '2026-11-30' }]);
  });

  it('merges overlapping statement files, keeping each line once', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'oct-nov.ofx'), SGML);
    writeFileSync(join(dir, 'nov.ofx'), SGML.replace('<DTSTART>20261101', '<DTSTART>20261102'));
    const b = parseBooks(`company: X\ncurrency: USD\ndata: d\nbank: { files: [oct-nov.ofx, nov.ofx] }\naccounts: ${JSON.stringify(books().accounts)}\nsources: ${JSON.stringify(books().sources.map(({ timezone: _, ...s }) => s))}\n`, join(dir, 'books.yml'));
    const s = loadStatements(b);
    expect(s.lines.map((l) => l.id)).toEqual(['A1', 'A2']);
  });
});

const ACCOUNT_LIST = `My Company
Account List

Account,Type,Detail type,Description,Balance
Operating Checking,Bank,Checking,,
Clearing,Other Current Asset,Other Current Assets,,
Clearing:Shopify,Other Current Asset,Other Current Assets,,
Clearing:Stripe,Bank,Checking,,
Sales,Income,Sales of Product Income,,
Sales:Discounts,Income,Discounts/Refunds Given,,
Sales:Refunds,Income,Discounts/Refunds Given,,
Shipping Income,Income,Other Primary Income,,
Sales Tax Payable,Other Current Liability,Sales Tax Payable,,
Expenses:Merchant Fees,Expense,Bank Charges,,
chargebacks,Expense,Other Miscellaneous Service Cost,,

"Saturday, December 5, 2026 09:00 AM GMT-05:00"
`;

describe('chart of accounts', () => {
  it("reads QuickBooks' Account List export, skipping the title rows and footer", () => {
    const chart = parseChart(ACCOUNT_LIST, 'coa.csv');
    expect(chart).toHaveLength(11);
    expect(chart[2]).toEqual({ name: 'Clearing:Shopify', type: 'Other Current Asset' });
  });

  it("says what QuickBooks would reject before you import, and how to fix it", () => {
    const problems = checkMapping(books(), parseChart(ACCOUNT_LIST, 'coa.csv'));
    expect(problems).toEqual([
      "'Merchant Fees' (fees) isn't in the chart of accounts, but 'Expenses:Merchant Fees' is. Sub-accounts need their full name, parent first.",
      "'Chargebacks' (chargebacks) is spelled 'chargebacks' in the chart of accounts; use that exact name.",
      "'Processor Adjustments' (adjustments) isn't in the chart of accounts. Add it in QuickBooks first, or map adjustments to an account that exists.",
      "'Clearing:Stripe' is a Bank account. Use an Other Current Asset account for clearing, so deposits can be matched against it (and so Xero accepts it in a manual journal).",
    ]);
  });
});

describe('books.yml', () => {
  it('ships an example that parses', () => {
    const b = parseBooks(readFileSync(join(ROOT, 'books.example.yml'), 'utf8'), join(ROOT, 'books.example.yml'));
    expect(b.sources.map((s) => s.kind)).toEqual(['shopify_payments', 'stripe']);
  });

  it('reports every problem with its path', () => {
    const base = `company: X\ncurrency: USD\ndata: d\nbank: { files: [b.ofx] }\naccounts: ${JSON.stringify(books().accounts)}\n`;
    let n = 0;
    const src = (code: string, re = 'SHOPIFY') => `{ id: s${++n}, name: S, kind: shopify_payments, code: ${code}, deposit_match: "${re}", clearing: { qbo: C } }`;
    expect(() => parseBooks(`${base}sources: [${src('HW')}, ${src('HW')}]`, 'books.yml')).toThrow("sources.1.code: 'HW' is used twice");
    expect(() => parseBooks(`${base}sources: [${src('HW', '(')}]`, 'books.yml')).toThrow('not a valid regular expression');
    expect(() => parseBooks(`${base}sources: [${src('hw')}]`, 'books.yml')).toThrow('sources.0.code');
    expect(() => parseBooks(base.replace('USD', 'EUR') + `sources: [${src('HW')}]`, 'books.yml')).toThrow('only USD books');
    expect(() => parseBooks(base + `sources: [${src('HW')}]\nbank_typo: 1`, 'books.yml')).toThrow();
  });
});
