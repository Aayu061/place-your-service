import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';

const require = createRequire(import.meta.url);
const { checkTestFile, evaluate } = require('../scripts/staging-sql-test-lib.cjs');

const REAL_FILE = path.join(__dirname, '..', '..', 'supabase', 'tests', 'signed_in_read_rules.staging.sql');
const rows = (n: number, result = 'PASS') => Array.from({ length: n }, (_, i) => ({ test: `t${i}`, result }));

describe('staging SQL test runner checks', () => {
  it('accepts the real signed_in_read_rules test file and reads 41 expected rows', () => {
    expect(checkTestFile(fs.readFileSync(REAL_FILE, 'utf8'))).toEqual({ expectedRows: 41 });
  });

  it('refuses a file without BEGIN/ROLLBACK, with COMMIT, or without expect-rows', () => {
    expect(() => checkTestFile('-- expect-rows: 1\nSELECT 1;')).toThrow(/BEGIN/);
    expect(() => checkTestFile('-- expect-rows: 1\nBEGIN;\nSELECT 1;\nCOMMIT;\nBEGIN;\nROLLBACK;')).toThrow(/COMMIT/);
    expect(() => checkTestFile('-- expect-rows: 1\nBEGIN;\nEND TRANSACTION;\nBEGIN;\nROLLBACK;')).toThrow(/COMMIT/);
    expect(() => checkTestFile('BEGIN;\nSELECT 1;\nROLLBACK;')).toThrow(/expect-rows/);
  });

  it('ignores COMMIT inside a comment line', () => {
    expect(checkTestFile('-- expect-rows: 1\n-- never COMMIT here\nBEGIN;\nSELECT 1;\nROLLBACK;')).toEqual({ expectedRows: 1 });
  });

  it('passes only with exactly the expected rows and no FAIL or SKIP (N/A allowed)', () => {
    expect(evaluate(rows(41), 41)).toEqual({ ok: true, problems: [] });
    expect(evaluate([...rows(40), { test: 'saved copy', result: 'N/A' }], 41).ok).toBe(true);
  });

  it('fails when a check is skipped, even if nothing failed', () => {
    const r = evaluate([...rows(40), { test: 'staging has an admin and a staff member', result: 'SKIP' }], 41);
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(['1 SKIP (a check did not run)']);
  });

  it('fails on a FAIL, a wrong row count, no rows, or an unknown result', () => {
    expect(evaluate([...rows(40), { test: 'x', result: 'FAIL' }], 41).problems).toEqual(['1 FAIL']);
    expect(evaluate(rows(40), 41).problems).toEqual(['expected 41 rows, got 40']);
    expect(evaluate(rows(42), 41).ok).toBe(false);
    expect(evaluate([], 41).ok).toBe(false);
    expect(evaluate([...rows(40), { test: 'x', result: 'pass' }], 41).problems).toEqual(['1 row(s) with an unknown result']);
  });
});
