// Runs one SQL test file against the STAGING database only (STAGING_DATABASE_URL in server/.env) and prints its
// PASS / FAIL / SKIP / N/A rows. Refuses to run against the live project, and refuses a file that does not start with
// BEGIN; and end with ROLLBACK;, contains COMMIT, or has no "-- expect-rows: <n>" line (so a test can never leave
// changes behind). Exit 1 unless exactly <n> rows come back with no FAIL and no SKIP.
// Usage: node server/scripts/run-staging-sql-test.cjs supabase/tests/<name>.staging.sql
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');
const { checkTestFile, evaluate } = require('./staging-sql-test-lib.cjs');
const { checkStagingUrl } = require('./staging-guard.cjs');

const url = process.env.STAGING_DATABASE_URL || '';
const urlCheck = checkStagingUrl(url);
if (!urlCheck.ok) {
  // urlCheck.reason is a fixed text: it never contains the URL, user, password or host.
  console.error(`Refusing to run: STAGING_DATABASE_URL is missing or does not point at the staging project (${urlCheck.reason}).`);
  process.exit(1);
}

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('Usage: node server/scripts/run-staging-sql-test.cjs <test.sql>');
  process.exit(1);
}
const sql = fs.readFileSync(file, 'utf8');
let expectedRows;
try {
  ({ expectedRows } = checkTestFile(sql));
} catch (e) {
  console.error(`Refusing to run: ${e.message}`);
  process.exit(1);
}

(async () => {
  const client = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  let results;
  try {
    results = await client.query(sql);
  } finally {
    await client.end();
  }
  const rows = (Array.isArray(results) ? results : [results])
    .flatMap((r) => r.rows || [])
    .filter((row) => row && typeof row.result === 'string');
  for (const row of rows) console.log(`${row.result.padEnd(5)} ${row.test}`);
  const { ok, problems } = evaluate(rows, expectedRows);
  console.log(`\n${rows.length} checks (expected ${expectedRows}): ${ok ? 'OK' : 'NOT OK: ' + problems.join('; ')}`);
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('ERROR', (e.message || '').split('\n')[0].slice(0, 300));
  process.exit(1);
});
