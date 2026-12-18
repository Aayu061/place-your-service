import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';

// S14 R2.1 Task 6 Step 2b: the real-session staging script is RUN only on staging, by the controller. Here only its
// refusals are checked: no connection, no network (every refusal happens before anything is opened).
const SCRIPT = path.join(__dirname, '..', 'scripts', 'seller-sessions.staging.cjs');
const STAGING_REF = 'eqhnaarawjbnjikajfpz';
const LIVE_REF = 'jvccvdxfilzlncbgiplk';
const jwt = (claims: Record<string, unknown>) =>
  ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');

/** A full staging-looking environment. Nothing in it is a real secret; the script never gets past its guard here. */
const GOOD: Record<string, string> = {
  STAGING_DATABASE_URL: `postgresql://postgres:not-a-password@db.${STAGING_REF}.supabase.co:5432/postgres`,
  STAGING_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
  STAGING_SUPABASE_ANON_KEY: jwt({ ref: STAGING_REF, role: 'anon' }),
  STAGING_SUPABASE_SERVICE_ROLE_KEY: jwt({ ref: STAGING_REF, role: 'service_role' }),
  STAGING_ESS_KEY_ID: 'ess_web_test_key',
  STAGING_ESS_SECRET: 'not-a-secret-value',
  PYS_LOCAL_URL: 'http://localhost:5000',
};

const { guard } = createRequire(__filename)(SCRIPT);

function spawn(env: Record<string, string>, args: string[] = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 });
}

