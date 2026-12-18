// Two-session concurrency test of the seller_users functions and triggers on the STAGING database (S14 R2.1, Task 1 step 5;
// it is RUN in Task 6 step 2, once migration 20261218000000_seller_users.sql is on staging).
//
// One transaction in one connection cannot show two sessions racing on locks, so this script uses three connections:
//   A and B race (each runs BEGIN; <call>; COMMIT), C is the coordinator: it holds a pg_advisory_lock barrier that A and B both
//   wait on, watches pg_locks until both really wait, then releases it so both calls start together. C also does the setup,
//   the checks and the clean-up.
// Cases (each prints PASS or FAIL; exit code 1 if any FAIL or any test row is left behind):
//   1. two parallel invites for the 3rd seat of one seller          -> exactly one succeeds (the other: SELLER_USER_LIMIT)
//   2. a seller invite and an ESS role grant for one person, at once -> exactly one succeeds; the other is refused with
//      P0001 PERSON_HAS_ESS_ROLE or PERSON_IS_SELLER_USER (a deadlock or a timeout is a FAIL)
//   3. a revoked person is invited again                             -> succeeds (2 rows, 1 active)
//   4. a person who is active for another seller                     -> refused (PERSON_IS_SELLER_USER)
// THE CASES COMMIT: this script WRITES TO STAGING (test auth users, profiles, sellers, seller_users, app_role_grants). Every row
// it creates carries a marker (email r21ct-...@example.invalid, seller_code R21CT-...). The clean-up (before the run, for leftovers
// of earlier runs, and in the finally block) deletes the marked seller_users rows, role grants, staff rows and the marked users'
// auth.sessions, and sets the R21CT-* sellers SUSPENDED. No guard or trigger is ever bypassed or disabled (rulings R-3, R-26).
// DOCUMENTED LEFTOVERS (kept on staging on purpose, counts printed at the end):
//   * the R21CT-* sellers, SUSPENDED (a seller cannot be deleted: trg_sellers_guard; codes printed);
//   * the marked profiles and auth users. They are made straight in SQL with no password and no identity, so nobody can sign
//     in as them (the end check proves none has a password). They are not deleted because activity_logs is append-only
//     (trg_activity_logs_append_only) and activity_logs.actor_profile_id is ON DELETE RESTRICT: if any activity row ever
//     names one of them, a delete would fail and roll back the whole clean-up.
// This script never deletes from activity_logs, profiles or auth.users. Each run uses new emails (a new run id).
// Output never contains a password, token or URL. It never runs against live (staging-guard.cjs).
//
// Usage (from the PYS folder; needs the owner's OK to write to staging):
//   node server/scripts/seller-users-concurrency.staging.cjs --confirm-staging-writes
const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { checkStagingUrl } = require('./staging-guard.cjs');

const BARRIER_KEY = 2161811;           // arbitrary; only this script uses it
const EMAIL_MARKER = 'r21ct-';
const EMAIL_DOMAIN = '@example.invalid';
const SELLER_PREFIX = 'R21CT-';
const POLL_MS = 100;
const POLL_TIMEOUT_MS = 10000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errCode = (e) => ((e && e.message) || String(e)).split(':')[0].trim().slice(0, 60);

// ---------------------------------------------------------------------------------------------------------------------
// Staging-only guard (runs before anything else, also for --help style checks: it never opens a connection when it fails)
// ---------------------------------------------------------------------------------------------------------------------
function guard(url) {
  const check = checkStagingUrl(url);
  if (!check.ok) return { ok: false, text: `Refusing to run: not staging. STAGING_DATABASE_URL is missing or does not point at the staging project (${check.reason}).` };
  if (check.port === '6543') {
    return { ok: false, text: 'Refusing to run: STAGING_DATABASE_URL uses port 6543 (transaction-mode pooler); session locks and open transactions do not hold through it. Use the direct connection or the session pooler on port 5432.' };
  }
  return { ok: true };
}

async function connect(url, name) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false }, application_name: `r21ct-${name}`,
                         options: '-c statement_timeout=30s -c lock_timeout=20s -c idle_in_transaction_session_timeout=1min' });
  await c.connect();
  return c;
}

