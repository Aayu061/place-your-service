// Real-session test of the seller area on STAGING (S14 R2.1, Task 6 Step 2b). Proves with real GoTrue sessions that a
// reissue or a revoke ends a seller's browser sessions, and that a normal refresh keeps working.
//
// Set-up the controller does first (staging only, owner's OK):
//   * migration 20261218000000_seller_users.sql is applied on staging (Task 6 Step 2);
//   * a LOCAL PYS server runs against STAGING with SELLER_PORTAL_ENABLED=true (local only, never on Render) and
//     ESS_SITE_URL set (any origin: the link is never opened, only its token_hash is used).
// The script checks the local PYS is really on staging (it must find the test seller the script made on staging) and that
// the switch is on locally, BEFORE it writes anything through PYS.
//
// Cases (each prints PASS or FAIL; exit 1 on any FAIL, or if a test row is left behind):
//   (1) old access token after a reissue                          -> GET /seller/me 401
//   (2) old refresh token after a reissue                         -> Supabase refresh refused, and nothing it returns is
//                                                                    accepted by PYS
//   (3) a new sign-in after the reissue (with the password set through the new link) -> /me 200
//   (4) revoke, then refresh                                      -> refused, and /me with the old access token 401/403
//   (5) POST /seller/password from a pre-reissue session          -> 401
//   (6) a plain refresh of a current session keeps working        -> /me 200 (no false logout)
//   (7) after a reissue, sign-in with the pre-reissue password    -> refused (the reissue gave a new random password)
//   (8) POST /seller/password once the first password is set      -> 409
// Plus one OBSERVATION (not a pass/fail): whether GoTrue's admin password update (PYS POST /seller/password calls
// auth.admin.updateUserById) ends the person's existing sessions.
//
// THIS SCRIPT WRITES TO STAGING: a test ESS Admin (auth user, profile, ESS_ADMIN grant), a test seller, a test seller user
// (through the local PYS admin routes), their sessions and activity rows. Every row is marked (email r21ss-...@<reserved
// domain>, seller_code R21SS-...).
// CLEAN-UP (start of every run, for leftovers of earlier runs, and again at the end; ruling R-3 / R-26). No guard or trigger
// is ever bypassed or disabled. It:
//   * bans every marked auth user that is not banned yet (GoTrue admin API, ban_duration 876000h) and gives it a new random
//     password that is never printed or kept, so nobody can sign in as a test user again;
//   * deletes the marked seller_users rows, the marked app_role_grants rows and the marked users' auth.sessions (their
//     refresh tokens go with them);
//   * sets the R21SS-* sellers SUSPENDED (a seller cannot be deleted: trg_sellers_guard).
// DOCUMENTED LEFTOVERS (kept on staging on purpose, counts printed at the end):
//   * the R21SS-* sellers, SUSPENDED (codes printed);
//   * the marked profiles and auth users, banned and with an unknown password: activity_logs is append-only
//     (trg_activity_logs_append_only) and activity_logs.actor_profile_id is ON DELETE RESTRICT, so a person with activity
//     rows can never be removed;
//   * the activity_logs rows the run wrote (SELLER_USER_INVITED, SELLER_ACCESS_REISSUED, the revoke row, SELLER_PASSWORD_SET).
// This script never deletes from activity_logs, profiles or auth.users. Each run uses new emails (a new run id), so the
// kept profiles and users of earlier runs never get in the way of a re-run.
// NOTE: once this script has run, the activity_logs rows above hold seller_id, so the seller_users rollback on this
// database is refused (it would lose data). Run the rollback staging check (Step 2) BEFORE this script.
// Output never contains a password, token, link, token_hash or email: only HTTP statuses, error codes and ids.
// It never runs against live: every URL and key is checked before anything is opened.
//
// Environment (server/.env or the shell):
//   STAGING_DATABASE_URL               staging Postgres (staging-guard.cjs rules)
//   STAGING_SUPABASE_URL               exactly https://<staging ref>.supabase.co
//   STAGING_SUPABASE_ANON_KEY          staging anon / publishable key (sign-in, verify, refresh, as the browser does)
//   STAGING_SUPABASE_SERVICE_ROLE_KEY  staging service role / secret key (only to make the test ESS Admin)
//   STAGING_ESS_KEY_ID, STAGING_ESS_SECRET  the ESS_WEB integration key ON STAGING (signs the PYS requests, as ESS-web does)
//   PYS_LOCAL_URL                      the local PYS, http://localhost:<port> or http://127.0.0.1:<port>
//
// Usage (from the PYS folder; needs the owner's OK to write to staging):
//   node server/scripts/seller-sessions.staging.cjs --confirm-staging-writes [--email-domain example.invalid]
const crypto = require('crypto');
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch { /* dotenv is optional */ }
const { checkStagingUrl, STAGING_REF, LIVE_REF } = require('./staging-guard.cjs');