describe('seller-sessions staging script (refusals only, no network)', () => {
  it('a full staging environment with the confirm flag passes the guard (it is never run here)', () => {
    const g = guard(GOOD, ['--confirm-staging-writes']);
    expect(g.ok).toBe(true);
    expect(g.cfg.emailDomain).toBe('example.invalid');
  });

  it('refuses without --confirm-staging-writes, even with a staging environment (process exits 1, before any connection)', () => {
    expect(guard(GOOD, []).text).toMatch(/--confirm-staging-writes/);
    const r = spawn(GOOD);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--confirm-staging-writes');
    expect(r.stdout).toBe('');
  });

  it('refuses a database URL that is not staging, and never echoes it', () => {
    const r = spawn({ ...GOOD, STAGING_DATABASE_URL: 'postgres://x@live.example/postgres' }, ['--confirm-staging-writes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not staging');
    expect(r.stderr).not.toContain('live.example');
    expect(guard({ ...GOOD, STAGING_DATABASE_URL: '' }, ['--confirm-staging-writes']).ok).toBe(false);
  });

  it('refuses a Supabase URL that is not exactly the staging project', () => {
    for (const url of [`https://${LIVE_REF}.supabase.co`, 'https://example.supabase.co', `http://${STAGING_REF}.supabase.co`,
      `https://${STAGING_REF}.supabase.co.evil.example`, '']) {
      const g = guard({ ...GOOD, STAGING_SUPABASE_URL: url }, ['--confirm-staging-writes']);
      expect(g.ok).toBe(false);
      expect(g.text).toContain('not staging');
      if (url) expect(g.text).not.toContain(url);
    }
  });

  it('refuses keys of another project (or missing keys), and never echoes a key', () => {
    for (const name of ['STAGING_SUPABASE_ANON_KEY', 'STAGING_SUPABASE_SERVICE_ROLE_KEY']) {
      const live = jwt({ ref: LIVE_REF, role: 'service_role' });
      const g = guard({ ...GOOD, [name]: live }, ['--confirm-staging-writes']);
      expect(g.ok).toBe(false);
      expect(g.text).not.toContain(live);
      expect(guard({ ...GOOD, [name]: jwt({ role: 'anon' }) }, ['--confirm-staging-writes']).ok).toBe(false);
      expect(guard({ ...GOOD, [name]: '' }, ['--confirm-staging-writes']).ok).toBe(false);
    }
    const r = spawn({ ...GOOD, STAGING_SUPABASE_SERVICE_ROLE_KEY: jwt({ ref: LIVE_REF }) }, ['--confirm-staging-writes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not a key of the staging project');
  });

  it('refuses a PYS that is not local (Render or any remote host)', () => {
    for (const url of ['https://place-your-service-api-sg.onrender.com', 'http://10.0.0.5:5000', 'http://localhost', 'http://localhost:5000/api', '']) {
      const g = guard({ ...GOOD, PYS_LOCAL_URL: url }, ['--confirm-staging-writes']);
      expect(g.ok).toBe(false);
      expect(g.text).toMatch(/LOCAL PYS/);
    }
  });

  it('refuses without the ESS_WEB staging key', () => {
    expect(guard({ ...GOOD, STAGING_ESS_KEY_ID: '' }, ['--confirm-staging-writes']).ok).toBe(false);
    expect(guard({ ...GOOD, STAGING_ESS_SECRET: '' }, ['--confirm-staging-writes']).ok).toBe(false);
  });

  it('accepts only reserved test email domains', () => {
    expect(guard(GOOD, ['--confirm-staging-writes', '--email-domain', 'example.com']).ok).toBe(true);
    expect(guard(GOOD, ['--confirm-staging-writes', '--email-domain', 'r21.invalid']).ok).toBe(true);
    for (const d of ['gmail.com', 'example.co', '', 'a.invalid.com']) {
      expect(guard(GOOD, ['--confirm-staging-writes', '--email-domain', d]).ok).toBe(false);
    }
  });

  it('covers the eight cases and the session observation, never bypasses a guard, and prints no secret', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect(src).toContain(`verdict('(${n})`);
    expect(src).toContain('OBSERVATION  admin password update ends existing sessions');
    expect(src).not.toMatch(/DISABLE TRIGGER|session_replication_role/i);
    expect(src).not.toMatch(/DELETE FROM public\.sellers/);
    expect(src).toMatch(/SET status = 'SUSPENDED'/);
    expect(src).not.toMatch(/DISABLE\s+TRIGGER/i);
    // No console line prints a token, a link, a password or an email variable.
    const printing = src.split('\n').filter((l) => /console\.(log|error)/.test(l));
    for (const l of printing) {
      expect(l).not.toMatch(/\.access\b|\.refresh\b|setPasswordLink|P1\b|P2\b|adminPassword|sellerEmail|adminEmail|token_hash/);
    }
  });

  it('R-26: the clean-up never deletes from activity_logs (append-only), profiles or auth.users, and never disables a trigger', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/DELETE\s+FROM\s+(public\.)?activity_logs/i);
    expect(src).not.toMatch(/DELETE\s+FROM\s+(public\.)?profiles/i);
    expect(src).not.toMatch(/DELETE\s+FROM\s+auth\.users/i);
    expect(src).not.toMatch(/TRUNCATE/i);
    expect(src).not.toMatch(/DISABLE\s+TRIGGER|session_replication_role/i);
    // What it does instead: delete seller users, grants and sessions; ban the test users with a new unseen password.
    for (const t of ['public.seller_users', 'public.app_role_grants', 'auth.sessions']) {
      expect(src).toContain(`DELETE FROM ${t} WHERE`);
    }
    expect(src).toMatch(/updateUserById\(id, \{ ban_duration: '876000h', password: randomPassword\(\) \}\)/);
    // The exit-1 check counts only what must be gone (unbanned users, not kept profiles or activity rows).
    const left = src.slice(src.indexOf('async function countLeftovers'), src.indexOf('async function countKept'));
    for (const k of ['grants:', 'sellerUsers:', 'sessions:', 'activeSellers:', 'unbannedUsers:']) expect(left).toContain(k);
    expect(left).not.toMatch(/profiles:|activity_logs/);
    // The start-of-run clean-up uses the same function, so leftovers of earlier runs never block a re-run.
    expect(src).toMatch(/const earlier = await cleanup\(C, cfg\.emailDomain, auth\)/);
  });
});