// ---------------------------------------------------------------------------------------------------------------------
// Test data: every row is marked; ids are returned so the cases never look anything up by name
// ---------------------------------------------------------------------------------------------------------------------
async function makePerson(C, run, label) {
  const id = crypto.randomUUID();
  const email = `${EMAIL_MARKER}${run}-${label}${EMAIL_DOMAIN}`;
  await C.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  await C.query('INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $2) ON CONFLICT (id) DO NOTHING', [id, email]);
  return id;
}
async function makeSeller(C, run, label) {
  const code = `${SELLER_PREFIX}${run}-${label}`.toUpperCase();
  const r = await C.query("INSERT INTO public.sellers (seller_code, legal_name, status) VALUES ($1, $2, 'ACTIVE') RETURNING id", [code, `R21 concurrency ${label}`]);
  return r.rows[0].id;
}
const addSql = 'SELECT public.add_seller_user($1, $2, $3, $4)';
async function addNow(C, seller, person, actor, role = 'MEMBER') { await C.query(addSql, [seller, person, role, actor]); }

const MINE = `(SELECT id FROM public.profiles WHERE email LIKE '${EMAIL_MARKER}%${EMAIL_DOMAIN}')`;
const MINE_USERS = `(SELECT id FROM auth.users WHERE email LIKE '${EMAIL_MARKER}%${EMAIL_DOMAIN}')`;
const MINE_SELLERS = `(SELECT id FROM public.sellers WHERE seller_code LIKE '${SELLER_PREFIX}%')`;

// Only what must be gone: every count must be 0.
async function countLeftovers(C) {
  const q = async (sql) => Number((await C.query(sql)).rows[0].n);
  return {
    grants: await q(`SELECT count(*) AS n FROM public.app_role_grants WHERE profile_id IN ${MINE}`),
    sellerUsers: await q(`SELECT count(*) AS n FROM public.seller_users WHERE profile_id IN ${MINE} OR seller_id IN ${MINE_SELLERS}`),
    staff: await q(`SELECT count(*) AS n FROM public.staff WHERE profile_id IN ${MINE}`),
    sessions: await q(`SELECT count(*) AS n FROM auth.sessions WHERE user_id IN ${MINE_USERS}`),
    activeSellers: await q(`SELECT count(*) AS n FROM public.sellers WHERE seller_code LIKE '${SELLER_PREFIX}%' AND status <> 'SUSPENDED'`),
    usersWithPassword: await q(`SELECT count(*) AS n FROM auth.users WHERE id IN ${MINE_USERS} AND coalesce(encrypted_password, '') <> ''`),
  };
}

// What is kept on purpose (documented leftovers, see the header): counts only.
async function countKept(C) {
  const q = async (sql) => Number((await C.query(sql)).rows[0].n);
  return {
    profiles: await q(`SELECT count(*) AS n FROM public.profiles WHERE id IN ${MINE}`),
    authUsers: await q(`SELECT count(*) AS n FROM auth.users WHERE id IN ${MINE_USERS}`),
  };
}

