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

// --prelude / --prelude-body (S14 R1 PR 9): a migration (and a rollback body) run inside the test's own transaction, so
// the test's final ROLLBACK undoes them too.
const { parseArgs, checkPreludeFile, preludeBody, withoutLeadingBegin } = require('../scripts/staging-sql-test-lib.cjs');
const MIGRATION_9 = path.join(__dirname, '..', '..', 'supabase', 'migrations', '20261215000000_listing_legal_details.sql');
const ROLLBACK_9 = path.join(__dirname, '..', '..', 'supabase', 'rollback', '20261215_listing_legal_details_rollback.sql');

describe('staging SQL test runner preludes', () => {
  it('reads repeatable --prelude / --prelude-body options in order, then the test file', () => {
    expect(parseArgs(['t.sql'])).toEqual({ preludes: [], testFile: 't.sql' });
    expect(parseArgs(['--prelude', 'm.sql', '--prelude-body', 'rb.sql', '--prelude-body', 'rb.sql', 't.sql'])).toEqual({
      preludes: [{ file: 'm.sql', body: false }, { file: 'rb.sql', body: true }, { file: 'rb.sql', body: true }],
      testFile: 't.sql',
    });
  });

  it('refuses a missing option value, an unknown option, or no / two test files', () => {
    expect(() => parseArgs(['--prelude'])).toThrow(/needs a file/);
    expect(() => parseArgs(['--prelude', '--prelude-body', 'x.sql', 't.sql'])).toThrow(/needs a file/);
    expect(() => parseArgs(['--other', 't.sql'])).toThrow(/unknown option/);
    expect(() => parseArgs([])).toThrow(/one test file/);
    expect(() => parseArgs(['a.sql', 'b.sql'])).toThrow(/one test file/);
  });

  it('accepts a prelude with function bodies, DO blocks and messages that mention rollback or commit', () => {
    const sql = [
      '-- header: run inside BEGIN ... COMMIT',
      'ALTER TABLE t ADD COLUMN IF NOT EXISTS c text;',
      'CREATE OR REPLACE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $function$',
      'BEGIN',
      "  RAISE EXCEPTION 'rollback refused: nothing to commit';",
      'END;',
      '$function$;',
      "DO $$ BEGIN PERFORM 1; END $$;",
    ].join('\n');
    expect(() => checkPreludeFile(sql)).not.toThrow();
  });

  it('refuses a prelude with transaction control (it would end or split the test transaction)', () => {
    for (const bad of ['BEGIN;', 'COMMIT;', 'ROLLBACK;', 'END;', 'ABORT;', 'START TRANSACTION;', 'SELECT 1; COMMIT;',
      'END TRANSACTION;', 'ROLLBACK TO SAVEPOINT a;', 'PREPARE TRANSACTION \'x\';']) {
      expect(() => checkPreludeFile(`SELECT 1;\n${bad}\nSELECT 2;`), bad).toThrow(/transaction control/);
    }
  });

  it('prelude body: strips exactly the leading BEGIN; and trailing COMMIT; and keeps the rest', () => {
    const file = '-- header\n\nBEGIN;\nSET LOCAL lock_timeout = \'10s\';\nDROP TABLE IF EXISTS x;\n\nCOMMIT;\n-- end\n';
    const body = preludeBody(file);
    expect(body).not.toMatch(/^\s*BEGIN;/m);
    expect(body).not.toMatch(/^\s*COMMIT;/m);
    expect(body).toContain("SET LOCAL lock_timeout = '10s';");
    expect(body).toContain('DROP TABLE IF EXISTS x;');
  });

  it('prelude body: refuses a file not wrapped in BEGIN; ... COMMIT;, or with more transaction control inside', () => {
    expect(() => preludeBody('SELECT 1;\nCOMMIT;')).toThrow(/BEGIN;/);
    expect(() => preludeBody('BEGIN;\nSELECT 1;')).toThrow(/COMMIT;/);
    expect(() => preludeBody('BEGIN;\nSELECT 1;\nCOMMIT;\nSELECT 2;')).toThrow(/COMMIT;/);
    expect(() => preludeBody('BEGIN;\nCOMMIT;\nBEGIN;\nCOMMIT;')).toThrow(/transaction control/);
  });

  it('the test file loses only its leading BEGIN; when it runs after preludes', () => {
    const t = '-- expect-rows: 1\n-- BEGIN; in a comment\nBEGIN;\nCREATE TEMP TABLE r (test text, result text);\nROLLBACK;';
    const out = withoutLeadingBegin(t);
    expect(out).not.toMatch(/^BEGIN;/m);
    expect(out).toContain('CREATE TEMP TABLE r');
    expect(out).toMatch(/ROLLBACK;$/);
  });

  it('the PR 9 migration is a valid prelude and its rollback a valid prelude body', () => {
    expect(() => checkPreludeFile(fs.readFileSync(MIGRATION_9, 'utf8'))).not.toThrow();
    expect(() => preludeBody(fs.readFileSync(ROLLBACK_9, 'utf8'))).not.toThrow();
  });

  it('the runner keeps the staging-only guard and counts only the test file\'s rows', () => {
    const runner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run-staging-sql-test.cjs'), 'utf8');
    expect(runner).toContain('const urlCheck = checkStagingUrl(url);');
    expect(runner).not.toContain('SUPABASE_URL');
    // prelude results are never added to the rows that are counted
    expect(runner).toMatch(/const results = await client\.query\(testSql\)/);
  });
});
