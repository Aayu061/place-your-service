// Runs one SQL test file against the STAGING database only (STAGING_DATABASE_URL in server/.env) and prints its
// PASS / FAIL / SKIP / N/A rows. Refuses to run against the live project, and refuses a file that does not start with
// BEGIN; and end with ROLLBACK;, contains COMMIT, or has no "-- expect-rows: <n>" line (so a test can never leave
// changes behind). Exit 1 unless exactly <n> rows come back with no FAIL and no SKIP.
// Usage: node server/scripts/run-staging-sql-test.cjs [--prelude <file>]... [--prelude-body <file>]... supabase/tests/<name>.staging.sql
// Preludes (repeatable, run in the order given) run INSIDE the test's transaction, right after its BEGIN and before the
// test body, so the test's final ROLLBACK undoes them too (e.g. a migration that is not on staging yet). Their results are
// never counted as test rows. A prelude must contain no transaction control. --prelude-body <file> takes a file wrapped in
// BEGIN; ... COMMIT; (e.g. a rollback) and runs it without that BEGIN; and COMMIT;.
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');
const { checkTestFile, evaluate, parseArgs, checkPreludeFile, preludeBody, withoutLeadingBegin } = require('./staging-sql-test-lib.cjs');
const { checkStagingUrl } = require('./staging-guard.cjs');

const url = process.env.STAGING_DATABASE_URL || '';
const urlCheck = checkStagingUrl(url);
if (!urlCheck.ok) {
  // urlCheck.reason is a fixed text: it never contains the URL, user, password or host.
  console.error(`Refusing to run: STAGING_DATABASE_URL is missing or does not point at the staging project (${urlCheck.reason}).`);
  process.exit(1);
}

const USAGE = 'Usage: node server/scripts/run-staging-sql-test.cjs [--prelude <file>]... [--prelude-body <file>]... <test.sql>';
let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(`${e.message}\n${USAGE}`);
  process.exit(1);
}
for (const f of [...args.preludes.map((p) => p.file), args.testFile]) {
  if (!fs.existsSync(f)) {
    console.error(`No such file: ${f}\n${USAGE}`);
    process.exit(1);
  }
}
const sql = fs.readFileSync(args.testFile, 'utf8');
let expectedRows;
let preludes;
let testSql;
try {
  ({ expectedRows } = checkTestFile(sql));
  testSql = withoutLeadingBegin(sql); // the runner opens the transaction itself, before the preludes
  preludes = args.preludes.map(({ file, body }) => {
    const text = fs.readFileSync(file, 'utf8');
    if (body) return { file, sql: preludeBody(text) };
    checkPreludeFile(text);
    return { file, sql: text };
  });
} catch (e) {
  console.error(`Refusing to run: ${e.message}`);
  process.exit(1);
}

(async () => {
  const client = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  let rows;
  try {
    await client.query('BEGIN');
    for (const p of preludes) {
      console.log(`prelude ${p.file} (inside the test transaction)`);
      await client.query(p.sql); // results discarded: only the test file's rows are counted
    }
    const results = await client.query(testSql); // ends with the test file's ROLLBACK
    rows = (Array.isArray(results) ? results : [results])
      .flatMap((r) => r.rows || [])
      .filter((row) => row && typeof row.result === 'string');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
  for (const row of rows) console.log(`${row.result.padEnd(5)} ${row.test}`);
  const { ok, problems } = evaluate(rows, expectedRows);
  console.log(`\n${rows.length} checks (expected ${expectedRows}): ${ok ? 'OK' : 'NOT OK: ' + problems.join('; ')}`);
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('ERROR', (e.message || '').split('\n')[0].slice(0, 300));
  process.exit(1);
});
