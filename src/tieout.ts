/**
 * `settle tieout`: the month-end tie-out, recomputed in SQL (DuckDB) from the
 * files on disk: the processors' raw CSVs, the bank lines, and the plan's
 * journal lines, splits and matches. It shares no code with the TypeScript
 * that built the entries, so the two have to agree to the cent:
 *
 *   payouts = entries     each source's payouts for the month vs the entries' clearing lines
 *   entries balance       debits = credits in every entry
 *   nothing left out      every raw transaction is fully booked; every line is the sum of its splits
 *   recomputed lines      fees, sales tax and chargebacks rebuilt from the raw files match the lines
 *   clearing rolls        opening + payouts - deposits = closing, and the closing balance is
 *                         exactly the payouts in transit, missing, short or failed
 *   deposits applied      every processor-looking deposit on the statement is applied or listed
 *   sales tax             a bridge from tax on the month's orders (the processor's report basis)
 *                         to tax booked from payouts: each bucket is computed on its own from the
 *                         raw files, and together they must account for the whole difference
 */
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Books } from './config.js';
import { monthRange } from './dates.js';
import { formatUsd, type Cents } from './money.js';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ClearingRoll {
  opening: Cents;
  payouts: Cents;
  returned: Cents;
  deposits: Cents;
  closing: Cents;
  /** What the closing balance is made of. */
  depositedAfter: Cents;
  noDeposit: Cents;
  short: Cents;
  failed: Cents;
  unexplained: Cents;
}

export interface TaxRec {
  ordersTax: Cents;
  refundsTax: Cents;
  /** Order-date basis: ordersTax - refundsTax. */
  reportBasis: Cents;
  otherWay: { gateway: string; tax: Cents; orders: number }[];
  partlyOtherWay: Cents;
  paidOutLater: Cents;
  orderedEarlier: Cents;
  refundedOtherWay: Cents;
  refundPaidOutLater: Cents;
  refundedEarlier: Cents;
  refundEstimated: Cents;
  /** Tax on payout entries: collected - refunded. */
  booked: Cents;
  unexplained: Cents;
}

export interface SourceTie {
  source: string;
  payouts: { n: number; total: Cents };
  entries: { n: number; total: Cents; held: number };
  clearing: ClearingRoll;
  tax: TaxRec;
}

export interface TieOut {
  period: string;
  start: string;
  end: string;
  checks: Check[];
  sources: SourceTie[];
  deposits: { pattern: string; sources: string[]; credits: Cents; applied: Cents; unapplied: Cents }[];
}

const q = (s: string) => `'${s.replaceAll("'", "''")}'`;

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|DOUBLE|DECIMAL)/;

