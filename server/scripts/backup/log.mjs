// Structured JSON logs, one line per event. Only stage names, counts, sizes, durations and file names are logged:
// never connection strings, tokens, keys or row data. (GitHub Actions logs of a public repo are public.)

const SECRETISH = /(postgres(ql)?:\/\/\S+|AGE-SECRET-KEY-\S+|ya29\.\S+|1\/\/\S+|GOCSPX-\S+)/gi;

export function scrub(text) {
  return String(text).replace(SECRETISH, '[redacted]');
}

/** @param {(line: string) => void} [write] */
export function makeLogger(write = (line) => process.stdout.write(`${line}\n`)) {
  const events = [];
  const log = (stage, fields = {}) => {
    const clean = {};
    for (const [k, v] of Object.entries(fields)) clean[k] = typeof v === 'string' ? scrub(v) : v;
    const entry = { t: new Date().toISOString(), component: 'backup', stage, ...clean };
    events.push(entry);
    write(JSON.stringify(entry));
  };
  return { log, events };
}
