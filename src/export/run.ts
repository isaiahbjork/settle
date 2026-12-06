/**
 * approve and export.
 *
 * A person approves a plan by its hash. Export rebuilds the plan from the data
 * and refuses to write anything unless the hash still matches, so what gets
 * imported is exactly what was approved. Each exported entry is recorded in a
 * ledger (`ledger:` in books.yml, one line per entry per target) keyed by
 * journal number, with a hash of its rows: exporting the month again skips
 * everything already exported, and an entry whose rows changed after it was
 * exported is reported, not silently re-sent.
 * QuickBooks' "warn if duplicate journal number is used" setting is a second
 * guard on its side. Approvals are logged beside the ledger.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Entry } from '../ledger/split.js';
import type { Plan } from '../plan.js';
import { chunk, entryHash, LIMITS, render, type Target } from './formats.js';
import type { Books } from '../config.js';

const Approval = z.object({
  period: z.string(),
  hash: z.string().length(64),
  by: z.string().min(1),
  at: z.string(),
  entries: z.number().int(),
  held: z.array(z.string()),
  exceptions: z.record(z.string(), z.number()),
});
export type Approval = z.infer<typeof Approval>;

/**
 * Writes approval.json beside the plan, which export checks, and appends the
 * same record to `opts.log` (approvals.jsonl beside the export ledger), so who
 * approved what outlives the plan's working folder.
 */
export function approve(plan: Plan, dir: string, opts: { hash: string; by: string; now?: Date; log?: string }): Approval {
  const given = opts.hash.trim().toLowerCase();
  if (given.length < 8) throw new Error('Give at least the first 8 characters of the plan hash (`settle plan` prints it).');
  if (!plan.hash.startsWith(given)) {
    throw new Error(`That hash (${given}) isn't this plan's (${plan.hash.slice(0, 12)}). The data or books.yml changed since you reviewed it: run \`settle plan --period ${plan.period}\` and review again.`);
  }
  if (!opts.by.trim()) throw new Error('Say who is approving: --by "Name"');
  const counts: Record<string, number> = {};
  for (const x of plan.exceptions) counts[x.severity] = (counts[x.severity] ?? 0) + 1;
  const approval: Approval = {
    period: plan.period,
    hash: plan.hash,
    by: opts.by.trim(),
    at: (opts.now ?? new Date()).toISOString(),
    entries: plan.entries.length,
    held: plan.entries.filter((e) => e.held).map((e) => e.journalNo),
    exceptions: counts,
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'approval.json'), JSON.stringify(approval, null, 2) + '\n');
  if (opts.log) {
    mkdirSync(dirname(opts.log), { recursive: true });
    appendFileSync(opts.log, JSON.stringify(approval) + '\n');
  }
  return approval;
}

export function readApproval(dir: string): Approval | null {
  const file = join(dir, 'approval.json');
  if (!existsSync(file)) return null;
  return Approval.parse(JSON.parse(readFileSync(file, 'utf8')));
}

const LedgerLine = z.object({
  target: z.enum(['qbo', 'xero']),
  journalNo: z.string(),
  source: z.string(),
  payoutId: z.string(),
  period: z.string(),
  entryHash: z.string(),
  file: z.string(),
  at: z.string(),
});
type LedgerLine = z.infer<typeof LedgerLine>;

export function readLedger(file: string): LedgerLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      const r = LedgerLine.safeParse(JSON.parse(l));
      if (!r.success) throw new Error(`${file} line ${i + 1} is not an export record; was it edited by hand?`);
      return r.data;
    });
}

export interface ExportResult {
  files: string[];
  exported: Entry[];
  alreadyExported: Entry[];
  changedSinceExport: { entry: Entry; exportedIn: string; at: string }[];
  held: Entry[];
}

export function exportPlan(books: Books, plan: Plan, dir: string, target: Target, opts: { ledger: string; now?: Date }): ExportResult {
  const approval = readApproval(dir);
  if (!approval) throw new Error(`${plan.period} isn't approved. Review the plan, then: settle approve --period ${plan.period} --hash ${plan.hash.slice(0, 12)} --by "Your name"`);
  if (approval.hash !== plan.hash) {
    throw new Error(
      `The plan changed after ${approval.by} approved it on ${approval.at.slice(0, 10)} (approved ${approval.hash.slice(0, 12)}, now ${plan.hash.slice(0, 12)}). ` +
        `Nothing was exported. Review the new plan and approve it again.`,
    );
  }
  const ledger = readLedger(opts.ledger).filter((l) => l.target === target);
  const done = new Map(ledger.map((l) => [l.journalNo, l]));
  const result: ExportResult = { files: [], exported: [], alreadyExported: [], changedSinceExport: [], held: [] };
  const todo: Entry[] = [];
  for (const e of plan.entries) {
    if (e.held) {
      result.held.push(e);
      continue;
    }
    const prior = done.get(e.journalNo);
    if (!prior) todo.push(e);
    else if (prior.entryHash === entryHash(target, books, e)) result.alreadyExported.push(e);
    else result.changedSinceExport.push({ entry: e, exportedIn: prior.file, at: prior.at });
  }
  if (!todo.length) return result;

  const at = (opts.now ?? new Date()).toISOString();
  const stamp = at.slice(0, 19).replaceAll(':', '').replace('T', '-');
  const parts = chunk(todo, LIMITS[target]);
  mkdirSync(dirname(opts.ledger), { recursive: true });
  for (const [i, part] of parts.entries()) {
    const name = `${target === 'qbo' ? 'quickbooks-journal-entries' : 'xero-manual-journals'}-${stamp}${parts.length > 1 ? `-part${i + 1}` : ''}.csv`;
    const file = join(dir, name);
    writeFileSync(file, render(target, books, part));
    result.files.push(file);
    for (const e of part) {
      const line: LedgerLine = { target, journalNo: e.journalNo, source: e.source, payoutId: e.payoutId, period: plan.period, entryHash: entryHash(target, books, e), file: name, at };
      appendFileSync(opts.ledger, JSON.stringify(line) + '\n');
    }
    result.exported.push(...part);
  }
  return result;
}