const EMAIL_MARKER = 'r21ss-';
const SELLER_PREFIX = 'R21SS-';
const DEFAULT_EMAIL_DOMAIN = 'example.invalid';
// Only reserved names (RFC 2606 / 6761): no real person can ever receive anything.
const EMAIL_DOMAIN_RE = /^(example\.(invalid|com|net|org)|[a-z0-9-]{1,40}\.invalid)$/;
const LOCAL_URL_RE = /^http:\/\/(localhost|127\.0\.0\.1):(\d{2,5})$/;
const NOT_STAGING = 'Refusing to run: not staging.';

// ---------------------------------------------------------------------------------------------------------------------
// Guard. Pure: no connection, no network. Refusal texts are fixed: they never contain a URL, key, host or user.
// ---------------------------------------------------------------------------------------------------------------------
function jwtRef(key) {
  const parts = String(key).split('.');
  if (parts.length !== 3) return null; // not a JWT (new-style sb_... keys carry no ref; the URL check names the project)
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof claims.ref === 'string' ? claims.ref : '';
  } catch {
    return '';
  }
}

function guard(env, argv) {
  const db = checkStagingUrl(env.STAGING_DATABASE_URL || '');
  if (!db.ok) return { ok: false, text: `${NOT_STAGING} STAGING_DATABASE_URL is missing or does not point at the staging project (${db.reason}).` };

  const supaUrl = String(env.STAGING_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  if (supaUrl.includes(LIVE_REF) || supaUrl !== `https://${STAGING_REF}.supabase.co`) {
    return { ok: false, text: `${NOT_STAGING} STAGING_SUPABASE_URL must be exactly the staging project URL.` };
  }
  for (const name of ['STAGING_SUPABASE_ANON_KEY', 'STAGING_SUPABASE_SERVICE_ROLE_KEY']) {
    const key = String(env[name] || '').trim();
    if (!key) return { ok: false, text: `${NOT_STAGING} ${name} is missing.` };
    const ref = jwtRef(key);
    if (key.includes(LIVE_REF) || (ref !== null && ref !== STAGING_REF)) {
      return { ok: false, text: `${NOT_STAGING} ${name} is not a key of the staging project.` };
    }
  }
  if (!String(env.STAGING_ESS_KEY_ID || '').trim() || !String(env.STAGING_ESS_SECRET || '').trim()) {
    return { ok: false, text: 'Refusing to run: STAGING_ESS_KEY_ID and STAGING_ESS_SECRET (the ESS_WEB key on staging) are required.' };
  }
  const local = String(env.PYS_LOCAL_URL || '').trim().replace(/\/+$/, '');
  if (!LOCAL_URL_RE.test(local)) {
    return { ok: false, text: 'Refusing to run: PYS_LOCAL_URL must be a LOCAL PYS (http://localhost:<port> or http://127.0.0.1:<port>), never Render.' };
  }

  let emailDomain = DEFAULT_EMAIL_DOMAIN;
  const i = argv.indexOf('--email-domain');
  if (i !== -1) {
    emailDomain = String(argv[i + 1] || '').toLowerCase();
    if (!EMAIL_DOMAIN_RE.test(emailDomain)) {
      return { ok: false, text: 'Refusing to run: --email-domain must be a reserved test domain (example.invalid, example.com, example.net, example.org or <name>.invalid).' };
    }
  }
  if (!argv.includes('--confirm-staging-writes')) {
    return { ok: false, text: 'Refusing to run: this script writes to STAGING. Run it with --confirm-staging-writes after the owner has said OK.' };
  }
  return {
    ok: true,
    cfg: {
      dbUrl: env.STAGING_DATABASE_URL,
      supaUrl,
      anonKey: String(env.STAGING_SUPABASE_ANON_KEY).trim(),
      serviceKey: String(env.STAGING_SUPABASE_SERVICE_ROLE_KEY).trim(),
      essKeyId: String(env.STAGING_ESS_KEY_ID).trim(),
      essSecret: String(env.STAGING_ESS_SECRET).trim(),
      pysUrl: local,
      emailDomain,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------
const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** A signed request to the local PYS, exactly as ESS-web signs it (utils/integrationSignature.ts). */
function makePys(cfg) {
  return async function pys(method, pathWithQuery, { token, body } = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const canonical = [timestamp, nonce, method.toUpperCase(), pathWithQuery, sha256Hex(raw)].join('\n');
    const headers = {
      'X-PYS-Key-Id': cfg.essKeyId,
      'X-PYS-Timestamp': timestamp,
      'X-PYS-Nonce': nonce,
      'X-PYS-Signature': crypto.createHmac('sha256', cfg.essSecret).update(canonical).digest('hex'),
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['X-PYS-Actor-Token'] = token;
    const res = await fetch(cfg.pysUrl + pathWithQuery, { method, headers, body: body === undefined ? undefined : raw });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, code: json && json.error ? String(json.error.code || '') : '', data: json && json.data };
  };
}

/** A fresh browser-like Supabase client (no stored session, no auto refresh): one per call, so no state is shared. */
function makeAuth(cfg) {
  const { createClient } = require('@supabase/supabase-js');
  const opts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
  const anon = () => createClient(cfg.supaUrl, cfg.anonKey, opts).auth;
  const admin = () => createClient(cfg.supaUrl, cfg.serviceKey, opts).auth.admin;
  const tokens = (r) => (r && !r.error && r.data && r.data.session
    ? { access: r.data.session.access_token, refresh: r.data.session.refresh_token } : null);
  const errOf = (r) => (r && r.error ? String(r.error.code || r.error.status || 'error') : '');
  return {
    admin,
    async signIn(email, password) { const r = await anon().signInWithPassword({ email, password }); return { s: tokens(r), err: errOf(r) }; },
    async verify(tokenHash) { const r = await anon().verifyOtp({ token_hash: tokenHash, type: 'recovery' }); return { s: tokens(r), err: errOf(r) }; },
    async refresh(refreshToken) { const r = await anon().refreshSession({ refresh_token: refreshToken }); return { s: tokens(r), err: errOf(r) }; },
  };
}

/** The session_id claim of an access token (read only: never printed). */
function sessionIdOf(accessToken) {
  try { return JSON.parse(Buffer.from(String(accessToken).split('.')[1], 'base64url').toString('utf8')).session_id || null; } catch { return null; }
}
/** The token_hash of a set-password link (never printed). */
function tokenHashOf(link) {
  try { return new URL(link).searchParams.get('token_hash'); } catch { return null; }
}
const randomPassword = () => `R21ss-${crypto.randomBytes(18).toString('base64url')}`;

async function connect(url) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false }, application_name: 'r21ss',
                         options: '-c statement_timeout=30s -c lock_timeout=20s' });
  await c.connect();
  return c;
}

