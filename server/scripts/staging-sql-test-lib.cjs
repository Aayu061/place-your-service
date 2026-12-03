// Pure checks for run-staging-sql-test.cjs (no database), so they can be unit-tested.
const RESULTS = new Set(['PASS', 'FAIL', 'SKIP', 'N/A']);

// Throws if the file could leave changes behind or does not say how many rows it must produce.
function checkTestFile(sql) {
  const statements = sql.replace(/^\s*--.*$/gm, '').trim();
  if (!/^BEGIN;/i.test(statements) || !/ROLLBACK;$/i.test(statements)) {
    throw new Error('the test file must start with BEGIN; and end with ROLLBACK;');
  }
  if (/\b(COMMIT|END\s+(TRANSACTION|WORK))\b/i.test(statements)) {
    throw new Error('the test file must not contain COMMIT (it would keep changes on staging)');
  }
  const m = sql.match(/^\s*--\s*expect-rows:\s*(\d+)\s*$/im);
  if (!m) throw new Error('the test file must declare "-- expect-rows: <n>"');
  return { expectedRows: Number(m[1]) };
}

// rows: [{ test, result }]. ok only if the count is exact and nothing FAILed, was SKIPped or has an unknown result.
function evaluate(rows, expectedRows) {
  const problems = [];
  if (rows.length !== expectedRows) problems.push(`expected ${expectedRows} rows, got ${rows.length}`);
  const count = (r) => rows.filter((row) => row.result === r).length;
  if (count('FAIL')) problems.push(`${count('FAIL')} FAIL`);
  if (count('SKIP')) problems.push(`${count('SKIP')} SKIP (a check did not run)`);
  const unknown = rows.filter((row) => !RESULTS.has(row.result)).length;
  if (unknown) problems.push(`${unknown} row(s) with an unknown result`);
  return { ok: problems.length === 0, problems };
}

module.exports = { checkTestFile, evaluate };
