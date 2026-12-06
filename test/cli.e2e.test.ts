import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ROOT, tempDir } from './helpers.js';

const exec = promisify(execFile);

/** The CLI as a person runs it, on the sample data, writing to a temp folder. */
function setup() {
  const dir = tempDir('settle-cli-');
  const books = readFileSync(join(ROOT, 'books.yml'), 'utf8').replaceAll('data/sample', join(ROOT, 'data', 'sample'));
  writeFileSync(join(dir, 'books.yml'), books);
  const settle = async (...args: string[]) => {
    try {
      const r = await exec(join(ROOT, 'node_modules', '.bin', 'tsx'), [join(ROOT, 'src', 'cli.ts'), ...args, '--books', join(dir, 'books.yml')], { cwd: dir });
      return { code: 0, out: r.stdout };
    } catch (err) {
      const e = err as { code: number; stdout: string; stderr: string };
      return { code: e.code, out: e.stdout + e.stderr };
    }
  };
  return { dir, settle };
}

describe('settle, end to end', () => {
  it('plan -> approve -> export -> export again -> tieout', { timeout: 60_000 }, async () => {
    const { dir, settle } = setup();
    const plan = await settle('plan', '--period', '2026-11');
    expect(plan.code).toBe(0);
    expect(plan.out).toContain('76 payouts from 4 accounts, one journal entry each');
    expect(plan.out).toContain('Needs a person (3)');
    const hash = /--hash ([0-9a-f]{12})/.exec(plan.out)![1]!;

    expect((await settle('export', '--period', '2026-11', '--to', 'qbo')).out).toContain("isn't approved");
    expect((await settle('approve', '--period', '2026-11', '--hash', 'deadbeef00', '--by', 'Dana')).code).toBe(1);
    expect((await settle('approve', '--period', '2026-11', '--hash', hash, '--by', 'Dana')).out).toContain('Approved 2026-11 (76 entries');

    const first = await settle('export', '--period', '2026-11', '--to', 'qbo');
    expect(first.out).toContain('Wrote 76 entries');
    const again = await settle('export', '--period', '2026-11', '--to', 'qbo');
    expect(again.out).toContain('Skipped 76 entries already exported');
    const files = readdirSync(join(dir, 'out', '2026-11')).filter((f) => f.startsWith('quickbooks-'));
    expect(files).toHaveLength(1);
    const rows = readFileSync(join(dir, 'out', '2026-11', files[0]!), 'utf8').trim().split('\r\n');
    expect(rows[0]).toBe('Journal No.,Journal Date,Account Name,Debits,Credits,Description,Class');
    expect(new Set(rows.slice(1).map((r) => r.split(',')[0])).size).toBe(76);

    const tie = await settle('tieout', '--period', '2026-11');
    expect(tie.code).toBe(0);
    expect(tie.out).not.toContain('FAIL');
    expect(readFileSync(join(dir, 'out', '2026-11', 'report.html'), 'utf8')).toContain('tie out to the cent');
  });

  it("refuses a month the data doesn't cover", async () => {
    const { settle } = setup();
    const r = await settle('tieout', '--period', '2026-12');
    expect(r.code).toBe(1);
    expect(r.out).toContain("2026-12 isn't fully covered by the data: hearthwood has data from 2026-09-01 to 2026-11-30");
  });

  it('says what is wrong with a bad books.yml', async () => {
    const { dir, settle } = setup();
    writeFileSync(join(dir, 'books.yml'), readFileSync(join(dir, 'books.yml'), 'utf8').replace('"Merchant Fees"', '"Fees"'));
    const r = await settle('plan', '--period', '2026-11');
    expect(r.code).toBe(1);
    expect(r.out).toContain("'Fees' (fees) isn't in the chart of accounts");
  });
});