async function rows(conn: DuckDBConnection, sql: string, params: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
  const reader = await conn.runAndReadAll(sql, params);
  const types = reader.columnTypes();
  const numeric = reader.columnNames().filter((_, i) => NUMERIC.test(types[i]!.toString()));
  return reader.getRowObjectsJson().map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const c of numeric) if (out[c] !== null) out[c] = Number(out[c]);
    return out;
  });
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export async function tieOut(books: Books, period: string, planDir: string): Promise<TieOut> {
  const { start, end } = monthRange(period);
  for (const f of ['journal-lines.csv', 'splits.csv', 'matches.csv', 'bank-lines.csv']) {
    if (!existsSync(join(planDir, f))) throw new Error(`No ${join(planDir, f)}. Run \`settle plan --period ${period}\` first.`);
  }
  const db = await DuckDBInstance.create(':memory:');
  const conn = await db.connect();
  try {
    const csv = (path: string) => `read_csv(${q(path)}, header = true, all_varchar = true)`;
    const each = (file: string, cols: string) =>
      books.sources.map((s) => `SELECT ${q(s.id)} AS source, ${cols} FROM ${csv(join(books.dataDir, s.id, file))}`).join('\nUNION ALL ');
    await conn.run(`
      CREATE MACRO cents(x) AS CAST(CAST(coalesce(nullif(x, ''), '0') AS DECIMAL(18, 2)) * 100 AS BIGINT);
      -- a * b / c rounded half up, in integers: the same formula as mulDiv in src/money.ts
      CREATE MACRO muldiv(a, b, c) AS CAST(((2 * a::HUGEINT * b + c) // (2 * c)) - CASE WHEN (2 * a::HUGEINT * b + c) % (2 * c) < 0 THEN 1 ELSE 0 END AS BIGINT);
      CREATE TABLE payouts AS ${each('payouts.csv', 'payout_id, CAST(date AS DATE) AS date, status, cents(amount) AS amount')};
      CREATE TABLE txns AS ${each('transactions.csv', "txn_id, nullif(payout_id, '') AS payout_id, type, CAST(date AS DATE) AS date, cents(amount) AS amount, cents(fee) AS fee, cents(net) AS net, nullif(order_id, '') AS order_id, nullif(refund_id, '') AS refund_id, nullif(related_id, '') AS related_id")};
      CREATE TABLE orders AS ${each('orders.csv', 'order_id, CAST(date AS DATE) AS date, cents(tax) AS tax, cents(total) AS total, gateways')};
      CREATE TABLE refunds AS ${each('refunds.csv', 'refund_id, order_id, CAST(date AS DATE) AS date, cents(amount) AS amount, cents(tax) AS tax')};
      CREATE TABLE lines AS SELECT journal_no, source, payout_id, CAST(date AS DATE) AS date, held = 'true' AS held, CAST(line AS INTEGER) AS line, label, category, cents(amount) AS amount
        FROM ${csv(join(planDir, 'journal-lines.csv'))};
      CREATE TABLE splits AS SELECT journal_no, source, payout_id, txn_id, line AS label, category, cents(amount) AS amount FROM ${csv(join(planDir, 'splits.csv'))};
      CREATE TABLE matches AS SELECT deposit_id, CAST(deposit_date AS DATE) AS deposit_date, cents(deposit_amount) AS deposit_amount, kind, cents(difference) AS difference,
        source, payout_id, cents(payout_amount) AS payout_amount FROM ${csv(join(planDir, 'matches.csv'))};
      CREATE TABLE bank AS SELECT id, CAST(date AS DATE) AS date, cents(amount) AS amount, description FROM ${csv(join(planDir, 'bank-lines.csv'))};

      -- every transaction with its payout's date; charges and refunds with the tax inside them,
      -- by the same rule the entries use (whole order: its tax; part of one: a*b/c rounded half up)
      CREATE TABLE booked AS
        SELECT t.*, p.date AS paid_out, p.status AS payout_status, o.date AS order_date, r.date AS refund_date, r.tax AS refund_record_tax,
          CASE
            WHEN t.type = 'charge' AND o.order_id IS NOT NULL AND o.total > 0 THEN
              CASE WHEN t.amount = o.total THEN o.tax ELSE muldiv(o.tax, t.amount, o.total) END
            WHEN t.type = 'refund' AND r.refund_id IS NOT NULL AND r.amount = -t.amount THEN r.tax
            WHEN t.type = 'refund' AND o.order_id IS NOT NULL AND o.total > 0 THEN muldiv(o.tax, -t.amount, o.total)
            ELSE 0
          END AS tax
        FROM txns t
        LEFT JOIN payouts p ON p.source = t.source AND p.payout_id = t.payout_id
        LEFT JOIN refunds r ON r.source = t.source AND r.refund_id = t.refund_id
        LEFT JOIN orders o ON o.source = t.source AND o.order_id = coalesce(t.order_id, r.order_id);
    `);
    const P = { start, end };
    const inP = (col: string) => `(${col} >= $start::DATE AND ${col} < $end::DATE)`;
    const bySource = <T>(list: Record<string, unknown>[], f: (r: Record<string, unknown>) => T) => new Map(list.map((r) => [String(r.source), f(r)]));

    // ---- payouts = entries
    const pe = await rows(
      conn,
      `WITH p AS (SELECT source, count(*) AS n, sum(amount) AS total FROM payouts WHERE ${inP('date')} GROUP BY ALL),
            e AS (SELECT source, count(*) AS n, sum(amount) AS total, count(*) FILTER (WHERE held) AS held FROM lines WHERE line = 1 GROUP BY ALL)
       SELECT source, p.n AS pn, p.total AS pt, e.n AS en, e.total AS et, e.held FROM p FULL JOIN e USING (source)`,
      P,
    );
    const unbalanced = await rows(conn, `SELECT journal_no, sum(amount) AS off FROM lines GROUP BY ALL HAVING sum(amount) <> 0`);
    const unbooked = await rows(
      conn,
      `SELECT b.source, b.txn_id, b.net, coalesce(s.amount, 0) AS booked FROM booked b
       LEFT JOIN (SELECT source, txn_id, sum(amount) AS amount FROM splits GROUP BY ALL) s USING (source, txn_id)
       WHERE ${inP('b.paid_out')} AND b.net + coalesce(s.amount, 0) <> 0`,
      P,
    );
    const strayLines = await rows(
      conn,
      `SELECT l.journal_no, l.label, l.amount, s.amount AS from_splits FROM lines l
       LEFT JOIN (SELECT journal_no, label, sum(amount) AS amount FROM splits GROUP BY ALL) s USING (journal_no, label)
       WHERE l.line > 1 AND l.amount <> coalesce(s.amount, 0)`,
    );

    // ---- fees, tax and chargebacks rebuilt from the raw files
    const recomputed = await rows(
      conn,
      `WITH raw AS (
         SELECT source,
           sum(fee) + coalesce(sum(-amount) FILTER (WHERE type IN ('chargeback_fee', 'chargeback_fee_refund', 'processor_fee')), 0) AS fees,
           sum(tax) FILTER (WHERE type = 'charge') AS tax_collected,
           sum(tax) FILTER (WHERE type = 'refund') AS tax_refunded,
           sum(-amount) FILTER (WHERE type IN ('dispute', 'dispute_reversal')) AS chargebacks
         FROM booked WHERE ${inP('paid_out')} GROUP BY ALL),
       booked_lines AS (
         SELECT source,
           sum(amount) FILTER (WHERE category = 'fees') AS fees,
           -sum(amount) FILTER (WHERE label = 'Sales tax collected') AS tax_collected,
           sum(amount) FILTER (WHERE label = 'Sales tax refunded') AS tax_refunded,
           sum(amount) FILTER (WHERE category = 'chargebacks') AS chargebacks
         FROM lines GROUP BY ALL)
       SELECT source, r.fees AS rf, l.fees AS lf, r.tax_collected AS rc, l.tax_collected AS lc, r.tax_refunded AS rr, l.tax_refunded AS lr, r.chargebacks AS rb, l.chargebacks AS lb
       FROM raw r FULL JOIN booked_lines l USING (source)`,
      P,
    );

    // ---- clearing roll-forward, and the sales tax buckets: one (source, v) aggregate per measure
    const measures = async (ctes: string, parts: Record<string, string>) => {
      const names = Object.keys(parts);
      const sql = `WITH ${ctes ? `${ctes},` : ''} src AS (SELECT DISTINCT source FROM payouts),
        ${names.map((n) => `m_${n} AS (${parts[n]})`).join(',\n        ')}
        SELECT src.source, ${names.map((n) => `coalesce(m_${n}.v, 0) AS ${n}`).join(', ')}
        FROM src ${names.map((n) => `LEFT JOIN m_${n} USING (source)`).join(' ')}`;
      return rows(conn, sql, P);
    };
    const clearing = await measures(
      `alloc AS (SELECT source, payout_id, deposit_date, kind, difference, payout_amount + difference AS amount FROM matches),
       returned AS (SELECT source, related_id, paid_out FROM booked WHERE type = 'payout_failure')`,
      {
        opening_payouts: `SELECT source, sum(amount) AS v FROM payouts WHERE date < $start::DATE GROUP BY ALL`,
        opening_returned: `SELECT source, sum(amount) AS v FROM booked WHERE type = 'payout_failure' AND paid_out < $start::DATE GROUP BY ALL`,
        opening_deposits: `SELECT source, sum(amount) AS v FROM alloc WHERE deposit_date < $start::DATE GROUP BY ALL`,
        payouts: `SELECT source, sum(amount) AS v FROM lines WHERE label = 'Payout' GROUP BY ALL`,
        returned: `SELECT source, sum(amount) AS v FROM lines WHERE label = 'Returned from failed payout' GROUP BY ALL`,
        deposits: `SELECT source, sum(amount) AS v FROM alloc WHERE ${inP('deposit_date')} GROUP BY ALL`,
        deposited_after: `SELECT p.source, sum(p.amount) AS v FROM payouts p JOIN alloc a ON a.source = p.source AND a.payout_id = p.payout_id
                          WHERE p.date < $end::DATE AND a.deposit_date >= $end::DATE GROUP BY ALL`,
        no_deposit: `SELECT p.source, sum(p.amount) AS v FROM payouts p ANTI JOIN alloc a ON a.source = p.source AND a.payout_id = p.payout_id
                     WHERE p.date < $end::DATE AND p.status IN ('paid', 'in_transit') GROUP BY ALL`,
        short: `SELECT source, sum(-difference) AS v FROM alloc WHERE kind = 'mismatch' AND deposit_date < $end::DATE GROUP BY ALL`,
        failed: `SELECT p.source, sum(p.amount) AS v FROM payouts p
                 ANTI JOIN (SELECT * FROM returned WHERE paid_out < $end::DATE) r ON r.source = p.source AND r.related_id = p.payout_id
                 WHERE p.status IN ('failed', 'canceled') AND p.date < $end::DATE GROUP BY ALL`,
      },
    );

    // ---- sales tax: the month's orders and refunds (order-date basis) vs tax booked from payouts
    const tax = await measures(
      `ch AS (SELECT * FROM booked WHERE type = 'charge' AND order_id IS NOT NULL),
       rf AS (SELECT * FROM booked WHERE type = 'refund'),
       month_orders AS (SELECT * FROM orders WHERE ${inP('date')}),
       month_refunds AS (SELECT * FROM refunds WHERE ${inP('date')})`,
      {
        orders_tax: `SELECT source, sum(tax) AS v FROM month_orders GROUP BY ALL`,
        refunds_tax: `SELECT source, sum(tax) AS v FROM month_refunds GROUP BY ALL`,
        partly: `SELECT o.source, sum(o.tax - c.tax) AS v FROM month_orders o
                 JOIN (SELECT source, order_id, sum(tax) AS tax FROM ch GROUP BY ALL) c ON c.source = o.source AND c.order_id = o.order_id GROUP BY ALL`,
        later: `SELECT source, sum(tax) AS v FROM ch WHERE ${inP('order_date')} AND (paid_out IS NULL OR paid_out >= $end::DATE) GROUP BY ALL`,
        earlier: `SELECT source, sum(tax) AS v FROM ch WHERE order_date < $start::DATE AND ${inP('paid_out')} GROUP BY ALL`,
        refunded_other: `SELECT r.source, sum(r.tax) AS v FROM month_refunds r ANTI JOIN rf ON rf.source = r.source AND rf.refund_id = r.refund_id GROUP BY ALL`,
        refund_later: `SELECT source, sum(refund_record_tax) AS v FROM rf WHERE ${inP('refund_date')} AND (paid_out IS NULL OR paid_out >= $end::DATE) GROUP BY ALL`,
        refund_earlier: `SELECT source, sum(tax) AS v FROM rf WHERE refund_date < $start::DATE AND ${inP('paid_out')} GROUP BY ALL`,
        refund_estimated: `SELECT source, sum(coalesce(CASE WHEN ${inP('refund_date')} THEN refund_record_tax END, 0) - tax) AS v FROM rf
                           WHERE ${inP('paid_out')} AND (refund_date IS NULL OR refund_date >= $start::DATE) GROUP BY ALL`,
        collected: `SELECT source, sum(tax) AS v FROM ch WHERE ${inP('paid_out')} GROUP BY ALL`,
        refunded: `SELECT source, sum(tax) AS v FROM rf WHERE ${inP('paid_out')} GROUP BY ALL`,
      },
    );
    const otherWay = await rows(
      conn,
      `SELECT o.source, o.gateways AS gateway, count(*) AS orders, sum(o.tax) AS tax FROM orders o
       ANTI JOIN (SELECT DISTINCT source, order_id FROM booked WHERE type = 'charge') c ON c.source = o.source AND c.order_id = o.order_id
       WHERE ${inP('o.date')} GROUP BY ALL ORDER BY o.source, tax DESC`,
      P,
    );

    // ---- deposits on the statement that look like processor payouts
    const patterns = [...new Set(books.sources.map((s) => s.deposit_match))];
    const deposits: TieOut['deposits'] = [];
    for (const pattern of patterns) {
      const [r] = await rows(
        conn,
        `SELECT
           (SELECT coalesce(sum(amount), 0) FROM bank WHERE amount > 0 AND regexp_matches(description, $pattern, 'i') AND ${inP('date')}) AS credits,
           (SELECT coalesce(sum(deposit_amount), 0) FROM (SELECT DISTINCT b.id, m.deposit_amount FROM matches m JOIN bank b ON b.id = m.deposit_id
              WHERE b.amount > 0 AND regexp_matches(b.description, $pattern, 'i') AND ${inP('m.deposit_date')})) AS applied`,
        { ...P, pattern },
      );
      deposits.push({ pattern, sources: books.sources.filter((s) => s.deposit_match === pattern).map((s) => s.id), credits: num(r!.credits), applied: num(r!.applied), unapplied: num(r!.credits) - num(r!.applied) });
    }

    // ---- assemble
    const peBy = bySource(pe, (r) => r);
    const recBy = bySource(recomputed, (r) => r);
    const clrBy = bySource(clearing, (r) => r);
    const taxBy = bySource(tax, (r) => r);
    const sources: SourceTie[] = books.sources.map((s) => {
      const p = peBy.get(s.id) ?? {};
      const c = clrBy.get(s.id) ?? {};
      const t = taxBy.get(s.id) ?? {};
      const roll: ClearingRoll = {
        opening: num(c.opening_payouts) - num(c.opening_returned) - num(c.opening_deposits),
        payouts: num(c.payouts),
        returned: num(c.returned),
        deposits: num(c.deposits),
        closing: 0,
        depositedAfter: num(c.deposited_after),
        noDeposit: num(c.no_deposit),
        short: num(c.short),
        failed: num(c.failed),
        unexplained: 0,
      };
      roll.closing = roll.opening + roll.payouts + roll.returned - roll.deposits;
      roll.unexplained = roll.closing - roll.depositedAfter - roll.noDeposit - roll.short - roll.failed;
      const other = otherWay.filter((r) => r.source === s.id).map((r) => ({ gateway: String(r.gateway), tax: num(r.tax), orders: num(r.orders) }));
      const rec: TaxRec = {
        ordersTax: num(t.orders_tax),
        refundsTax: num(t.refunds_tax),
        reportBasis: num(t.orders_tax) - num(t.refunds_tax),
        otherWay: other,
        partlyOtherWay: num(t.partly),
        paidOutLater: num(t.later),
        orderedEarlier: num(t.earlier),
        refundedOtherWay: num(t.refunded_other),
        refundPaidOutLater: num(t.refund_later),
        refundedEarlier: num(t.refund_earlier),
        refundEstimated: num(t.refund_estimated),
        booked: num(t.collected) - num(t.refunded),
        unexplained: 0,
      };
      // report - booked = other + partly + later - earlier - (refunded other + refund later + refund estimated - refunded earlier)
      rec.unexplained =
        rec.reportBasis -
        rec.booked -
        (other.reduce((a, o) => a + o.tax, 0) + rec.partlyOtherWay + rec.paidOutLater - rec.orderedEarlier) +
        (rec.refundedOtherWay + rec.refundPaidOutLater + rec.refundEstimated - rec.refundedEarlier);
      return {
        source: s.id,
        payouts: { n: num(p.pn), total: num(p.pt) },
        entries: { n: num(p.en), total: num(p.et), held: num(p.held) },
        clearing: roll,
        tax: rec,
      };
    });

    const [size] = await rows(
      conn,
      `SELECT (SELECT count(*) FROM booked WHERE ${inP('paid_out')}) AS txns,
              (SELECT count(*) FROM splits) AS splits,
              (SELECT count(*) FROM lines) AS lines,
              (SELECT coalesce(sum(amount), 0) FROM lines WHERE amount > 0) AS debits`,
      P,
    );
    const usd = formatUsd;
    const total = (f: (s: SourceTie) => number) => sources.reduce((a, s) => a + f(s), 0);
    const sumCol = (col: string) => recomputed.reduce((a, r) => a + num(r[col]), 0);
    const off = (list: string[]) => `off: ${list.join('; ')}`;
    const clearingParts = [
      [total((s) => s.clearing.depositedAfter), 'deposited after month end'],
      [total((s) => s.clearing.noDeposit), 'with no deposit'],
      [total((s) => s.clearing.short), 'short'],
      [total((s) => s.clearing.failed), 'failed, not yet returned'],
    ] as const;
    const taxGap = total((s) => s.tax.reportBasis) - total((s) => s.tax.booked);
    const badPE = sources.filter((s) => s.payouts.total !== s.entries.total || s.payouts.n !== s.entries.n);
    const badRec = recomputed.filter((r) => num(r.rf) !== num(r.lf) || num(r.rc) !== num(r.lc) || num(r.rr) !== num(r.lr) || num(r.rb) !== num(r.lb));
    const checks: Check[] = [
      {
        name: 'Payouts = entries',
        ok: badPE.length === 0,
        detail: badPE.length
          ? off(badPE.map((s) => `${s.source} ${s.payouts.n} payouts ${usd(s.payouts.total)} vs ${s.entries.n} entries ${usd(s.entries.total)}`))
          : `${total((s) => s.payouts.n)} payouts, ${usd(total((s) => s.payouts.total))}; ${total((s) => s.entries.n)} entries, ${usd(total((s) => s.entries.total))}`,
      },
      {
        name: 'Every entry balances',
        ok: unbalanced.length === 0,
        detail: unbalanced.length ? off(unbalanced.slice(0, 5).map((r) => `${r.journal_no} by ${usd(num(r.off))}`)) : `debits = credits = ${usd(num(size!.debits))} over ${num(size!.lines)} lines`,
      },
      {
        name: 'Every transaction booked in full',
        ok: unbooked.length === 0,
        detail: unbooked.length ? off(unbooked.slice(0, 5).map((r) => `${r.txn_id} (${usd(num(r.net))}, booked ${usd(-num(r.booked))})`)) : `all ${num(size!.txns).toLocaleString('en-US')} raw transactions in this month's payouts, to the cent`,
      },
      {
        name: 'Every line is the sum of its splits',
        ok: strayLines.length === 0,
        detail: strayLines.length ? off(strayLines.slice(0, 5).map((r) => `${r.journal_no} ${r.label}`)) : `${num(size!.lines) - total((s) => s.entries.n)} lines from ${num(size!.splits).toLocaleString('en-US')} transaction splits`,
      },
      {
        name: 'Fees, tax and chargebacks rebuilt from the raw files',
        ok: badRec.length === 0,
        detail: badRec.length
          ? off(badRec.map((r) => `${r.source} fees ${usd(num(r.rf))}/${usd(num(r.lf))}, tax ${usd(num(r.rc))}/${usd(num(r.lc))}, refunded tax ${usd(num(r.rr))}/${usd(num(r.lr))}, chargebacks ${usd(num(r.rb))}/${usd(num(r.lb))}`))
          : `fees ${usd(sumCol('rf'))}, tax collected ${usd(sumCol('rc'))}, tax refunded ${usd(sumCol('rr'))}, chargebacks ${usd(sumCol('rb'))}: same both ways`,
      },
      {
        name: 'Clearing balance fully explained',
        ok: sources.every((s) => s.clearing.unexplained === 0),
        detail: sources.some((s) => s.clearing.unexplained !== 0)
          ? off(sources.filter((s) => s.clearing.unexplained !== 0).map((s) => `${s.source} ${usd(s.clearing.unexplained)} unexplained`))
          : `${usd(total((s) => s.clearing.closing))} at month end = ${clearingParts.filter(([v]) => v).map(([v, what]) => `${usd(v)} ${what}`).join(' + ') || 'nothing in transit'}`,
      },
      {
        name: 'Sales tax bridged to the order-date report',
        ok: sources.every((s) => s.tax.unexplained === 0),
        detail: sources.some((s) => s.tax.unexplained !== 0)
          ? off(sources.filter((s) => s.tax.unexplained !== 0).map((s) => `${s.source} ${usd(s.tax.unexplained)} unexplained`))
          : `${usd(total((s) => s.tax.reportBasis))} by order date, ${usd(total((s) => s.tax.booked))} booked; the ${usd(taxGap)} between is all in named buckets`,
      },
    ];
    return { period, start, end, checks, sources, deposits };
  } finally {
    conn.closeSync();
    db.closeSync();
  }
}
