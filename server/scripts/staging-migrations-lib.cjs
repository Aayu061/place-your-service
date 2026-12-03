// Pure file selection for apply-staging-migrations.cjs (no database), so it can be unit-tested.

// Value of an option that may appear at most once. Throws if repeated, or if its value is missing or another option.
function optionValue(args, name, what) {
  const count = args.filter((a) => a === name).length;
  if (count > 1) throw new Error(`${name} given more than once`);
  if (count === 0) return null;
  const value = args[args.indexOf(name) + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs ${what}`);
  return value;
}

// Parses the runner's arguments. Throws on anything ambiguous.
//   --from <file.sql>     start at this exact migration file
//   --expect-count <n>    stop unless exactly n files are selected (e.g. 1: only the --from file, nothing after it)
function parseArgs(args) {
  const from = optionValue(args, '--from', 'a migration file name');
  const rawCount = optionValue(args, '--expect-count', 'a whole number');
  let expectCount = null;
  if (rawCount !== null) {
    if (!/^[1-9]\d*$/.test(rawCount)) throw new Error('--expect-count needs a whole number of at least 1');
    expectCount = Number(rawCount);
  }
  return { from, expectCount, dryRun: args.includes('--dry-run') };
}

// files: the .sql names in supabase/migrations. With --from, the value must equal exactly one file name (no path, no
// partial name, no case difference); the selection starts at that file. With expectCount, the selection must have
// exactly that many files, so later migrations can never be included silently. Throws otherwise.
function selectFiles(files, from, expectCount = null) {
  const sorted = [...files].filter((f) => f.endsWith('.sql')).sort();
  let selected = sorted;
  if (from !== null && from !== undefined) {
    const hits = sorted.filter((f) => f === from);
    if (hits.length === 0) throw new Error(`--from ${from}: no migration file has exactly this name`);
    if (hits.length > 1) throw new Error(`--from ${from}: matches ${hits.length} files`);
    selected = sorted.slice(sorted.indexOf(from));
  }
  if (expectCount !== null && expectCount !== undefined && selected.length !== expectCount) {
    throw new Error(`--expect-count ${expectCount}: the selection has ${selected.length} file(s): ${selected.join(', ')}`);
  }
  return selected;
}

module.exports = { parseArgs, selectFiles };
