import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';

// S14 R2.1 Task 1: static checks on the seller_users migration and its rollback (the behaviour is checked by
// supabase/tests/seller_users.staging.sql on staging).
const ROOT = path.join(__dirname, '..', '..');
const MIGRATION = path.join(ROOT, 'supabase', 'migrations', '20261218000000_seller_users.sql');
const ROLLBACK = path.join(ROOT, 'supabase', 'rollback', '20261218_seller_users_rollback.sql');
const STAGING_TEST = path.join(ROOT, 'supabase', 'tests', 'seller_users.staging.sql');
const read = (f: string) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n'); // the checkout may use CRLF
/** The SQL without -- comment lines (so a word in a comment cannot satisfy or break a check). */
const code = (sql: string) => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');

const FUNCTIONS: Record<string, string> = {
  add_seller_user: 'uuid, uuid, text, uuid',
  revoke_seller_user: 'uuid, uuid',
  reissue_seller_access: 'uuid, uuid, timestamptz',
  seller_session_check: 'uuid, uuid',
  mark_seller_password_changed: 'uuid',
};

/** One CREATE OR REPLACE FUNCTION public.<name>( ... up to its closing $function$; */
function fnText(sql: string, name: string): string {
  const m = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\n\\$function\\$;`));
  if (!m) throw new Error(`${name} not found`);
  return m[0];
}

describe('seller_users migration (static)', () => {
  const sql = read(MIGRATION);
  const sqlCode = code(sql);

  it('has no transaction control (the runner and the live paste file wrap it)', () => {
    const topLevel = sqlCode.replace(/\$function\$[\s\S]*?\$function\$/g, ' '); // function bodies end with END;
    expect(topLevel).not.toMatch(/(^|;)\s*(BEGIN|COMMIT|ROLLBACK|END|SAVEPOINT)\b/im);
  });

  it('creates seller_users with RLS on and the stated indexes', () => {
    expect(sqlCode).toMatch(/CREATE TABLE IF NOT EXISTS public\.seller_users/);
    expect(sqlCode).toMatch(/ALTER TABLE public\.seller_users ENABLE ROW LEVEL SECURITY/);
    expect(sqlCode).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_seller_users_active_profile\s+ON public\.seller_users \(profile_id\) WHERE revoked_at IS NULL/);
    expect(sqlCode).toMatch(/ON public\.seller_users \(seller_id\) WHERE revoked_at IS NULL/);
    expect(sqlCode).not.toMatch(/CREATE POLICY/);
  });

  it('gives the API read access only', () => {
    expect(sqlCode).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.seller_users FROM service_role');
    expect(sqlCode).toContain('GRANT SELECT ON TABLE public.seller_users TO service_role');
    expect(sqlCode).toMatch(/REVOKE ALL ON TABLE public\.seller_users FROM PUBLIC, anon, authenticated/);
    expect(sqlCode).not.toMatch(/GRANT[^;]*\bON TABLE public\.seller_users TO[^;]*\b(anon|authenticated|PUBLIC)\b/i);
  });

  for (const [name, args] of Object.entries(FUNCTIONS)) {
    it(`${name} is SECURITY DEFINER, has an empty search_path, and is granted to service_role only`, () => {
      const fn = fnText(sql, name);
      expect(fn).toMatch(/SECURITY DEFINER/);
      expect(fn).toMatch(/SET search_path = ''/);
      expect(sqlCode).toContain(`REVOKE EXECUTE ON FUNCTION public.${name}(${args}) FROM PUBLIC, anon, authenticated;`);
      expect(sqlCode).toContain(`GRANT EXECUTE ON FUNCTION public.${name}(${args}) TO service_role;`);
    });
  }

  it('sets postgres as the owner of the five functions explicitly', () => {
    for (const [name, args] of Object.entries(FUNCTIONS)) {
      expect(sqlCode, name).toContain(`ALTER FUNCTION public.${name}(${args}) OWNER TO postgres;`);
    }
  });

  it('states the READ COMMITTED assumption of the role-separation lock', () => {
    expect(sql).toMatch(/assumes READ COMMITTED/);
  });

  it('has no dynamic SQL', () => {
    expect(sqlCode).not.toMatch(/EXECUTE\s+format\(/i);
    expect(sqlCode).not.toMatch(/\bEXECUTE\s+('|\$)/i);
  });

  it('add_seller_user locks the seller, then the person, then writes with the session setting', () => {
    const fn = fnText(sql, 'add_seller_user');
    const seller = fn.indexOf('FOR UPDATE');
    const person = fn.indexOf("pg_advisory_xact_lock(hashtextextended('role-membership:'");
    const setting = fn.indexOf("SET LOCAL marketplace.via_add_seller_user = 'on'");
    expect(seller).toBeGreaterThan(0);
    expect(person).toBeGreaterThan(seller);
    expect(setting).toBeGreaterThan(person);
    for (const c of ['SELLER_NOT_ACTIVE', 'SELLER_USER_LIMIT', 'PERSON_IS_STAFF', 'PERSON_HAS_ESS_ROLE', 'PERSON_IS_SELLER_USER', 'INVALID_ROLE', 'UNKNOWN_ACTOR']) {
      expect(fn, c).toContain(c);
    }
  });

  it('revoke and reissue end the person\'s auth sessions in the same transaction', () => {
    for (const name of ['revoke_seller_user', 'reissue_seller_access']) {
      const fn = fnText(sql, name);
      expect(fn, name).toMatch(/DELETE FROM auth\.sessions WHERE user_id = /);
      // The stamp is clock_timestamp() in an UPDATE after the DELETE, never now() (the transaction start).
      const del = fn.indexOf('DELETE FROM auth.sessions');
      const stamp = fn.search(/sessions_valid_after\s*=\s*clock_timestamp\(\)/);
      expect(stamp, name).toBeGreaterThan(del);
      expect(fn, name).not.toMatch(/sessions_valid_after\s*=\s*now\(\)/);
    }
    expect(fnText(sql, 'reissue_seller_access')).toMatch(/INVALID_EXPIRY[\s\S]*22023/);
  });

  it('seller_session_check is read-only (STABLE, no writes)', () => {
    const fn = fnText(sql, 'seller_session_check');
    expect(fn).toMatch(/\bSTABLE\b/);
    expect(fn).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
  });

  it('refuses a direct insert and guards staff and app_role_grants with the same advisory lock', () => {
    expect(sqlCode).toContain('USE_ADD_SELLER_USER');
    expect(sqlCode).toMatch(/CREATE TRIGGER trg_seller_users_insert_guard\s+BEFORE INSERT ON public\.seller_users/);
    expect(sqlCode).toMatch(/CREATE TRIGGER trg_staff_not_seller_user\s+BEFORE INSERT OR UPDATE ON public\.staff/);
    expect(sqlCode).toMatch(/CREATE TRIGGER trg_app_role_grants_not_seller_user\s+BEFORE INSERT OR UPDATE ON public\.app_role_grants/);
    for (const name of ['staff_not_seller_user_guard', 'app_role_grants_not_seller_user_guard']) {
      const m = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(\\)[\\s\\S]*?\\n\\$function\\$;`));
      expect(m, name).not.toBeNull();
      expect(m![0], name).toMatch(/SECURITY INVOKER/);
      expect(m![0], name).toMatch(/SET search_path = ''/);
      expect(m![0], name).toContain("pg_advisory_xact_lock(hashtextextended('role-membership:'");
      expect(m![0], name).toContain('PERSON_IS_SELLER_USER');
    }
  });

  it('adds the audit columns and the seller:access scope (idempotent)', () => {
    expect(sqlCode).toMatch(/ALTER TABLE public\.activity_logs ADD COLUMN IF NOT EXISTS actor_kind text\s+CHECK \(actor_kind IN \('PYS_STAFF', 'ESS_STAFF', 'SELLER', 'SYSTEM'\)\)/);
    expect(sqlCode).toMatch(/ALTER TABLE public\.activity_logs ADD COLUMN IF NOT EXISTS seller_id uuid REFERENCES public\.sellers\(id\)/);
    expect(sqlCode).toMatch(/array_append\(scopes, 'seller:access'\)[\s\S]*client_code = 'ESS_WEB' AND NOT \('seller:access' = ANY \(scopes\)\)/);
  });
});