// Ends every marked test row that may go (this run's and any left by an earlier run). One transaction on C. Never deletes
// from activity_logs, profiles or auth.users and never touches a guard or trigger (see the header).
async function cleanup(C) {
  await C.query('BEGIN');
  try {
    await C.query(`DELETE FROM public.seller_users WHERE profile_id IN ${MINE} OR seller_id IN ${MINE_SELLERS}`);
    await C.query(`DELETE FROM public.app_role_grants WHERE profile_id IN ${MINE}`);
    await C.query(`DELETE FROM public.staff WHERE profile_id IN ${MINE}`);
    await C.query(`DELETE FROM auth.sessions WHERE user_id IN ${MINE_USERS}`);
    // Sellers cannot be deleted: ACTIVE -> SUSPENDED is an allowed change and ends the test sellers' use.
    await C.query(`UPDATE public.sellers SET status = 'SUSPENDED' WHERE seller_code LIKE '${SELLER_PREFIX}%' AND status <> 'SUSPENDED'`);
    await C.query('COMMIT');
  } catch (e) {
    await C.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

async function leftoverSellerCodes(C) {
  return (await C.query(`SELECT seller_code FROM public.sellers WHERE seller_code LIKE '${SELLER_PREFIX}%' ORDER BY seller_code`)).rows.map((r) => r.seller_code);
}

// ---------------------------------------------------------------------------------------------------------------------
// The race: A and B each run BEGIN; <statement>; COMMIT (ROLLBACK on error) after the barrier opens.
// ---------------------------------------------------------------------------------------------------------------------
async function race(C, A, B, stmtA, stmtB, timeoutMs = POLL_TIMEOUT_MS) {
  const pids = [];
  for (const S of [A, B]) pids.push(Number((await S.query('SELECT pg_backend_pid() AS p')).rows[0].p));
  await C.query('SELECT pg_advisory_lock($1)', [BARRIER_KEY]);
  let held = true;
  // Set when A and B could not be stopped: from then on the barrier must NEVER open (R-25 / N-1), or a racer could commit.
  let keepClosed = false;
  const release = async () => {
    if (held && !keepClosed) { held = false; await C.query('SELECT pg_advisory_unlock($1)', [BARRIER_KEY]); }
  };
  try {
    const run = (S, stmt) => (async () => {
      await S.query('BEGIN');
      try {
        await S.query('SELECT pg_advisory_xact_lock_shared($1)', [BARRIER_KEY]); // waits while C holds the barrier
        await S.query(stmt.sql, stmt.params);
        await S.query('COMMIT');
        return { ok: true };
      } catch (e) {
        await S.query('ROLLBACK').catch(() => {});
        return { ok: false, code: errCode(e), state: e.code };
      }
    })();
    const pA = run(A, stmtA);
    const pB = run(B, stmtB);
    // Both must really be waiting on the barrier before it opens (fail closed: no proof, no race).
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const n = Number((await C.query(
        "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = $1", [BARRIER_KEY])).rows[0].n);
      if (n === 2) break;
      if (Date.now() > deadline) {
        // No race: stop A and B while the barrier is still closed, so neither can commit while the clean-up runs.
        try {
          await stopBoth(C, pids, [pA, pB], timeoutMs);
        } catch (e) {
          // A failed stop keeps the barrier closed for good; the caller aborts the run without any clean-up.
          keepClosed = true;
          throw new BarrierHeldError();
        }
        throw new Error('A and B were not both waiting on the barrier: no race was started');
      }
      await sleep(POLL_MS);
    }
    await release();
    return await Promise.all([pA, pB]);
  } finally {
    await release().catch(() => {});
  }
}

/** A and B could not be stopped after a failed race. The barrier stays closed; the run must abort (exit 1) at once. */
class BarrierHeldError extends Error {
  constructor() {
    super('A and B could not be stopped after a failed race: the barrier stays closed');
    this.name = 'BarrierHeldError';
    this.barrierHeld = true;
  }
}

// Printed when a race could not be stopped. The process then exits at once: no clean-up runs and the barrier is never
// released by this script. When the process ends, its connections close; A and B can then never send COMMIT.
const MANUAL_CLEANUP_TEXT = [
  'ABORT  A and B could not be stopped after a failed race. The barrier was NOT released and no clean-up was run.',
  'Clean-up must be done by hand on STAGING:',
  "  1. SELECT pid, state, query FROM pg_stat_activity WHERE application_name LIKE 'r21ct-%';  (end any left with pg_terminate_backend(pid))",
  `  2. check for marked rows: emails ${EMAIL_MARKER}...${EMAIL_DOMAIN}, sellers ${SELLER_PREFIX}... (then run this script again: before it starts`,
  '     it removes the marked seller users, grants, staff rows and sessions, and suspends the test sellers).',
].join('\n');

/**
 * Cancels A and B (pg_cancel_backend) until both have ended their transaction with ROLLBACK. The barrier stays closed
 * meanwhile, so neither statement can run. Throws if they do not stop in time (the caller then aborts the run and the
 * barrier is never released).
 */
async function stopBoth(C, pids, promises, timeoutMs) {
  let done = false;
  const settled = Promise.allSettled(promises).then(() => { done = true; });
  const stop = Date.now() + timeoutMs;
  while (!done && Date.now() < stop) {
    await C.query('SELECT pg_cancel_backend(p) FROM unnest($1::int[]) AS p', [pids]);
    await Promise.race([settled, sleep(POLL_MS)]);
  }
  if (!done) throw new Error('A and B could not be stopped after a failed race: check staging by hand');
}

/**
 * The abort path (R-25): writes the text to stderr and exits 1 only once the text is flushed (on POSIX a piped stderr is
 * asynchronous, so a plain write followed by process.exit could cut it off). Fallback exit after 2 s if the write never
 * completes. It never returns: the caller's finally block (the clean-up) does not run, and the barrier is never released.
 */
async function abortWithText(text, stream = process.stderr, exit = process.exit, fallbackMs = 2000) {
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, fallbackMs);
    stream.write(`${text}\n`, () => { clearTimeout(timer); resolve(); });
  });
  exit(1);
  // Only reached if exit is a test stub: never let the caller go on to its clean-up.
  await new Promise(() => {});
}

