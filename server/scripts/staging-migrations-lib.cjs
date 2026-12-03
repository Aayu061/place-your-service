// Pure file selection for apply-staging-migrations.cjs (no database), so it can be unit-tested.

// Parses the runner's arguments. Throws on anything ambiguous: --from given twice, without a value, or with a value
// that is another option.
function parseArgs(args) {
  const fromCount = args.filter((a) => a === '--from').length;
  if (fromCount > 1) throw new Error('--from given more than once');
  let from = null;
  if (fromCount === 1) {
    from = args[args.indexOf('--from') + 1];
    if (!from || from.startsWith('--')) throw new Error('--from needs a migration file name');
  }
  return { from, dryRun: args.includes('--dry-run') };
}

// files: the .sql names in supabase/migrations. With --from, the value must equal exactly one file name (no path, no
// partial name, no case difference); the selection starts at that file. Throws otherwise.
function selectFiles(files, from) {
  const sorted = [...files].filter((f) => f.endsWith('.sql')).sort();
  if (from === null || from === undefined) return sorted;
  const hits = sorted.filter((f) => f === from);
  if (hits.length === 0) throw new Error(`--from ${from}: no migration file has exactly this name`);
  if (hits.length > 1) throw new Error(`--from ${from}: matches ${hits.length} files`);
  return sorted.slice(sorted.indexOf(from));
}

module.exports = { parseArgs, selectFiles };
