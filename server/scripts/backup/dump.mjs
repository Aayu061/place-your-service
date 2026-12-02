// pg_dump in two parts (custom format, compressed):
//   app       schema public + supabase_migrations: tables, data, functions, triggers, RLS policies, sequences
//   platform  DATA ONLY of auth.users, auth.identities, storage.buckets, storage.objects: the Supabase-managed
//             schemas are recreated by the platform, so only their rows are kept (restored into a Supabase project
//             after its auth/storage schemas exist). Storage FILES are not in any database dump.
// --no-owner keeps the archives portable. The app part KEEPS grants (no --no-acl): the staging restore drill
// (S04-RESTORE-DRILL-REPORT.md) showed that without them a restore loses every permission, and that a restore into a
// new Supabase project must reproduce exactly which tables anon/authenticated may use. The data-only platform part
// has no grants to keep (--no-acl). The connection string is passed via PGDATABASE-style env
// (never on the command line, which could appear in process listings or logs).
import { spawn } from 'node:child_process';

export class DumpError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DumpError';
  }
}

export const DUMP_PARTS = {
  app: ['--schema=public', '--schema=supabase_migrations'],
  platform: ['--data-only', '--table=auth.users', '--table=auth.identities', '--table=storage.buckets', '--table=storage.objects'],
};

export function dumpArgs(part, outFile) {
  const scope = DUMP_PARTS[part];
  if (!scope) throw new DumpError(`unknown dump part ${part}`);
  const acl = part === 'platform' ? ['--no-acl'] : [];
  return ['--format=custom', '--compress=6', '--no-owner', ...acl, '--no-password', `--file=${outFile}`, ...scope];
}

/** Runs pg_dump; resolves on exit 0, rejects with DumpError (stderr scrubbed to its first line, no secrets). */
export function runPgDump({ pgDump, databaseUrl, part, outFile, spawnImpl = spawn, timeoutMs = 20 * 60_000 }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // The connection goes in libpq's standard PG* variables, never on the command line.
      child = spawnImpl(pgDump, dumpArgs(part, outFile), {
        env: { ...minimalEnv(), ...pgEnv(databaseUrl), PGCONNECT_TIMEOUT: '20' },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(new DumpError(`pg_dump could not start: ${err instanceof Error ? err.message : 'error'}`));
      return;
    }
    let stderr = '';
    child.stderr?.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new DumpError(`pg_dump (${part}) timed out`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new DumpError(`pg_dump could not start: ${err.code ?? err.name}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const first = stderr.split('\n').find((l) => l.trim()) ?? '';
      reject(new DumpError(`pg_dump (${part}) failed with exit ${code}: ${first.replace(/postgres(ql)?:\/\/\S+/g, '[redacted]').slice(0, 200)}`));
    });
  });
}

/** pg_dump --version, e.g. "pg_dump (PostgreSQL) 17.2". */
export function pgDumpVersion({ pgDump, spawnImpl = spawn }) {
  return new Promise((resolve) => {
    let out = '';
    try {
      const c = spawnImpl(pgDump, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      c.stdout?.on('data', (d) => (out += d));
      c.on('error', () => resolve(null));
      c.on('close', () => resolve(out.trim() || null));
    } catch {
      resolve(null);
    }
  });
}

/** postgres://user:pass@host:port/db?sslmode=require -> PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE/PGSSLMODE. */
export function pgEnv(databaseUrl) {
  let u;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new DumpError('BACKUP_DATABASE_URL could not be read');
  }
  return {
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres',
    PGSSLMODE: u.searchParams.get('sslmode') || 'require',
  };
}

function minimalEnv() {
  const keep = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'PGSSLMODE'];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}