const verdict = (name, pass, detail) => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
  return pass;
};
const describe = (rs) => rs.map((r, i) => `${'AB'[i]}=${r.ok ? 'ok' : r.code}`).join(' ');

async function main() {
  const url = process.env.STAGING_DATABASE_URL || '';
  const g = guard(url);
  if (!g.ok) { console.error(g.text); process.exit(1); }
  if (!process.argv.includes('--confirm-staging-writes')) {
    console.error('Refusing to run: this script writes to STAGING. Run it with --confirm-staging-writes after the owner has said OK.');
    process.exit(1);
  }

  const run = crypto.randomBytes(3).toString('hex');
  let A; let B; let C;
  let allPass = false;
  try {
    [A, B, C] = [await connect(url, 'A'), await connect(url, 'B'), await connect(url, 'C')];
    const pre = await C.query("SELECT to_regprocedure('public.add_seller_user(uuid, uuid, text, uuid)') AS f");
    if (!pre.rows[0].f) throw new Error('public.add_seller_user does not exist on staging: apply migration 20261218000000 first');
    await cleanup(C); // leftovers of an earlier crashed run

    const actor = await makePerson(C, run, 'actor');
    const results = [];

    // Case 1: two parallel invites for the 3rd seat
    {
      const seller = await makeSeller(C, run, 'c1');
      await addNow(C, seller, await makePerson(C, run, 'c1-u1'), actor, 'OWNER');
      await addNow(C, seller, await makePerson(C, run, 'c1-u2'), actor);
      const x = await makePerson(C, run, 'c1-x');
      const y = await makePerson(C, run, 'c1-y');
      const rs = await race(C, A, B, { sql: addSql, params: [seller, x, 'MEMBER', actor] }, { sql: addSql, params: [seller, y, 'MEMBER', actor] });
      const active = Number((await C.query('SELECT count(*) AS n FROM public.seller_users WHERE seller_id = $1 AND revoked_at IS NULL', [seller])).rows[0].n);
      const failed = rs.filter((r) => !r.ok);
      results.push(verdict('1 two parallel invites for the 3rd seat: exactly one succeeds',
        rs.filter((r) => r.ok).length === 1 && failed.length === 1 && failed[0].code === 'SELLER_USER_LIMIT' && active === 3, `${describe(rs)} active=${active}`));
    }

    // Case 2: seller invite and ESS role grant for one person at the same moment
    {
      const seller = await makeSeller(C, run, 'c2');
      const person = await makePerson(C, run, 'c2-p');
      const rs = await race(C, A, B, { sql: addSql, params: [seller, person, 'MEMBER', actor] },
        { sql: "INSERT INTO public.app_role_grants (profile_id, role, granted_by) VALUES ($1, 'ESS_STAFF', $2)", params: [person, actor] });
      const asUser = Number((await C.query('SELECT count(*) AS n FROM public.seller_users WHERE profile_id = $1 AND revoked_at IS NULL', [person])).rows[0].n);
      const asRole = Number((await C.query('SELECT count(*) AS n FROM public.app_role_grants WHERE profile_id = $1 AND revoked_at IS NULL', [person])).rows[0].n);
      // The loser must be refused by the role-separation rule itself (P0001), not by a deadlock or a timeout.
      const loser = rs.find((r) => !r.ok);
      const refusedForTheRule = Boolean(loser) && loser.state === 'P0001' && ['PERSON_HAS_ESS_ROLE', 'PERSON_IS_SELLER_USER'].includes(loser.code);
      results.push(verdict('2 seller invite and ESS role grant at once: exactly one succeeds, the other is refused with the reason',
        rs.filter((r) => r.ok).length === 1 && refusedForTheRule && asUser + asRole === 1,
        `${describe(rs)}${loser ? ` loser_state=${loser.state}` : ''} seller_user=${asUser} ess_role=${asRole}`));
    }

    // Case 3: re-invite after revoke
    {
      const seller = await makeSeller(C, run, 'c3');
      const person = await makePerson(C, run, 'c3-p');
      await addNow(C, seller, person, actor);
      await C.query('SELECT public.revoke_seller_user((SELECT id FROM public.seller_users WHERE profile_id = $1 AND revoked_at IS NULL), $2)', [person, actor]);
      let ok = true; let code = '';
      try { await addNow(C, seller, person, actor); } catch (e) { ok = false; code = errCode(e); }
      const all = Number((await C.query('SELECT count(*) AS n FROM public.seller_users WHERE profile_id = $1', [person])).rows[0].n);
      const active = Number((await C.query('SELECT count(*) AS n FROM public.seller_users WHERE profile_id = $1 AND revoked_at IS NULL', [person])).rows[0].n);
      results.push(verdict('3 a revoked person is invited again: succeeds', ok && all === 2 && active === 1, ok ? `rows=${all} active=${active}` : code));
    }

    // Case 4: a person active for another seller is refused
    {
      const s1 = await makeSeller(C, run, 'c4a');
      const s2 = await makeSeller(C, run, 'c4b');
      const person = await makePerson(C, run, 'c4-p');
      await addNow(C, s1, person, actor);
      let code = '';
      try { await addNow(C, s2, person, actor); } catch (e) { code = errCode(e); }
      results.push(verdict('4 a person active for another seller is refused', code === 'PERSON_IS_SELLER_USER', code || 'no error'));
    }

    allPass = results.every(Boolean);
  } catch (e) {
    if (e && e.barrierHeld) {
      // Never release the barrier and never clean up after a failed stop: abort now (the finally block does not run).
      await abortWithText(MANUAL_CLEANUP_TEXT);
    }
    console.error('ERROR', (e.message || String(e)).split('\n')[0].slice(0, 300));
  } finally {
    // Clean-up and proof that nothing is left, even after an error above.
    let clean = false;
    try {
      if (C) {
        await cleanup(C);
        const left = await countLeftovers(C);
        clean = Object.values(left).every((n) => n === 0);
        console.log(`clean-up: ${JSON.stringify(left)}`);
        console.log(`documented leftovers (SUSPENDED test sellers, cannot be deleted): ${(await leftoverSellerCodes(C)).join(', ') || 'none'}`);
        console.log(`documented leftovers (kept on purpose: password-less profiles and auth users): ${JSON.stringify(await countKept(C))}`);
        console.log(clean ? 'PASS  clean-up done: no seller user, grant, staff row or session left, no test user with a password, every test seller SUSPENDED'
          : 'FAIL  test rows left behind: check staging by hand');
      }
    } catch (e) {
      console.error('FAIL  clean-up failed:', (e.message || String(e)).split('\n')[0].slice(0, 300), '- run this script again to remove marked rows');
    }
    for (const c of [A, B, C]) if (c) await c.end().catch(() => {});
    process.exitCode = allPass && clean ? 0 : 1;
  }
}

if (require.main === module) {
  main();
}
module.exports = { guard, race, BarrierHeldError, MANUAL_CLEANUP_TEXT, abortWithText };