function markers(domain) {
  const like = `${EMAIL_MARKER}%@${domain}`;
  const mine = `(SELECT id FROM public.profiles WHERE email LIKE '${like}')`;
  const sellers = `(SELECT id FROM public.sellers WHERE seller_code LIKE '${SELLER_PREFIX}%')`;
  return { like, mine, sellers };
}

// Ends every marked test identity (this run's and any left by an earlier run). Never deletes from activity_logs, profiles
// or auth.users and never touches a guard or trigger (see CLEAN-UP in the header). Returns the number of failed bans.
async function cleanup(C, domain, auth) {
  const { like, mine, sellers } = markers(domain);
  // 1. Ban first, so no new session can start while the sessions are deleted below.
  const toBan = (await C.query(
    `SELECT id FROM auth.users WHERE email LIKE '${like}' AND (banned_until IS NULL OR banned_until <= now())`)).rows.map((r) => r.id);
  let banFailures = 0;
  for (const id of toBan) {
    const r = await auth.admin().updateUserById(id, { ban_duration: '876000h', password: randomPassword() });
    if (r.error) banFailures += 1;
  }
  // 2. One transaction for the rows that may go.
  await C.query('BEGIN');
  try {
    await C.query(`DELETE FROM public.seller_users WHERE profile_id IN ${mine} OR seller_id IN ${sellers}`);
    await C.query(`DELETE FROM public.app_role_grants WHERE profile_id IN ${mine}`);
    await C.query(`DELETE FROM auth.sessions WHERE user_id IN (SELECT id FROM auth.users WHERE email LIKE '${like}')`);
    // Sellers cannot be deleted: ACTIVE -> SUSPENDED is an allowed change and ends the test sellers' use.
    await C.query(`UPDATE public.sellers SET status = 'SUSPENDED' WHERE seller_code LIKE '${SELLER_PREFIX}%' AND status <> 'SUSPENDED'`);
    await C.query('COMMIT');
  } catch (e) {
    await C.query('ROLLBACK').catch(() => {});
    throw e;
  }
  return banFailures;
}