describe('seller_users rollback (static)', () => {
  const mig = code(read(MIGRATION));
  const rb = read(ROLLBACK);
  const rbCode = code(rb);

  it('is one transaction with a guard that refuses when seller_users has rows', () => {
    expect(rbCode).toMatch(/^\s*BEGIN;/m);
    expect(rbCode).toMatch(/COMMIT;\s*$/);
    expect(rbCode).toMatch(/SELECT count\(\*\) INTO n FROM public\.seller_users/);
    expect(rbCode).toMatch(/rollback refused/);
  });

  it('drops exactly what the migration creates', () => {
    const created = (re: RegExp) => [...mig.matchAll(re)].map((m) => m[1]).sort();
    const dropped = (re: RegExp) => [...rbCode.matchAll(re)].map((m) => m[1]).sort();
    expect(dropped(/DROP FUNCTION IF EXISTS public\.(\w+)\(/g)).toEqual(
      created(/CREATE OR REPLACE FUNCTION public\.(\w+)\(/g));
    expect(dropped(/DROP TRIGGER IF EXISTS (\w+) ON/g)).toEqual(created(/CREATE TRIGGER (\w+)\s/g));
    expect(dropped(/DROP TABLE IF EXISTS public\.(\w+)/g)).toEqual(created(/CREATE TABLE IF NOT EXISTS public\.(\w+)/g));
    expect(dropped(/DROP COLUMN IF EXISTS (\w+)/g)).toEqual(created(/ADD COLUMN IF NOT EXISTS (\w+)/g));
  });

  it('removes seller:access from ESS_WEB and the history row', () => {
    expect(rbCode).toMatch(/array_remove\(scopes, 'seller:access'\)/);
    expect(rbCode).toMatch(/DELETE FROM supabase_migrations\.schema_migrations WHERE version = '20261218000000'/);
  });
});

describe('seller_users staging test (static)', () => {
  const t = read(STAGING_TEST);
  it('declares 30 rows R21DB-01 .. R21DB-30, each once, and rolls everything back', () => {
    expect(t).toMatch(/^-- expect-rows: 30$/m);
    const ids = [...t.matchAll(/^SELECT 'R21DB-(\d\d) /gm)].map((m) => m[1]);
    expect(ids).toEqual(Array.from({ length: 30 }, (_, i) => String(i + 1).padStart(2, '0')));
    expect(code(t)).not.toMatch(/\bCOMMIT\b/i);
    expect(code(t).trim()).toMatch(/^BEGIN;/);
    expect(code(t).trim()).toMatch(/ROLLBACK;$/);
  });
});

describe('seller-users concurrency script (static, no database)', () => {
  const SCRIPT = path.join(ROOT, 'server', 'scripts', 'seller-users-concurrency.staging.cjs');
  it('refuses a URL that is not the staging project, before any connection', () => {
    const r = spawnSync(process.execPath, [SCRIPT], {
      env: { ...process.env, STAGING_DATABASE_URL: 'postgres://x@live.example/postgres' }, encoding: 'utf8', timeout: 20000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not staging');
    expect(r.stderr).not.toContain('live.example'); // the URL is never echoed
  });
  it('never bypasses a guard: no trigger is disabled, sellers are suspended not deleted', () => {
    const src = read(SCRIPT);
    expect(src).not.toMatch(/DISABLE TRIGGER|session_replication_role/i);
    expect(src).not.toMatch(/DELETE FROM public\.sellers/);
    expect(src).toMatch(/SET status = 'SUSPENDED'/);
  });
  it('R-26: never deletes from activity_logs (append-only), profiles or auth.users; never disables a trigger', () => {
    const src = read(SCRIPT);
    expect(src).not.toMatch(/DELETE\s+FROM\s+(public\.)?activity_logs/i);
    expect(src).not.toMatch(/DELETE\s+FROM\s+(public\.)?profiles/i);
    expect(src).not.toMatch(/DELETE\s+FROM\s+auth\.users/i);
    expect(src).not.toMatch(/TRUNCATE/i);
    expect(src).not.toMatch(/DISABLE\s+TRIGGER|session_replication_role/i);
    // What must be gone is deleted and counted; the end check also proves no kept test user has a password.
    for (const t of ['public.seller_users', 'public.app_role_grants', 'public.staff', 'auth.sessions']) {
      expect(src).toContain(`DELETE FROM ${t} WHERE`);
    }
    expect(src).toMatch(/usersWithPassword/);
  });
  it('refuses to write to staging without the confirm flag', () => {
    const src = read(SCRIPT);
    expect(src).toContain('--confirm-staging-writes');
    expect(src).toMatch(/checkStagingUrl/);
  });

  it('case 2 passes only when the loser is refused by the rule itself (P0001 with the reason), not by a deadlock or timeout', () => {
    const src = read(SCRIPT);
    expect(src).toMatch(/loser\.state === 'P0001'/);
    expect(src).toMatch(/\['PERSON_HAS_ESS_ROLE', 'PERSON_IS_SELLER_USER'\]\.includes\(loser\.code\)/);
  });

  it('a race whose barrier times out stops A and B before the barrier opens: nothing of theirs runs or commits', async () => {
    const { race } = createRequire(__filename)(SCRIPT);
    const log: string[] = [];
    // A and B wait on the barrier until C cancels them; the fake pg_locks never shows both waiting (so the race times out).
    const waiting: Array<(e: Error) => void> = [];
    const racer = (name: string, pid: number) => ({
      query: async (sql: string) => {
        log.push(`${name}: ${sql.split('(')[0].trim()}`);
        if (sql.startsWith('SELECT pg_backend_pid')) return { rows: [{ p: pid }] };
        if (sql.startsWith('SELECT pg_advisory_xact_lock_shared')) {
          return new Promise((_res, rej) => waiting.push(rej));
        }
        return { rows: [] };
      },
    });
    const C = {
      query: async (sql: string, params?: unknown[]) => {
        log.push(`C: ${sql.split('(')[0].trim()}`);
        if (sql.includes('FROM pg_locks')) return { rows: [{ n: 1 }] };
        if (sql.includes('pg_cancel_backend')) {
          expect(params).toEqual([[11, 22]]);
          waiting.splice(0).forEach((rej) => rej(Object.assign(new Error('canceling statement due to user request'), { code: '57014' })));
        }
        return { rows: [] };
      },
    };
    await expect(race(C, racer('A', 11), racer('B', 22), { sql: 'INSERT A', params: [] }, { sql: 'INSERT B', params: [] }, 300))
      .rejects.toThrow('no race was started');
    expect(log).not.toContain('A: INSERT A');
    expect(log).not.toContain('B: INSERT B');
    expect(log.filter((l) => l.endsWith('COMMIT'))).toEqual([]);
    expect(log).toContain('A: ROLLBACK');
    expect(log).toContain('B: ROLLBACK');
    // The barrier opens only after both were cancelled.
    expect(log.indexOf('C: SELECT pg_advisory_unlock')).toBeGreaterThan(log.indexOf('B: ROLLBACK'));
    expect(log.indexOf('C: SELECT pg_advisory_unlock')).toBeGreaterThan(log.indexOf('A: ROLLBACK'));
  });

  it('R-25: if A and B cannot be stopped, the barrier is NEVER released and the run aborts (exit 1, clean-up by hand)', async () => {
    const { race, BarrierHeldError, MANUAL_CLEANUP_TEXT } = createRequire(__filename)(SCRIPT);
    const log: string[] = [];
    // A and B wait on the barrier and ignore every cancel (they never settle).
    const racer = (name: string, pid: number) => ({
      query: async (sql: string) => {
        log.push(`${name}: ${sql.split('(')[0].trim()}`);
        if (sql.startsWith('SELECT pg_backend_pid')) return { rows: [{ p: pid }] };
        if (sql.startsWith('SELECT pg_advisory_xact_lock_shared')) return new Promise(() => {});
        return { rows: [] };
      },
    });
    const C = {
      query: async (sql: string) => {
        log.push(`C: ${sql.split('(')[0].trim()}`);
        if (sql.includes('FROM pg_locks')) return { rows: [{ n: 1 }] };
        return { rows: [] };
      },
    };
    const err = await race(C, racer('A', 11), racer('B', 22), { sql: 'INSERT A', params: [] }, { sql: 'INSERT B', params: [] }, 300)
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BarrierHeldError);
    expect((err as { barrierHeld: boolean }).barrierHeld).toBe(true);
    expect(log).toContain('C: SELECT pg_cancel_backend');
    expect(log).not.toContain('C: SELECT pg_advisory_unlock'); // the barrier stays closed
    expect(log).not.toContain('A: INSERT A');
    expect(log).not.toContain('B: INSERT B');
    expect(MANUAL_CLEANUP_TEXT).toMatch(/clean-up must be done by hand/i);
    // main() aborts with exit 1 on this error, after the text is flushed: no clean-up, so the finally block is skipped.
    const src = read(SCRIPT);
    expect(src).toMatch(/if \(e && e\.barrierHeld\) \{[\s\S]{0,200}await abortWithText\(MANUAL_CLEANUP_TEXT\);\s*\}/);
  });

  it('the abort text is fully written before the process exits, and the caller never goes on to its clean-up', async () => {
    const { abortWithText, MANUAL_CLEANUP_TEXT } = createRequire(__filename)(SCRIPT);
    const events: string[] = [];
    let written = '';
    // A slow stream (like a POSIX pipe): the write completes later, through its callback.
    const stream = { write: (chunk: string, cb: () => void) => { setTimeout(() => { written += chunk; events.push('flushed'); cb(); }, 50); return false; } };
    const exit = (code: number) => { events.push(`exit ${code}`); };
    let resumed = false;
    void abortWithText(MANUAL_CLEANUP_TEXT, stream, exit, 5000).then(() => { resumed = true; });
    await new Promise((r) => setTimeout(r, 200));
    expect(events).toEqual(['flushed', 'exit 1']);
    expect(written).toBe(`${MANUAL_CLEANUP_TEXT}\n`);
    expect(resumed).toBe(false); // never returns, so the caller's finally (clean-up) never runs
  });

  it('the abort still exits if the write never completes (fallback timer)', async () => {
    const { abortWithText } = createRequire(__filename)(SCRIPT);
    const events: string[] = [];
    const stream = { write: () => false }; // the callback never fires
    void abortWithText('text', stream, (code: number) => events.push(`exit ${code}`), 30);
    await new Promise((r) => setTimeout(r, 150));
    expect(events).toEqual(['exit 1']);
  });
});

describe('seller_users rollback staging check (static, no database)', () => {
  const RB_TEST = path.join(ROOT, 'supabase', 'tests', 'seller_users_rollback.staging.sql');
  const RB_SNAPSHOT = path.join(ROOT, 'supabase', 'tests', 'seller_users_rollback.snapshot.sql');
  const lib = createRequire(__filename)(path.join(ROOT, 'server', 'scripts', 'staging-sql-test-lib.cjs'));

  it('the runner accepts the files exactly as the documented command passes them (7 rows, always rolled back)', () => {
    expect(lib.checkTestFile(read(RB_TEST))).toEqual({ expectedRows: 7 });
    expect(() => lib.checkPreludeFile(read(RB_SNAPSHOT))).not.toThrow();
    expect(() => lib.preludeBody(read(ROLLBACK))).not.toThrow();
    expect(lib.parseArgs(['--prelude', RB_SNAPSHOT, '--prelude-body', ROLLBACK, RB_TEST])).toEqual({
      preludes: [{ file: RB_SNAPSHOT, body: false }, { file: ROLLBACK, body: true }], testFile: RB_TEST,
    });
    const src = read(RB_TEST);
    expect(src).toContain('--prelude supabase/tests/seller_users_rollback.snapshot.sql');
    expect(src).toContain('--prelude-body supabase/rollback/20261218_seller_users_rollback.sql');
  });

  it('has the six rollback-check rows plus the snapshot precondition, each a PASS/FAIL row', () => {
    const src = code(read(RB_TEST));
    for (const n of ['00', '01', '02', '03', '04', '05', '06']) expect(src).toMatch(new RegExp(`INSERT INTO r SELECT 'SUR-${n} `));
    expect(src.match(/THEN 'PASS' ELSE 'FAIL' END;/g)).toHaveLength(7);
    for (const name of ['add_seller_user', 'revoke_seller_user', 'reissue_seller_access', 'seller_session_check', 'mark_seller_password_changed',
      'seller_users_insert_guard', 'staff_not_seller_user_guard', 'app_role_grants_not_seller_user_guard',
      'trg_staff_not_seller_user', 'trg_app_role_grants_not_seller_user', 'trg_seller_users_insert_guard',
      "'seller:access'", "'schema_migrations 20261218000000'", "'_staging_applied_migrations 20261218000000_seller_users.sql'"]) {
      expect(src).toContain(name);
    }
  });
});
