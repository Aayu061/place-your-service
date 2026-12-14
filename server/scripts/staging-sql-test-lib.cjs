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

// --- Preludes (--prelude / --prelude-body): SQL run inside the test's own transaction, after its BEGIN and before the
// test body, so the test's final ROLLBACK undoes it too (e.g. a migration that is not on staging yet, or a rollback).

// argv (after the script name) -> { preludes: [{ file, body }], testFile }. Options may repeat and keep their order.
function parseArgs(argv) {
  const preludes = [];
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--prelude' || a === '--prelude-body') {
      const file = argv[i + 1];
      if (!file || file.startsWith('--')) throw new Error(`${a} needs a file`);
      preludes.push({ file, body: a === '--prelude-body' });
      i++;
    } else if (a.startsWith('--')) {
      throw new Error(`unknown option ${a}`);
    } else {
      files.push(a);
    }
  }
  if (files.length !== 1) throw new Error('give exactly one test file (after any --prelude / --prelude-body options)');
  return { preludes, testFile: files[0] };
}

// The SQL with comments, quoted strings / identifiers and dollar-quoted bodies blanked out (one left-to-right scan, so an
// apostrophe in a comment or "--" in a string cannot confuse it); only top-level statement text remains.
function topLevel(sql) {
  const s = sql.replace(/\r\n/g, '\n');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m;
    if (rest.startsWith('--')) {
      const nl = s.indexOf('\n', i);
      i = nl < 0 ? s.length : nl;
      out += ' ';
    } else if (rest.startsWith('/*')) {
      const e = s.indexOf('*/', i + 2);
      i = e < 0 ? s.length : e + 2;
      out += ' ';
    } else if (s[i] === "'" || s[i] === '"') {
      const q = s[i];
      let j = i + 1;
      while (j < s.length && !(s[j] === q && s[j + 1] !== q)) j += s[j] === q ? 2 : 1;
      i = j + 1;
      out += ' ';
    } else if ((m = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/)) && !/[A-Za-z0-9_]/.test(s[i - 1] || '')) {
      const e = s.indexOf(m[0], i + m[0].length);
      i = e < 0 ? s.length : e + m[0].length;
      out += ' ';
    } else {
      out += s[i];
      i++;
    }
  }
  return out;
}

// Throws if a prelude has any transaction control: it would end the test's transaction (leaving the prelude's changes
// on staging) or split it.
function checkPreludeFile(sql) {
  const t = topLevel(sql);
  const control = /(^|;)\s*(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION|COMMIT\s+PREPARED|ROLLBACK\s+PREPARED)\b/i;
  if (control.test(t)) throw new Error('a prelude must not contain transaction control (BEGIN, COMMIT, ROLLBACK, END, SAVEPOINT ...)');
}

// Lines of the file; index of the first / last line that is not blank and not a -- comment.
function codeLines(sql) {
  const lines = sql.replace(/\r\n/g, '\n').split('\n');
  const isCode = (l) => !/^\s*(--.*)?$/.test(l);
  return { lines, first: lines.findIndex(isCode), last: lines.length - 1 - [...lines].reverse().findIndex(isCode) };
}

// A file wrapped in BEGIN; ... COMMIT; (e.g. a rollback) as a prelude: exactly its first statement line "BEGIN;" and its last
// statement line "COMMIT;" are removed; the rest must then be a valid prelude.
function preludeBody(sql) {
  const { lines, first, last } = codeLines(sql);
  if (first < 0 || !/^\s*BEGIN\s*;\s*$/i.test(lines[first])) throw new Error('a --prelude-body file must start with a line BEGIN;');
  if (last <= first || !/^\s*COMMIT\s*;\s*$/i.test(lines[last])) throw new Error('a --prelude-body file must end with a line COMMIT;');
  const body = [...lines.slice(0, first), `-- (BEGIN; removed: runs inside the test transaction)`, ...lines.slice(first + 1, last),
    `-- (COMMIT; removed)`, ...lines.slice(last + 1)].join('\n');
  checkPreludeFile(body);
  return body;
}

// The test file without its leading BEGIN; (the runner has already opened the transaction and run the preludes).
// checkTestFile has already made sure the first statement is BEGIN;.
function withoutLeadingBegin(sql) {
  const { lines, first } = codeLines(sql);
  if (first < 0 || !/^\s*BEGIN;/i.test(lines[first])) throw new Error('the test file must start with BEGIN;');
  lines[first] = lines[first].replace(/^\s*BEGIN;/i, '');
  return lines.join('\n');
}

module.exports = { checkTestFile, evaluate, parseArgs, checkPreludeFile, preludeBody, withoutLeadingBegin };