// Only what must be gone: every count must be 0.
async function countLeftovers(C, domain) {
  const { like, mine, sellers } = markers(domain);
  const q = async (sql) => Number((await C.query(sql)).rows[0].n);
  return {
    grants: await q(`SELECT count(*) AS n FROM public.app_role_grants WHERE profile_id IN ${mine}`),
    sellerUsers: await q(`SELECT count(*) AS n FROM public.seller_users WHERE profile_id IN ${mine} OR seller_id IN ${sellers}`),
    sessions: await q(`SELECT count(*) AS n FROM auth.sessions WHERE user_id IN (SELECT id FROM auth.users WHERE email LIKE '${like}')`),
    activeSellers: await q(`SELECT count(*) AS n FROM public.sellers WHERE seller_code LIKE '${SELLER_PREFIX}%' AND status <> 'SUSPENDED'`),
    unbannedUsers: await q(`SELECT count(*) AS n FROM auth.users WHERE email LIKE '${like}' AND (banned_until IS NULL OR banned_until <= now())`),
  };
}

// What is kept on purpose (documented leftovers, see the header): counts only.
async function countKept(C, domain) {
  const { like, mine, sellers } = markers(domain);
  const q = async (sql) => Number((await C.query(sql)).rows[0].n);
  return {
    profiles: await q(`SELECT count(*) AS n FROM public.profiles WHERE email LIKE '${like}'`),
    bannedUsers: await q(`SELECT count(*) AS n FROM auth.users WHERE email LIKE '${like}' AND banned_until > now()`),
    activityRows: await q(`SELECT count(*) AS n FROM public.activity_logs WHERE seller_id IN ${sellers} OR actor_profile_id IN ${mine}`),
  };
}

