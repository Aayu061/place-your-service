import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const require = createRequire(import.meta.url);
const { parseArgs, selectFiles } = require('../scripts/staging-migrations-lib.cjs');

const FILES = ['20261129000000_bill_gst.sql', '20261203000000_signed_in_read_rules.sql', '20261129010000_keep_api_awake_singapore.sql', 'README.md'];
const MIGRATIONS = path.join(__dirname, '..', '..', 'supabase', 'migrations');
const RUNNER = path.join(__dirname, '..', 'scripts', 'apply-staging-migrations.cjs');

describe('staging migrations runner: --from selection', () => {
  it('without --from selects every .sql file in name order', () => {
    expect(selectFiles(FILES, null)).toEqual([
      '20261129000000_bill_gst.sql', '20261129010000_keep_api_awake_singapore.sql', '20261203000000_signed_in_read_rules.sql',
    ]);
  });

  it('with an exact name selects from that file on', () => {
    expect(selectFiles(FILES, '20261203000000_signed_in_read_rules.sql')).toEqual(['20261203000000_signed_in_read_rules.sql']);
    expect(selectFiles(FILES, '20261129010000_keep_api_awake_singapore.sql')).toEqual([
      '20261129010000_keep_api_awake_singapore.sql', '20261203000000_signed_in_read_rules.sql',
    ]);
  });

  it('refuses a missing, partial, path or differently-cased name (previously: silently the last file)', () => {
    for (const bad of ['20261203000000_signed_in_read_rule.sql', '20261203000000', 'signed_in_read_rules.sql',
      'supabase/migrations/20261203000000_signed_in_read_rules.sql', '20261203000000_SIGNED_IN_READ_RULES.sql', 'README.md']) {
      expect(() => selectFiles(FILES, bad)).toThrow(/no migration file has exactly this name/);
    }
  });

  it('refuses --from twice, without a value, or followed by another option', () => {
    expect(() => parseArgs(['--from', 'a.sql', '--from', 'b.sql'])).toThrow(/more than once/);
    expect(() => parseArgs(['--from'])).toThrow(/needs a migration file name/);
    expect(() => parseArgs(['--from', '--dry-run'])).toThrow(/needs a migration file name/);
    expect(parseArgs(['--dry-run', '--from', 'a.sql'])).toEqual({ from: 'a.sql', expectCount: null, dryRun: true });
    expect(parseArgs([])).toEqual({ from: null, expectCount: null, dryRun: false });
  });

  it('--expect-count: parsed as a whole number of at least 1, at most once', () => {
    expect(parseArgs(['--from', 'a.sql', '--expect-count', '1'])).toEqual({ from: 'a.sql', expectCount: 1, dryRun: false });
    for (const bad of ['0', '-1', '1.5', 'one', '01']) {
      expect(() => parseArgs(['--expect-count', bad])).toThrow(/whole number of at least 1/);
    }
    expect(() => parseArgs(['--expect-count'])).toThrow(/needs a whole number/);
    expect(() => parseArgs(['--expect-count', '1', '--expect-count', '1'])).toThrow(/more than once/);
  });

  it('--expect-count 1 with --from: passes only when the file is the last one (later migrations are never included)', () => {
    expect(selectFiles(FILES, '20261203000000_signed_in_read_rules.sql', 1)).toEqual(['20261203000000_signed_in_read_rules.sql']);
    expect(() => selectFiles(FILES, '20261129010000_keep_api_awake_singapore.sql', 1))
      .toThrow(/--expect-count 1: the selection has 2 file\(s\): 20261129010000_keep_api_awake_singapore\.sql, 20261203000000_signed_in_read_rules\.sql/);
    // A later migration added to the folder after the procedure was written: refused, not applied.
    const later = [...FILES, '20261210000000_some_later_change.sql'];
    expect(() => selectFiles(later, '20261203000000_signed_in_read_rules.sql', 1)).toThrow(/has 2 file\(s\)/);
    expect(() => selectFiles(FILES, null, 1)).toThrow(/has 3 file\(s\)/);
  });

  it('the real migrations folder: the read-rules file is selected by its exact name', () => {
    expect(selectFiles(fs.readdirSync(MIGRATIONS), '20261203000000_signed_in_read_rules.sql')[0]).toBe('20261203000000_signed_in_read_rules.sql');
  });

  it('the runner exits 1 on a bad --from before connecting to any database', () => {
    // A fake staging URL on a closed local port: if the runner tried to connect it would print "ERROR", not "Refusing".
    const env = { ...process.env, STAGING_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/eqhnaarawjbnjikajfpz', DOTENV_CONFIG_QUIET: 'true' };
    const r = spawnSync(process.execPath, [RUNNER, '--dry-run', '--from', '20261203000000_typo.sql'], { env, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing to run: --from 20261203000000_typo\.sql: no migration file has exactly this name/);
    expect(r.stdout).not.toMatch(/connected:/);
  });

  it('the runner exits 1 before connecting when --expect-count does not match the selection', () => {
    const env = { ...process.env, STAGING_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/eqhnaarawjbnjikajfpz', DOTENV_CONFIG_QUIET: 'true' };
    const r = spawnSync(process.execPath, [RUNNER, '--dry-run', '--from', '20261129000000_bill_gst.sql', '--expect-count', '1'], { env, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing to run: --expect-count 1: the selection has \d+ file\(s\)/);
    expect(r.stdout).not.toMatch(/connected:/);
  });
});