const verdict = (name, pass, detail) => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
  return pass;
};
/** A step that must work for the run to go on. Throws a fixed text (status and code only). */
function must(what, ok, detail) {
  if (!ok) throw new Error(`step failed: ${what}${detail ? ` (${detail})` : ''}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------------
async function main() {
  const g = guard(process.env, process.argv.slice(2));
  if (!g.ok) { console.error(g.text); process.exit(1); }
  const cfg = g.cfg;
  const pys = makePys(cfg);
  const auth = makeAuth(cfg);
  const run = crypto.randomBytes(3).toString('hex');
  const email = (label) => `${EMAIL_MARKER}${run}-${label}@${cfg.emailDomain}`;
  const sessionRows = async (C, profileId, sessionId) => Number((await C.query(
    `SELECT count(*) AS n FROM auth.sessions WHERE user_id = $1${sessionId ? ' AND id = $2' : ''}`,
    sessionId ? [profileId, sessionId] : [profileId])).rows[0].n);

  let C;
  let allPass = false;
  try {
    C = await connect(cfg.dbUrl);
    const pre = await C.query("SELECT to_regprocedure('public.seller_session_check(uuid, uuid)') AS f");
    must('migration 20261218000000 is on staging (public.seller_session_check exists)', Boolean(pre.rows[0].f));
    const earlier = await cleanup(C, cfg.emailDomain, auth); // leftovers of earlier runs (kept rows are left alone)
    must('end the test identities of earlier runs (ban)', earlier === 0, `failed bans=${earlier}`);

    // --- Test ESS Admin (staging only, through the staging service key) and a test seller (direct, marked) ---
    const adminEmail = email('admin');
    const adminPassword = randomPassword();
    const made = await auth.admin().createUser({ email: adminEmail, password: adminPassword, email_confirm: true });
    must('create the test ESS Admin', !made.error && made.data && made.data.user, made.error ? String(made.error.code || made.error.status) : '');
    const adminId = made.data.user.id;
    await C.query('INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [adminId, 'R21 session test admin', adminEmail]);
    await C.query("INSERT INTO public.app_role_grants (profile_id, role, granted_by) VALUES ($1, 'ESS_ADMIN', $1)", [adminId]);
    const adminSignIn = await auth.signIn(adminEmail, adminPassword);
    must('sign in the test ESS Admin', Boolean(adminSignIn.s), adminSignIn.err);
    const adminToken = adminSignIn.s.access;

    const sellerCode = `${SELLER_PREFIX}${run}`.toUpperCase();
    const sellerId = (await C.query("INSERT INTO public.sellers (seller_code, legal_name, status) VALUES ($1, $2, 'ACTIVE') RETURNING id",
      [sellerCode, 'R21 session test seller'])).rows[0].id;

    // --- Pre-flight, read-only through PYS: the local PYS is on staging, and the seller switch is on locally ---
    const seen = await pys('GET', `/api/v1/ess/admin/sellers/${sellerId}`, { token: adminToken });
    must('the local PYS is on STAGING (it finds the test seller made on staging)', seen.status === 200, `status=${seen.status} ${seen.code}`);
    const sw = await pys('GET', '/api/v1/ess/seller/me', { token: adminToken });
    must('SELLER_PORTAL_ENABLED=true on the local PYS (an ESS Admin gets 403 from /seller/me, not 503)', sw.status === 403, `status=${sw.status} ${sw.code}`);

    const results = [];

    // --- Invite, first access, first password ---
    const sellerEmail = email('seller');
    const inv = await pys('POST', `/api/v1/ess/admin/sellers/${sellerId}/users`, { token: adminToken, body: { email: sellerEmail, fullName: 'R21 session test user', role: 'OWNER' } });
    must('invite the test seller user', inv.status === 201 && inv.data && inv.data.setPasswordLink, `status=${inv.status} ${inv.code}`);
    const userId = inv.data.user.id;
    const profileId = inv.data.user.profileId;
    const first = await auth.verify(tokenHashOf(inv.data.setPasswordLink));
    must('open the invite link (verifyOtp recovery)', Boolean(first.s), first.err);
    const P1 = randomPassword();
    const setP1 = await pys('POST', '/api/v1/ess/seller/password', { token: first.s.access, body: { password: P1 } });
    must('set the first password', setP1.status === 200, `status=${setP1.status} ${setP1.code}`);

    // OBSERVATION: does GoTrue's admin password update (inside POST /seller/password) end the existing session?
    {
      const sid = sessionIdOf(first.s.access);
      const left = sid ? await sessionRows(C, profileId, sid) : -1;
      const me = await pys('GET', '/api/v1/ess/seller/me', { token: first.s.access });
      const ref = await auth.refresh(first.s.refresh);
      const ended = left === 0;
      console.log(`OBSERVATION  admin password update ends existing sessions: ${ended ? 'YES' : 'NO'} `
        + `(session row after the update=${left}, /me with that session=${me.status}, its refresh=${ref.s ? 'ok' : `refused ${ref.err}`})`);
    }

    const s1 = await auth.signIn(sellerEmail, P1);
    must('sign in with the first password', Boolean(s1.s), s1.err);
    const me1 = await pys('GET', '/api/v1/ess/seller/me', { token: s1.s.access });
    must('/me with the new session', me1.status === 200 && me1.data && me1.data.mustChangePassword === false, `status=${me1.status} ${me1.code}`);

    // (6) a plain refresh of a current session keeps working
    let cur = s1.s;
    {
      const r = await auth.refresh(cur.refresh);
      const me = r.s ? await pys('GET', '/api/v1/ess/seller/me', { token: r.s.access }) : { status: 0, code: '' };
      results.push(verdict('(6) a plain refresh of a current session keeps working: /me 200', Boolean(r.s) && me.status === 200,
        r.s ? `/me=${me.status}` : `refresh refused ${r.err}`));
      if (r.s) cur = r.s;
    }

    // (8) POST /seller/password once the first password is set -> 409
    {
      const r = await pys('POST', '/api/v1/ess/seller/password', { token: cur.access, body: { password: randomPassword() } });
      results.push(verdict('(8) POST /seller/password after the first password is set: 409', r.status === 409 && r.code === 'PASSWORD_ALREADY_SET', `status=${r.status} ${r.code}`));
    }

    // --- Reissue ---
    const re = await pys('POST', `/api/v1/ess/admin/sellers/${sellerId}/users/${userId}/reissue`, { token: adminToken });
    must('reissue access', re.status === 200 && re.data && re.data.setPasswordLink, `status=${re.status} ${re.code}`);
    console.log(`info  sessions of the seller user right after the reissue: ${await sessionRows(C, profileId)}`);

    // (1) old access token after a reissue -> 401
    {
      const r = await pys('GET', '/api/v1/ess/seller/me', { token: cur.access });
      results.push(verdict('(1) old access token after a reissue: /me 401', r.status === 401, `status=${r.status} ${r.code}`));
    }
    // (5) POST /seller/password from a pre-reissue session -> 401
    {
      const r = await pys('POST', '/api/v1/ess/seller/password', { token: cur.access, body: { password: randomPassword() } });
      results.push(verdict('(5) POST /seller/password from a pre-reissue session: 401', r.status === 401, `status=${r.status} ${r.code}`));
    }
    // (2) old refresh token after a reissue -> refused, and nothing it returns is accepted by PYS
    {
      const r = await auth.refresh(cur.refresh);
      const me = r.s ? await pys('GET', '/api/v1/ess/seller/me', { token: r.s.access }) : null;
      results.push(verdict('(2) old refresh token after a reissue: refused, nothing accepted by PYS', !r.s && (!me || me.status !== 200),
        r.s ? `refresh NOT refused; /me with its token=${me.status}` : `refresh refused ${r.err}`));
    }
    // (7) the pre-reissue password is refused
    {
      const r = await auth.signIn(sellerEmail, P1);
      results.push(verdict('(7) sign-in with the pre-reissue password after a reissue: refused', !r.s, r.s ? 'signed in' : `refused ${r.err}`));
    }
    // (3) a new sign-in after the reissue, with the password set through the new link -> /me 200
    let s3 = null;
    {
      const v = await auth.verify(tokenHashOf(re.data.setPasswordLink));
      const P2 = randomPassword();
      const set = v.s ? await pys('POST', '/api/v1/ess/seller/password', { token: v.s.access, body: { password: P2 } }) : { status: 0, code: '' };
      const si = set.status === 200 ? await auth.signIn(sellerEmail, P2) : { s: null, err: 'not tried' };
      const me = si.s ? await pys('GET', '/api/v1/ess/seller/me', { token: si.s.access }) : { status: 0, code: '' };
      s3 = si.s;
      results.push(verdict('(3) a new sign-in after the reissue (new link, new password): /me 200', me.status === 200,
        `link=${v.s ? 'ok' : `refused ${v.err}`} password=${set.status} signin=${si.s ? 'ok' : si.err} /me=${me.status}`));
    }

    // --- Revoke ---
    const rv = await pys('DELETE', `/api/v1/ess/admin/sellers/${sellerId}/users/${userId}`, { token: adminToken });
    must('revoke the seller user', rv.status === 200, `status=${rv.status} ${rv.code}`);
    // (4) revoke, then refresh -> refused, and /me with the old access token -> 401/403
    {
      if (!s3) {
        results.push(verdict('(4) after a revoke: refresh refused and /me 401/403', false, 'no session from case (3)'));
      } else {
        const r = await auth.refresh(s3.refresh);
        const me = await pys('GET', '/api/v1/ess/seller/me', { token: s3.access });
        const meNew = r.s ? await pys('GET', '/api/v1/ess/seller/me', { token: r.s.access }) : null;
        results.push(verdict('(4) after a revoke: refresh refused and /me with the old access token 401/403',
          !r.s && [401, 403].includes(me.status) && (!meNew || meNew.status !== 200),
          `refresh=${r.s ? 'NOT refused' : `refused ${r.err}`} /me=${me.status}`));
      }
    }

    allPass = results.length === 8 && results.every(Boolean);
    console.log(`cases: ${results.filter(Boolean).length}/8 PASS`);
  } catch (e) {
    console.error('ERROR', (e.message || String(e)).split('\n')[0].slice(0, 300));
  } finally {
    let clean = false;
    try {
      if (C) {
        const banFailures = await cleanup(C, cfg.emailDomain, auth);
        const left = await countLeftovers(C, cfg.emailDomain);
        clean = banFailures === 0 && Object.values(left).every((n) => n === 0);
        console.log(`clean-up (all must be 0): ${JSON.stringify({ ...left, banFailures })}`);
        const codes = (await C.query(`SELECT seller_code FROM public.sellers WHERE seller_code LIKE '${SELLER_PREFIX}%' ORDER BY seller_code`)).rows.map((r) => r.seller_code);
        console.log(`documented leftovers (SUSPENDED test sellers, cannot be deleted): ${codes.join(', ') || 'none'}`);
        console.log(`documented leftovers (kept on purpose: profiles, banned auth users, append-only activity rows): ${JSON.stringify(await countKept(C, cfg.emailDomain))}`);
        console.log(clean ? 'PASS  clean-up done: no grant, seller user or session left, every test user banned, every test seller SUSPENDED'
          : 'FAIL  test rows left behind: check staging by hand');
      }
    } catch (e) {
      console.error('FAIL  clean-up failed:', (e.message || String(e)).split('\n')[0].slice(0, 300), '- run this script again: it ends the marked test identities before it starts');
    }
    if (C) await C.end().catch(() => {});
    process.exitCode = allPass && clean ? 0 : 1;
  }
}

if (require.main === module) {
  main();
}
module.exports = { guard, jwtRef, EMAIL_DOMAIN_RE, makePys, makeAuth, tokenHashOf, connect };
