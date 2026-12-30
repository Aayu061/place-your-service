// S14 R2.5 Task 6: the seller security run (F10) on STAGING, through a LOCAL PYS and a LOCAL ESS-web, with real sign-ins.
// Started by PYS-ESS-docs/plans/r2-5-staging/run.mjs (RUN-ORDER.md there), which starts both servers and sets everything below.
//
// Cases: F10-03 (every public table and view, storage), F10-06 (sign-in limits), the invite link, sessions on two devices,
// suspension, two sellers on every seller route with an id, and a few F10-01, -02, -04, -05 calls on the real stack.
// F9-08 and the keyboard walk are in r2-5-staging/browser.mjs, which uses the world and the clean-up of this file.
// Function rights: supabase/tests/seller_privileges.staging.sql (from the catalogue; no unknown function is ever called).
//
// THIS SCRIPT WRITES TO STAGING. Every row of a run carries its id <run> (6 hex characters): emails r25te-<run>-...@example.com,
// people and customers "R25TE <run> ...", sellers R25TE-<RUN>-..., products and idempotency keys r25te-<run>-..., phones
// 90000 001xx. Sign-in counter rows hold only a hash: they are found again by computing the exact keys. The run id is written
// to R25_RUNS_FILE before the first row. Every UPDATE and DELETE is in sqlFor() and limited to one run. No guard or trigger of
// the database is bypassed. What must stay (append-only) is counted and printed, not touched.
// Output holds only PASS / FAIL, statuses, codes and counts: never a password, token, link, email or address.
//
// Environment: STAGING_DATABASE_URL, STAGING_SUPABASE_URL, STAGING_SUPABASE_ANON_KEY, STAGING_SUPABASE_SERVICE_ROLE_KEY,
//   STAGING_ESS_KEY_ID, STAGING_ESS_SECRET, PYS_LOCAL_URL (as seller-sessions.staging.cjs), WEB_LOCAL_URL (the local ESS-web),
//   R25_BOX_KEY (the INTEGRATION_SECRET_KEY of the local PYS), R25_RUNS_FILE, R25_CHECKS_FILE (one line per password check
//   that left for Supabase, written by the run's preload; it holds times only; beside it, in *.tokens, the SHA-256 of the run's tokens).
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const base = require('./seller-sessions.staging.cjs'); // the reviewed guard, sign-in helper, link reader and connection

const BUCKET = 'ess-product-photos';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const SECRET = Symbol('the secret key');
const LOCAL_WEB = /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/;
const PHONE = (n) => `90000001${String(n).padStart(2, '0')}`;
const password = () => `R25te-${crypto.randomBytes(18).toString('base64url')}`;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ------------------------------------------------------------------------------------------------ guard (no connection)
function guard(env, argv) {
  const web = String(env.WEB_LOCAL_URL || '').trim();
  if (!LOCAL_WEB.test(web)) return { ok: false, text: 'Refusing to run: WEB_LOCAL_URL must be a LOCAL ESS-web: http, this PC, a port, nothing after it.' };
  for (const name of ['R25_BOX_KEY', 'R25_RUNS_FILE', 'R25_CHECKS_FILE']) {
    if (!String(env[name] || '').trim()) return { ok: false, text: `Refusing to run: ${name} is missing (start it with run.mjs).` };
  }
  const g = base.guard(env, [...argv, '--email-domain', 'example.com']);
  if (!g.ok) return g;
  return { ok: true, cfg: { ...g.cfg, webUrl: web, boxKey: env.R25_BOX_KEY, runsFile: env.R25_RUNS_FILE, checksFile: env.R25_CHECKS_FILE } };
}

// ------------------------------------------------------------------------------------------------ every statement that writes
function sqlFor(run) {
  if (!/^[0-9a-f]{6}$/.test(String(run))) throw new Error('REFUSED: not a run id');
  const mail = `r25te-${run}-%@example.com`; const name = `R25TE ${run} %`; const code = `R25TE-${run.toUpperCase()}-%`;
  const PEOPLE = `(SELECT id FROM public.profiles WHERE email LIKE '${mail}')`;
  const USERS = `(SELECT id FROM auth.users WHERE email LIKE '${mail}')`;
  const SELLERS = `(SELECT id FROM public.sellers WHERE seller_code LIKE '${code}' AND NOT is_first_party)`;
  const INTAKES = `(SELECT id FROM public.web_intakes WHERE contact_email LIKE '${mail}' AND contact_name LIKE '${name}')`;
  const CUSTOMERS = `(SELECT id FROM public.customers WHERE email LIKE '${mail}' AND name LIKE '${name}' AND notes LIKE 'Created from website request %')`;
  const FILES = `(name LIKE 'sellers/${code}' OR name LIKE 'r25te-${run}-%')`;
  const EVENTS = "(aggregate_id = ANY($1::uuid[]) OR payload->>'intakeId' = ANY($1::text[]) OR payload->>'serviceRequestId' = ANY($1::text[]))";
  return {
    emails: `SELECT email FROM auth.users WHERE id IN ${USERS}`,
    toBan: `SELECT id FROM auth.users WHERE id IN ${USERS} AND (banned_until IS NULL OR banned_until <= now())`,
    files: `SELECT bucket_id, name FROM storage.objects WHERE ${FILES}`,
    markedIds: `SELECT
      coalesce((SELECT array_agg(id::text) FROM public.web_intakes WHERE id IN ${INTAKES}), '{}') intakes,
      coalesce((SELECT array_agg(id::text) FROM public.web_intake_items WHERE intake_id IN ${INTAKES}), '{}') lines,
      coalesce((SELECT array_agg(id::text) FROM public.service_requests WHERE customer_id IN ${CUSTOMERS}), '{}') requests,
      coalesce((SELECT array_agg(id::text) FROM public.customer_sites WHERE customer_id IN ${CUSTOMERS}), '{}') sites`,
    // ---- the clean-up, in this order
    suspendSellers: `UPDATE public.sellers SET status = 'SUSPENDED' WHERE id IN ${SELLERS} AND status = 'ACTIVE'`, // first: it writes a message itself
    delMessages: `DELETE FROM public.seller_notifications WHERE seller_id IN ${SELLERS}`,
    delRequestsOfSellers: `DELETE FROM public.seller_change_requests WHERE seller_id IN ${SELLERS}`,
    delAttempts: `DELETE FROM public.email_delivery_attempts WHERE delivery_id IN (SELECT id FROM public.email_deliveries WHERE recipient_email LIKE '${mail}')`,
    delDeliveries: `DELETE FROM public.email_deliveries WHERE recipient_email LIKE '${mail}'`,
    delEvents: `DELETE FROM public.outbound_events WHERE ${EVENTS}`,
    delIntakes: `DELETE FROM public.web_intakes WHERE id = ANY($1::uuid[]) AND id IN ${INTAKES}`, // the lines go with them
    delServiceRequests: `DELETE FROM public.service_requests WHERE id = ANY($1::uuid[]) AND customer_id IN ${CUSTOMERS}`,
    delSites: `DELETE FROM public.customer_sites WHERE id = ANY($1::uuid[]) AND customer_id IN ${CUSTOMERS}`,
    delCustomers: `DELETE FROM public.customers WHERE id IN ${CUSTOMERS}`,
    delIdempotency: `DELETE FROM public.idempotency_records WHERE idempotency_key LIKE 'r25te-${run}-%'`,
    delSellerUsers: `DELETE FROM public.seller_users WHERE seller_id IN ${SELLERS}`,
    delGrants: `DELETE FROM public.app_role_grants WHERE profile_id IN ${PEOPLE}`,
    delStaff: `DELETE FROM public.staff WHERE profile_id IN ${PEOPLE}`,
    delSessions: `DELETE FROM auth.sessions WHERE user_id IN ${USERS}`,
    delOpenRevisions: `DELETE FROM public.ess_product_revisions WHERE seller_id IN ${SELLERS} AND status IN ('DRAFT', 'SUBMITTED')`,
    delProducts: `DELETE FROM public.ess_products WHERE seller_id IN ${SELLERS}`,
    delCounters: 'DELETE FROM public.customer_portal_visitor_limits WHERE key_hash = ANY($1::text[])',
    moveCounters: 'UPDATE public.customer_portal_visitor_limits SET window_started_at = now() - make_interval(mins => $2::int) WHERE key_hash = ANY($1::text[])',
    left: `SELECT
      (SELECT count(*)::int FROM public.seller_notifications WHERE seller_id IN ${SELLERS}) messages,
      (SELECT count(*)::int FROM public.seller_change_requests WHERE seller_id IN ${SELLERS}) "changeRequests",
      (SELECT count(*)::int FROM public.web_intakes WHERE contact_email LIKE '${mail}') intakes,
      (SELECT count(*)::int FROM public.web_intake_items WHERE seller_id IN ${SELLERS}) lines,
      (SELECT count(*)::int FROM public.outbound_events WHERE ${EVENTS}) events,
      (SELECT count(*)::int FROM public.service_requests WHERE id = ANY($1::uuid[])) "serviceRequests",
      (SELECT count(*)::int FROM public.customer_sites WHERE id = ANY($1::uuid[])) sites,
      (SELECT count(*)::int FROM public.customers WHERE email LIKE '${mail}') customers,
      (SELECT count(*)::int FROM public.email_deliveries WHERE recipient_email LIKE '${mail}') "emailDeliveries",
      (SELECT count(*)::int FROM public.idempotency_records WHERE idempotency_key LIKE 'r25te-${run}-%') idempotency,
      (SELECT count(*)::int FROM public.ess_products WHERE seller_id IN ${SELLERS}) products,
      (SELECT count(*)::int FROM public.ess_product_revisions WHERE seller_id IN ${SELLERS} AND status IN ('DRAFT', 'SUBMITTED')) "openRevisions",
      (SELECT count(*)::int FROM storage.objects WHERE ${FILES}) files,
      (SELECT count(*)::int FROM public.seller_users WHERE seller_id IN ${SELLERS} OR profile_id IN ${PEOPLE}) "sellerUsers",
      (SELECT count(*)::int FROM public.app_role_grants WHERE profile_id IN ${PEOPLE}) grants,
      (SELECT count(*)::int FROM public.staff WHERE profile_id IN ${PEOPLE}) "staffRows",
      (SELECT count(*)::int FROM auth.sessions WHERE user_id IN ${USERS}) sessions,
      (SELECT count(*)::int FROM public.customer_portal_visitor_limits WHERE key_hash = ANY($2::text[])) counters,
      (SELECT count(*)::int FROM public.sellers WHERE id IN ${SELLERS} AND status <> 'SUSPENDED') "notSuspendedSellers",
      (SELECT count(*)::int FROM auth.users WHERE id IN ${USERS} AND (banned_until IS NULL OR banned_until <= now())) "unbannedUsers"`,
    kept: `SELECT (SELECT count(*)::int FROM public.sellers WHERE id IN ${SELLERS}) "suspendedSellers", (SELECT count(*)::int FROM public.profiles WHERE id IN ${PEOPLE}) profiles,
      (SELECT count(*)::int FROM auth.users WHERE id IN ${USERS}) "bannedUsers", (SELECT count(*)::int FROM public.ess_product_revisions WHERE seller_id IN ${SELLERS}) "finishedRevisions",
      (SELECT count(*)::int FROM public.activity_logs WHERE actor_profile_id IN ${PEOPLE} OR seller_id IN ${SELLERS}) "activityRows"`,
    // ---- the made-up people, sellers and products
    phoneClash: `SELECT count(*)::int n FROM public.customers WHERE phone_normalized LIKE '90000001%' AND id NOT IN ${CUSTOMERS}`,
    putProfile: 'INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET full_name = $2',
    putStaff: "INSERT INTO public.staff (profile_id, role) VALUES ($1, 'STAFF')",
    putGrant: "INSERT INTO public.app_role_grants (profile_id, role, granted_by) VALUES ($1, 'ESS_ADMIN', $1)",
    putSeller: `INSERT INTO public.sellers (seller_code, legal_name, address, phone, email, gstin, grievance_officer_name, grievance_officer_phone, return_policy, agreement_accepted_on, verification, verified_at, status)
      VALUES ($1, $2, 'R25TE 1 Made-up Road, Testville', '9000000199', $4, $3, 'R25TE Officer', '9000000198', 'R25TE test policy', CURRENT_DATE - 1, '{"note":"R25TE test"}'::jsonb, now(), 'ACTIVE') RETURNING id`,
    putProduct: 'INSERT INTO public.ess_products (id, name, seller_id, is_published, price, stock, in_stock) VALUES ($1, $2, $3, true, 40000, 5, true)',
    // ---- reads used by the cases
    counter: 'SELECT hits FROM public.customer_portal_visitor_limits WHERE key_hash = $1',
    intakeByNumber: `SELECT id FROM public.web_intakes WHERE intake_number = $1 AND contact_email LIKE '${mail}'`,
    linesOf: 'SELECT id, seller_id, line_status, seller_notified_at, quote_total::text quote_total FROM public.web_intake_items WHERE intake_id = $1 ORDER BY line_no',
    deliveries: `SELECT entity_type, status, transport FROM public.email_deliveries WHERE entity_id = $1 AND recipient_email LIKE '${mail}'`,
    stateOf: `SELECT (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM public.ess_products p WHERE seller_id = $1) products, (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.ess_product_revisions r WHERE seller_id = $1) revisions,
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.web_intake_items l WHERE seller_id = $1) lines, (SELECT jsonb_agg(to_jsonb(n) ORDER BY n.id) FROM public.seller_notifications n WHERE seller_id = $1) messages`,
    relations: `SELECT c.relname, c.relkind::text kind,
      (has_table_privilege('anon', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege('anon', c.oid, 'INSERT, UPDATE')
        OR has_table_privilege('authenticated', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege('authenticated', c.oid, 'INSERT, UPDATE')) writable,
      (SELECT jsonb_agg(jsonb_build_object('name', a.attname, 'notnull', a.attnotnull, 'made', a.attgenerated <> '' OR a.attidentity <> '') ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) cols
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 1`,
  };
} // end of sqlFor

// ------------------------------------------------------------------------------------------------ sign-in counters: exact keys
/** Six made-up visitor addresses of one run, in the documentation range (never routed), each its own /64 = its own connection. */
const visitorsOf = (run) => [1, 2, 3, 4, 5, 6].map((n) => `2001:db8:${run.slice(0, 4)}:${run.slice(4)}0${n}::1`);
/** The part of an address that both servers count: IPv4 as it is, IPv6 as its /64. */
function network(ip) {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); if (v4) return v4[1];
  if (!net.isIPv6(ip)) return null;
  const [head, tail] = ip.split('::'); const left = head ? head.split(':') : []; const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
/** ESS-web salts the address with its signing secret (lib/client-ip.ts); PYS /auth/login does not (auth.service.ts). */
const webPrint = (ip, essSecret) => sha256(`${network(ip)}${essSecret}`);
const pysPrint = (ip) => sha256(network(ip));
const fingerprints = (run, essSecret) => ({ web: visitorsOf(run).map((ip) => webPrint(ip, essSecret)), pys: visitorsOf(run).map(pysPrint) });
/** signInLimits.service.ts counterKey. */
function counterKey(boxKey, counter, value) {
  const key = crypto.createHmac('sha256', boxKey).update('ess-sign-in-v1').digest();
  return crypto.createHmac('sha256', key).update(`signin:${counter}:${value}`).digest('hex');
}
/** Every counter key a run can have written: its emails (also the ones without an account) × its visitors and this PC itself. */
function counterKeys(cfg, run, emails) {
  const f = fingerprints(run, cfg.essSecret); const here = ['::1', '127.0.0.1'];
  const visitors = [...f.web, ...f.pys, ...here.map((ip) => webPrint(ip, cfg.essSecret)), ...here.map(pysPrint), 'unknown'];
  const mails = [...new Set([...emails, ...['nobody', 'nobody2'].map((l) => mailOf(run, l))].map((e) => e.trim().toLowerCase()))];
  const k = (c, v) => counterKey(cfg.boxKey, c, v);
  return [...mails.map((e) => k('email', e)), ...visitors.map((v) => k('visitor', v)), ...visitors.flatMap((v) => mails.map((e) => k('visitor-email', `${v}:${e}`)))];
}
const mailOf = (run, label) => `r25te-${run}-${label}@example.com`;
const keysOfRun = async (C, cfg, run) => counterKeys(cfg, run, (await C.query(sqlFor(run).emails)).rows.map((r) => r.email));

// ------------------------------------------------------------------------------------------------ clean-up
const notZero = (left) => Object.entries(left).filter(([, n]) => n !== 0).map(([k, n]) => `${k}=${n}`).join(' ');
const allIds = (m) => [...m.intakes, ...m.lines, ...m.requests, ...m.sites];

/** What one run still has. Every count must be 0 after a clean-up. */
async function leftOf(C, cfg, run, ids = null) {
  const Q = sqlFor(run); const list = ids ?? allIds((await C.query(Q.markedIds)).rows[0]);
  return (await C.query(Q.left, [list, await keysOfRun(C, cfg, run)])).rows[0];
}

async function cleanup(C, cfg, auth, run) {
  const Q = sqlFor(run); let banFailures = 0;
  for (const { id } of (await C.query(Q.toBan)).rows) if ((await auth.admin().updateUserById(id, { ban_duration: '876000h', password: password() })).error) banFailures += 1;
  const buckets = {}; for (const f of (await C.query(Q.files)).rows) (buckets[f.bucket_id] ??= []).push(f.name);
  for (const [bucket, prefixes] of Object.entries(buckets)) {
    await fetch(`${cfg.supaUrl}/storage/v1/object/${bucket}`, { method: 'DELETE', headers: { apikey: cfg.serviceKey, authorization: `Bearer ${cfg.serviceKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes }) });
  }
  const keys = await keysOfRun(C, cfg, run); let ids = null;
  await C.query('BEGIN');
  try {
    ids = (await C.query(Q.markedIds)).rows[0];
    for (const q of ['suspendSellers', 'delMessages', 'delRequestsOfSellers', 'delAttempts', 'delDeliveries']) await C.query(Q[q]);
    await C.query(Q.delEvents, [[...ids.intakes, ...ids.lines, ...ids.requests]]);
    await C.query(Q.delIntakes, [ids.intakes]);
    await C.query(Q.delServiceRequests, [ids.requests]);
    await C.query(Q.delSites, [ids.sites]);
    for (const q of ['delCustomers', 'delIdempotency', 'delSellerUsers', 'delGrants', 'delStaff', 'delSessions', 'delOpenRevisions', 'delProducts']) await C.query(Q[q]);
    await C.query(Q.delCounters, [keys]);
    await C.query('COMMIT');
  } catch (e) { await C.query('ROLLBACK').catch(() => {}); throw e; }
  return { left: { ...(await leftOf(C, cfg, run, allIds(ids))), banFailures }, kept: (await C.query(Q.kept)).rows[0] };
}

// ------------------------------------------------------------------------------------------------ output
const LEAKS = [['email', /[\w.+-]+@[\w-]+\.[\w.-]+/], ['token', /\bey[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/], ['link', /token_hash=(?!<blanked>)/], ['key', /\bsb_(secret|publishable)_[\w-]{8,}/],
  ['password', /\bR25te-[\w-]{8,}/], ['phone', /\b90000001\d\d\b/]];
/** Every IPv4 and IPv6 address in a text (a time, a version or an id is none). */
function addressesIn(text) {
  const v4 = (text.match(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\.?\d)/g) ?? []).filter((a) => net.isIPv4(a));
  const v6 = (text.match(/(?<![\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi) ?? []).map((a) => (a.endsWith('::') ? a : a.replace(/:$/, ''))).filter((a) => /[0-9a-f]/i.test(a) && net.isIPv6(a));
  return [...v4, ...v6];
}
/** A field that is there to hold an address, whatever is in it. */
const IP_FIELD = /(?<![\w-])(ip|ip_?addr(ess)?|(client|remote|visitor)_?(ip|address))["']?\s*[:=]/i;
/** The kinds of private text found in a server's output (never the text itself). */
const leaks = (text) => [...LEAKS.filter(([, re]) => re.test(text)).map(([kind]) => kind), ...(IP_FIELD.test(text) || addressesIn(text).length ? ['address'] : [])];
const hide = (t) => { let s = String(t).split('\n')[0]; for (const a of addressesIn(s)) s = s.split(a).join('<address>');
  return s.replace(/[\w.+-]+@[\w.-]+/g, '<email>').replace(/\b(sb_|ey)[\w.-]{8,}/g, '<key>').replace(/\b[0-9a-f]{40,}\b/g, '<hash>').replace(/2001:db8[0-9a-f:]*/gi, '<address>').replace(/\b\d{10}\b/g, '<phone>').slice(0, 220); };

// The real tokens of a run (links, sessions), so that the servers' output can be searched for exactly these. Only their SHA-256 is written, beside
// R25_CHECKS_FILE in the folder that the suite deletes. Of a session token only the last part counts: the text is cut at every other sign than A-z 0-9 _ -.
const tokenPrint = (t) => sha256(String(t).split('.').pop());
const remember = (...tokens) => { if (process.env.R25_CHECKS_FILE) fs.appendFileSync(`${process.env.R25_CHECKS_FILE}.tokens`, tokens.filter(Boolean).map((t) => `${tokenPrint(t)}\n`).join('')); };
const remembered = (checksFile) => new Set((fs.existsSync(`${checksFile}.tokens`) ? fs.readFileSync(`${checksFile}.tokens`, 'utf8') : '').split(/\r?\n/).filter(Boolean));
const remembering = (auth) => ({ ...auth, ...Object.fromEntries(['signIn', 'verify', 'refresh'].map((k) => [k, async (...a) => { const r = await auth[k](...a); if (r.s) remember(r.s.access, r.s.refresh); return r; }])) });

/** Looks through everything one server printed. Left out: only the lines in which "next dev" says where it listens. In a request line of "next dev" only the
 *  value of token_hash is blanked (it prints every address it serves; the real website does not), and the rest of that line is looked at like any other. */
function scanOutput(text, { web = false, known = new Set(), secrets = [] } = {}) {
  const out = { lines: 0, start: 0, requests: 0, blanked: 0, blankedReal: 0, imageServer: 0, found: [], blocked: [] };
  for (let line of text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const stop = /^BLOCKED-CONNECTION ?(.*)$/.exec(line); if (stop) { out.blocked.push(stop[1]); continue; }
    if (web && /^\s*- (Local|Network):\s+http:\/\/\S+\s*$/.test(line)) { out.start += 1; continue; }
    if (web && /^\s*(GET|POST|HEAD) \/\S* \d{3} in /.test(line)) { out.requests += 1; line = line.replace(/(token_hash=)([^&\s]+)/g, (_, k, v) => { out.blanked += 1; if (known.has(tokenPrint(v))) out.blankedReal += 1; return `${k}<blanked>`; }); }
    // the address of staging's own picture server (a server, no visitor): next dev prints it when this PC's name service gives a special one
    if (web) line = line.replace(/(upstream image https:\/\/eqhnaarawjbnjikajfpz\.supabase\.co\/\S+ hostname resolved to private IP) \[[^\]]*\]/, (_, k) => { out.imageServer += 1; return `${k} [<server>]`; });
    out.lines += 1; const kinds = leaks(line); if (secrets.some((x) => x && line.includes(x)) && !kinds.includes('key')) kinds.push('key');
    if ((line.match(/[\w-]+/g) ?? []).some((w) => known.has(sha256(w)))) kinds.push('real token');
    if (kinds.length) out.found.push({ kinds, line });
  }
  return out;
}
/** The first bad line may be shown only when "hide" can blank all that was found in it; a key, password, link or token is told by its kind alone. */
const firstToShow = (found) => (found.length && found.every((f) => f.kinds.every((k) => ['address', 'email', 'phone'].includes(k))) ? hide(found[0].line) : '');
let failed = 0; let total = 0;
const check = (name, ok, detail = '') => { total += 1; if (!ok) failed += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${hide(detail)})` : ''}`); return ok; };
const must = (what, r, status = 200) => { if (r.status !== status) throw new Error(`step failed: ${what} (status=${r.status} ${r.code || ''} ${r.message || ''})`); return r.data; };
const is = (r, status, code) => r.status === status && (!code || r.code === code);
const say = (r) => `${r.status} ${r.code || ''}`.trim();
const score = () => { console.log(`${total - failed}/${total} ${failed ? `${failed} FAILED` : 'ALL PASS'}`); return failed ? 1 : 0; };

// ------------------------------------------------------------------------------------------------ calls
/** A request signed as ESS-web signs it. `sign` alone gives the headers, so a case can send them twice. */
function makeSigned(cfg) {
  const sign = (method, p, raw = '') => {
    const ts = String(Math.floor(Date.now() / 1000)); const nonce = crypto.randomBytes(16).toString('hex');
    return { 'X-PYS-Key-Id': cfg.essKeyId, 'X-PYS-Timestamp': ts, 'X-PYS-Nonce': nonce, 'X-PYS-Signature': crypto.createHmac('sha256', cfg.essSecret).update([ts, nonce, method, p, sha256(raw)].join('\n')).digest('hex') };
  };
  const send = async (method, p, headers, raw) => {
    const res = await fetch(cfg.pysUrl + p, { method, body: raw || undefined, headers: { ...headers, ...(raw ? { 'Content-Type': 'application/json' } : {}) } });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, code: json?.error?.code || '', message: json?.error?.message || '', data: json?.data, raw: text, noStore: /no-store/.test(res.headers.get('cache-control') || '') };
  };
  const signed = (method, p, { token, body, headers } = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    return send(method, p, { ...sign(method, p, raw), ...(token ? { 'X-PYS-Actor-Token': token } : {}), ...headers }, raw);
  };
  return Object.assign(signed, { sign, send });
}

/** A made-up GSTIN with a right check character (no real business is looked up anywhere). */
function gstin(n) {
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; const L = (d) => A[10 + (Math.floor(n / d) % 26)];
  const b = `27${L(1e4)}${L(26e4)}${L(676e4)}YY${String(n % 10000).padStart(4, '0')}Z1Z`;
  let sum = 0; [...b].forEach((c, i) => { const v = A.indexOf(c) * (i % 2 ? 2 : 1); sum += Math.floor(v / 36) + (v % 36); });
  return b + A[(36 - (sum % 36)) % 36];
}

/** Times of the password checks that left for Supabase (from every process of this run). */
const checksMade = (cfg) => (fs.existsSync(cfg.checksFile) ? fs.readFileSync(cfg.checksFile, 'utf8') : '').split(/\r?\n/).filter(Boolean).map(Number);
/** Supabase itself allows about 30 password checks in 5 minutes from one address: waits until n more fit, so that its limit is never mistaken for ours. */
async function room(cfg, n) {
  for (let told = false; ; told = true) {
    const recent = checksMade(cfg).filter((t) => t > Date.now() - 300_000);
    if (recent.length + n <= 27) return;
    if (!told) console.log('info  waiting a few minutes, so that Supabase\'s own sign-in limit is not reached');
    await new Promise((go) => setTimeout(go, Math.max(1000, recent[recent.length + n - 28] + 301_000 - Date.now())));
  }
}

// ------------------------------------------------------------------------------------------------ the world of one run
const recordedRuns = (file) => [...new Set((fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').split(/\r?\n/).map((l) => l.split(' ')[0]).filter((r) => /^[0-9a-f]{6}$/.test(r)))];
const open = async (cfg) => { const C = await base.connect(cfg.dbUrl); C.on('error', () => {}); return C; };

/** A test ESS Admin and two ACTIVE outside sellers A and B, each with one product. People come in through the real invite. */
async function makeWorld(C, cfg, auth, onRun = () => {}) {
  for (const old of recordedRuns(cfg.runsFile)) if (notZero(await leftOf(C, cfg, old))) throw new Error(`run ${old} is not cleaned up yet; run: node run.mjs cleanup`);
  const run = crypto.randomBytes(3).toString('hex'); const Q = sqlFor(run);
  const one = async (sql, p) => (await C.query(sql, p)).rows[0];
  if ((await one("SELECT count(*)::int n FROM public.sellers WHERE status = 'ACTIVE' AND NOT is_first_party")).n !== 0) throw new Error('an ACTIVE outside seller that is not ours is on staging: stop and look');
  if ((await one(Q.phoneClash)).n !== 0) throw new Error('a staging customer that is not ours already has a 90000 001xx phone; approval would attach to it');
  fs.appendFileSync(cfg.runsFile, `${run} ${new Date().toISOString()}\n`); onRun(run); console.log(`run ${run}`);
  const signed = makeSigned(cfg); const mail = (label) => mailOf(run, label);
  const signIn = async (email, pw) => { await room(cfg, 1); const r = await auth.signIn(email, pw); if (!r.s) throw new Error(`step failed: sign in (${r.err})`); return r.s; };

  const admPw = password(); const admMail = mail('admin');
  const made = await auth.admin().createUser({ email: admMail, password: admPw, email_confirm: true });
  if (made.error) throw new Error(`step failed: create the test admin (${made.error.code || made.error.status})`);
  const adm = { id: made.data.user.id, email: admMail, pw: admPw };
  await C.query(Q.putProfile, [adm.id, `R25TE ${run} Staff`, admMail]); await C.query(Q.putStaff, [adm.id]); await C.query(Q.putGrant, [adm.id]);
  adm.token = (await signIn(admMail, admPw)).access;
  const ad = (m, p, body) => signed(m, `/api/v1/ess/admin${p}`, { token: adm.token, body });

  const sellers = {}; let n = parseInt(run, 16);
  for (const k of ['a', 'b']) {
    const code = `R25TE-${run}-${k}`.toUpperCase(); const pid = `r25te-${run}-p${k}`; const pname = `R25TE ${run} AC ${k.toUpperCase()}`;
    const id = (await one(Q.putSeller, [code, `R25TE test seller ${k.toUpperCase()}`, gstin(n++), mail(`seller${k}-office`)])).id;
    await C.query(Q.putProduct, [pid, pname, id]);
    sellers[k] = { id, code, pid, pname };
  }
  must('the local PYS is on STAGING (it finds the test seller made on staging)', await ad('GET', `/sellers/${sellers.a.id}`));

  /** Invites a user through ESS Admin; returns the one-time token of the link. */
  const invite = async (s, role, label) => {
    const email = mail(`${s.code.slice(-1).toLowerCase()}-${label}`);
    const r = await ad('POST', `/sellers/${s.id}/users`, { email, fullName: `R25TE ${run} ${label}`, role });
    const d = must('invite a seller user', r, 201);
    remember(base.tokenHashOf(d.setPasswordLink)); return { email, userId: d.user.id, profileId: d.user.profileId, link: d.setPasswordLink, hash: base.tokenHashOf(d.setPasswordLink), noStore: r.noStore };
  };
  const reissue = async (s, u) => { const link = must('reissue', await ad('POST', `/sellers/${s.id}/users/${u.userId}/reissue`)).setPasswordLink; remember(base.tokenHashOf(link)); return Object.assign(u, { link, hash: base.tokenHashOf(link) }); };
  /** Opens the link and sets the first password. */
  const firstPassword = async (u) => {
    const v = await auth.verify(u.hash); if (!v.s) throw new Error(`step failed: open the invite link (${v.err})`);
    u.pw = password(); must('set the first password', await signed('POST', '/api/v1/ess/seller/password', { token: v.s.access, body: { password: u.pw } })); return u;
  };
  const callAs = (token) => (m, p, body) => signed(m, `/api/v1/ess/seller${p}`, { token, body });
  /** The seller's owner, invited, with a password and signed in: s.call and s.token. */
  const owner = async (s) => { const u = await firstPassword(await invite(s, 'OWNER', 'owner')); u.token = (await signIn(u.email, u.pw)).access; return Object.assign(s, u, { call: callAs(u.token) }); };

  let customerNo = 0;
  const person = () => { customerNo += 1; return { n: customerNo, name: `R25TE ${run} Person ${customerNo}`, phone: PHONE(customerNo), email: mail(`c${customerNo}`) }; };
  const linesOf = async (id) => (await C.query(Q.linesOf, [id])).rows;
  /** The real PYS staff approval route. */
  const approve = async (id) => {
    const res = await fetch(`${cfg.pysUrl}/api/v1/intakes/${id}/approve`, { method: 'POST', headers: { authorization: `Bearer ${adm.token}`, 'content-type': 'application/json' }, body: '{}' });
    const json = await res.json().catch(() => null); must('approve the enquiry', { status: res.status, code: json?.error?.code });
  };
  /** An approved enquiry with one line for this seller, handed over by staff (the real admin route). */
  const enquiry = async (s) => {
    const { n: no, ...contact } = person();
    const d = must('submit an enquiry', await signed('POST', '/api/v1/ess/intakes', { headers: { 'Idempotency-Key': `r25te-${run}-e${no}` }, body: { kind: 'PRODUCT_ENQUIRY', items: [{ type: 'PRODUCT', productId: s.pid }], contact,
      address: { line: `R25TE ${no} Made-up Lane`, city: 'Testville', pincode: '400001' }, consent: { privacy: true, noticeVersion: 'r25te-v1' } } }), 201);
    const id = (await one(Q.intakeByNumber, [d.intakeNumber])).id; await approve(id);
    const [line] = await linesOf(id); must('hand over', await ad('POST', `/enquiries/${line.id}/handover`));
    return { id, number: d.intakeNumber, line: line.id, ...contact };
  };
  return { run, Q, one, signed, adm, ad, sellers, mail, signIn, invite, reissue, firstPassword, callAs, owner, person, approve, linesOf, enquiry };
}

/** Runs one test: set-up, body, and always the clean-up of its own run. */
async function session(cfg, body) {
  const auth = remembering(base.makeAuth(cfg)); const C = await open(cfg); let run = null;
  try { const W = await makeWorld(C, cfg, auth, (r) => { run = r; }); await body({ C, cfg, auth, ...W }); }
  catch (e) { check('the run reached its end', false, e.message); }
  finally {
    if (run) {
      try { const { left, kept } = await cleanup(C, cfg, auth, run); check(`clean-up of run ${run}: every count is 0`, !notZero(left)); if (notZero(left)) console.log(`NOT 0: ${notZero(left)}`); console.log(`kept on purpose (guards, append-only): ${JSON.stringify(kept)}`); }
      catch (e) { check(`clean-up of run ${run}`, false, `${e.message}; run: node run.mjs cleanup`); }
    }
    await C.end();
  }
  process.exitCode = score();
}

// ------------------------------------------------------------------------------------------------ the cases
/** Every seller route with an id in its address (the unit test compares this list with the real router). `of`: whose id. */
const ID_ROUTES = [
  { method: 'GET', path: '/products/:id', of: 'pid' }, { method: 'GET', path: '/listings/:id', of: 'draft' },
  { method: 'POST', path: '/products/:id/revisions', of: 'pid', body: { payload: { price: 39000 } } }, { method: 'PATCH', path: '/listings/:id', of: 'draft', body: (o) => ({ payload: { name: 'R25TE changed' }, expectedUpdatedAt: o.draftAt }) },
  { method: 'GET', path: '/products/:id/history', of: 'pid' }, // after the revision above: a product without one has no history, also for its owner
  { method: 'POST', path: '/listings/:id/submit', of: 'draft' }, { method: 'PUT', path: '/products/:id/stock', of: 'pid', body: { stock: 4 } },
  { method: 'POST', path: '/products/:id/take-down', of: 'pid' }, { method: 'POST', path: '/products/:id/put-back', of: 'pid' },
  { method: 'POST', path: '/enquiries/:lineId/quote', of: 'line', body: { total: 38000, expectedQuotedAt: null } }, { method: 'POST', path: '/enquiries/:lineId/close', of: 'line', body: { result: 'SOLD' } },
  { method: 'POST', path: '/notifications/:id/read', of: 'message' }, { method: 'POST', path: '/listings/:id/withdraw', of: 'draft' },
];

/** A filter that no row can match, and a new row that must break a NOT NULL rule (null when the relation has no such column). */
const real = (cols) => cols.filter((c) => !c.made);
const noRow = (cols) => { const c = encodeURIComponent((real(cols)[0] ?? cols[0]).name); return `and=(${c}.is.null,${c}.not.is.null)`; };
const brokenRow = (cols) => { const need = real(cols).filter((c) => c.notnull); return need.length ? Object.fromEntries(need.map((c) => [c.name, null])) : null; };

/** "42501" is the refusal for want of permission; the other codes only say "no such table", which says nothing about rights. */
const mostlyDenied = (codes) => { const all = Object.values(codes).reduce((a, b) => a + b, 0); return all > 0 && (codes['42501'] ?? 0) / all >= 0.9; };
const told = (codes) => Object.entries(codes).map(([c, n]) => `${n} × ${c}`).join(', ');
/** Storage: refused by the access rules (its answer is often status 400 with "403" inside), not for the file type, the bucket or the token. */
const refusedByRule = ({ status, json }) => status >= 400 && (status === 403 || String(json?.statusCode) === '403') && /row-level security/i.test(String(json?.message));

/** Storage: an answer that says something about rights. A 429, a 5xx or no connection says nothing, so it may not count as "nothing found". */
const clearAnswer = (status) => [200, 400, 401, 403, 404].includes(status);

/** F10-01, -02, -04, -05 on the real stack: a few calls each. Every route is walked by server/tests/sellerTokenEverywhere.test.ts. */
async function wrongPerson({ cfg, signed, adm, sellers: { a } }) {
  const staff = []; for (const p of ['/intakes', '/customers', '/staff', '/service-requests']) staff.push((await fetch(`${cfg.pysUrl}/api/v1${p}`, { headers: { authorization: `Bearer ${a.token}` } })).status);
  check('F10-01 a real seller token on PYS staff routes: 403', staff.every((s) => s === 403), staff.join(' '));
  const admin = []; for (const [m, p, body] of [['GET', '/overview'], ['GET', '/sellers'], ['GET', `/sellers/${a.id}`], ['GET', '/change-requests?status=PENDING'], ['POST', `/sellers/${a.id}/status`, { to: 'SUSPENDED', reason: 'x' }]]) admin.push((await signed(m, `/api/v1/ess/admin${p}`, { token: a.token, body })).status);
  check('F10-02 a real seller token on ESS admin routes: 403', admin.every((s) => s === 403), admin.join(' '));
  const st = [await signed('GET', '/api/v1/ess/seller/overview', { token: adm.token }), await signed('GET', '/api/v1/ess/seller/overview')];
  check('F10-04 a staff session on a seller route: 403; no session: 401', st[0].status === 403 && st[1].status === 401, st.map(say).join('; '));
  const p = '/api/v1/ess/seller/overview'; const h = { ...signed.sign('GET', p), 'X-PYS-Actor-Token': a.token };
  const r = [await signed.send('GET', p, h), await signed.send('GET', p, h), await signed.send('GET', p, { 'X-PYS-Actor-Token': a.token }), await signed.send('GET', p, { ...signed.sign('GET', '/api/v1/ess/seller/me'), 'X-PYS-Actor-Token': a.token })];
  check('F10-05 the same signed call sent twice: 200, then 401; unsigned 401; signed for another address 401', r.map((x) => x.status).join() === '200,401,401,401', r.map(say).join('; '));
}

async function link({ auth, ad, sellers: { a, b }, invite, reissue, signed }) {
  const u = await invite(a, 'MEMBER', 'link'); const first = u.hash;
  check('LINK the invite answer is no-store', u.noStore);
  await reissue(a, u);
  const old = await auth.verify(first); const now = await auth.verify(u.hash); const twice = await auth.verify(u.hash);
  check('LINK after a reissue the old link no longer works', !old.s, old.err); check('LINK the new link works', Boolean(now.s), now.err); check('LINK a used link does not work twice', !twice.s, twice.err);
  const early = await signed('GET', '/api/v1/ess/seller/overview', { token: now.s?.access });
  check('LINK before the first password nothing but the password step opens (403)', is(early, 403, 'PASSWORD_CHANGE_REQUIRED'), say(early));
  // What a staff "forgot password" request does to a waiting invite. The real request would send an email, so it is NOT made here: the admin
  // link call stands in for it. Both make a recovery token for the account; that they replace the invite's token alike is assumed, not shown.
  const f = await invite(b, 'MEMBER', 'forgot'); const forgot = await auth.admin().generateLink({ type: 'recovery', email: f.email });
  if (forgot.error) throw new Error(`step failed: forgot password (${forgot.error.code || forgot.error.status})`);
  const waiting = await auth.verify(f.hash);
  console.log(`ANSWER  (from the admin link call, which stands in for a "forgot password" request) the invite link of an invited seller ${waiting.s ? 'STILL WORKS' : 'NO LONGER WORKS: press "Reissue access"'}`);
  await reissue(b, f); const again = await auth.verify(f.hash);
  check('LINK "Reissue access" gives a working link after a forgot-password request', Boolean(again.s), again.err);
  must('remove that user', await ad('DELETE', `/sellers/${b.id}/users/${f.userId}`));
  return u;
}

async function sessions({ auth, ad, sellers: { a }, reissue, firstPassword, signIn, callAs }, u) {
  const devices = async () => [await signIn(u.email, u.pw), await signIn(u.email, u.pw)];
  const me = async (list) => Promise.all(list.map(async (d) => (await callAs(d.access)('GET', '/me')).status));
  const refreshed = async (list) => (await Promise.all(list.map((d) => auth.refresh(d.refresh)))).filter((r) => r.s).length;
  await firstPassword(await reissue(a, u)); let two = await devices(); let before = await me(two); await reissue(a, u); let after = await me(two); let n = await refreshed(two);
  check('SESSIONS a reissue ends both devices: /me 200 before, 401 after, no refresh', before.join() === '200,200' && after.join() === '401,401' && n === 0, `${before} -> ${after}, refreshed ${n}`);
  await firstPassword(u); two = await devices(); before = await me(two); must('revoke', await ad('DELETE', `/sellers/${a.id}/users/${u.userId}`)); after = await me(two); n = await refreshed(two);
  check('SESSIONS a revoke ends both devices: /me 200 before, 401 or 403 after, no refresh', before.join() === '200,200' && after.every((s) => s === 401 || s === 403) && n === 0, `${before} -> ${after}, refreshed ${n}`);
  const enquiries = () => a.call('GET', '/enquiries?tab=waiting');
  const s1 = await enquiries(); must('suspend A', await ad('POST', `/sellers/${a.id}/status`, { to: 'SUSPENDED', reason: 'R25TE test' })); const s2 = await enquiries();
  const reads = []; for (const p of ['/me', '/overview', '/products', '/notifications', '/activity']) reads.push((await a.call('GET', p)).status);
  const w = await a.call('PUT', `/products/${a.pid}/stock`, { stock: 3 });
  must('reactivate A', await ad('POST', `/sellers/${a.id}/status`, { to: 'ACTIVE' })); const s3 = await enquiries();
  check('SUSPENDED the same session is refused enquiries at once (403), with no customer in the answer', is(s1, 200) && s1.data.enquiries.length > 0 && is(s2, 403) && !s2.raw.includes(a.enquiry.name) && !s2.raw.includes(a.enquiry.phone), `${say(s1)} -> ${say(s2)}`);
  check('SUSPENDED pages without customers stay readable, writing is refused, and all is back after reactivation', reads.every((s) => s === 200) && w.status === 403 && is(s3, 200) && s3.data.enquiries.length === s1.data.enquiries.length, `${reads.join(' ')}; write ${w.status}; ${say(s3)}`);
}

async function isolation({ C, one, Q, sellers }) {
  for (const s of [sellers.a, sellers.b]) {
    const d = must('a draft of its own', await s.call('POST', '/listings', { payload: { name: `${s.pname} draft` } }), 201); s.draft = d.id; s.draftAt = d.updatedAt;
    s.message = (await C.query("SELECT id FROM public.seller_notifications WHERE seller_id = $1 AND kind = 'ENQUIRY_ASSIGNED'", [s.id])).rows[0].id; s.line = s.enquiry.line;
  }
  const state = async (s) => JSON.stringify(await one(Q.stateOf, [s.id]));
  const bodyOf = (r, o) => (typeof r.body === 'function' ? r.body(o) : r.body); // the true times of the other seller too
  const at = (r, id) => r.path.replace(/:\w+/, encodeURIComponent(id));
  for (const [me, other, who] of [[sellers.b, sellers.a, "B with A's ids"], [sellers.a, sellers.b, "A with B's ids"]]) {
    const was = await state(other); const bad = []; let told = '';
    for (const r of ID_ROUTES) {
      const got = await me.call(r.method, at(r, other[r.of]), bodyOf(r, other)); const none = await me.call(r.method, at(r, r.of === 'pid' ? 'r25te-no-such-product' : crypto.randomUUID()), bodyOf(r, other));
      if (got.status !== 404 || got.status !== none.status || got.code !== none.code || got.message !== none.message) bad.push(`${r.method} ${r.path} ${say(got)} / ${say(none)}`);
      if ([other.id, other.code, other.pname, other.enquiry.name, other.enquiry.phone].some((t) => got.raw.includes(t))) told = r.path;
    }
    check(`ISOLATION ${who}: ${ID_ROUTES.length} routes, always 404, the same answer as for an id that does not exist`, !bad.length, bad.join(' | '));
    const many = await me.call('POST', '/notifications/read', { ids: [other.message] });
    check(`ISOLATION ${who}: nothing told, nothing changed, 0 messages marked in a list`, !told && many.data?.marked === 0 && (await state(other)) === was, told);
  }
  const { a } = sellers; const own = []; for (const r of ID_ROUTES) own.push([`${r.method} ${r.path}`, await a.call(r.method, at(r, a[r.of]), bodyOf(r, a))]);
  check('ISOLATION control: with its own ids seller A is never told 404 (so the checks above can fail)', own.every(([, r]) => ![401, 403, 404, 429].includes(r.status) && r.status < 500), own.map(([, r]) => r.status).join(' '));
}

async function database({ C, cfg, Q, run, sellers: { a } }) {
  const call = async (area, method, p, token, body) => {
    const res = await fetch(`${cfg.supaUrl}/${area}/v1/${p}`, { method, headers: { apikey: cfg.anonKey, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await res.json().catch(() => null); return { status: res.status, code: String(j?.code ?? ''), rows: Array.isArray(j) ? j.length : 0 };
  };
  check('F10-03 control: the seller token is a working Supabase sign-in', (await call('auth', 'GET', 'user', a.token)).status === 200);
  const rels = (await C.query(Q.relations)).rows; const writable = rels.filter((r) => r.writable).map((r) => r.relname);
  // a write is sent only where the catalogue says these roles may not write at all; anything else is a FAIL without a try
  check(`F10-03 catalogue: no right to write for anon or authenticated on any of the ${rels.length} public tables and views`, rels.length > 50 && !writable.length, writable.join(' '));
  const jobs = []; const REFUSED = ['42501', 'PGRST205', '42P01'];
  for (const [who, token] of [["the seller's token", a.token], ['the public key alone', null]]) {
    const seen = []; const wrote = []; let empty = 0; let sent = 0; const readCodes = {}; const writeCodes = {}; const add = (codes, r) => { codes[r.code || r.status] = (codes[r.code || r.status] ?? 0) + 1; };
    for (const r of rels) jobs.push(async () => {
      const p = encodeURIComponent(r.relname); const g = await call('rest', 'GET', `${p}?select=*&limit=1`, token);
      if (g.rows || ![200, 401, 403, 404].includes(g.status)) seen.push(`${r.relname} ${g.status}`); else if (g.status === 200) empty += 1; else add(readCodes, g);
      if (r.writable) return;
      const none = noRow(r.cols); const row = r.kind === 'v' || r.kind === 'm' ? null : brokenRow(r.cols); const col = (real(r.cols)[0] ?? r.cols[0]).name;
      const tries = [await call('rest', 'PATCH', `${p}?${none}`, token, { [col]: null }), await call('rest', 'DELETE', `${p}?${none}`, token), ...(row ? [await call('rest', 'POST', p, token, row)] : [])];
      sent += tries.length; for (const t of tries) add(writeCodes, t); if (!tries.every((t) => t.status >= 400 && REFUSED.includes(t.code))) wrote.push(`${r.relname} ${tries.map(say).join(',')}`);
    });
    await Promise.all(Array.from({ length: 8 }, async () => { while (jobs.length) await jobs.shift()(); }));
    check(`F10-03 ${who}: no row from any of the ${rels.length} tables and views`, !seen.length && (empty === rels.length || mostlyDenied(readCodes)), seen.join(' ') || `${rels.length - empty} refused: ${told(readCodes)}; ${empty} empty`);
    check(`F10-03 ${who}: every UPDATE, DELETE and INSERT is refused for want of permission`, !wrote.length && sent > rels.length && mostlyDenied(writeCodes), wrote.join(' ') || `${sent} tries: ${told(writeCodes)}`);
  }
  const mine = []; for (const [t, f, body] of [['ess_products', `id=eq.${a.pid}`, { stock: 5 }], ['sellers', `id=eq.${a.id}`, { status: 'ACTIVE' }], ['seller_users', `profile_id=eq.${a.profileId}`, { role: 'OWNER' }], ['profiles', `id=eq.${a.profileId}`, { full_name: `R25TE ${run} owner` }]]) mine.push(await call('rest', 'PATCH', `${t}?${f}`, a.token, body));
  check("F10-03 the seller's own product, seller, membership and profile rows cannot be changed directly", mine.every((r) => r.status >= 400 && r.code === '42501'), mine.map(say).join('; '));

  // storage: a real picture lies in every bucket, so that "nothing listed" and "no download" can fail; the clean-up removes it by its name
  const buckets = (await C.query('SELECT id, public FROM storage.buckets ORDER BY 1')).rows; const file = `r25te-${run}-control.png`; const direct = `r25te-${run}-direct.png`;
  const store = async (method, p, token, body, type) => {
    const key = token === SECRET ? cfg.serviceKey : cfg.anonKey; const bearer = token === SECRET ? cfg.serviceKey : token;
    const res = await fetch(`${cfg.supaUrl}/storage/v1/${p}`, { method, headers: { apikey: key, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(type ? { 'content-type': type } : {}) }, body });
    const bytes = Buffer.from(await res.arrayBuffer()); let json = null; try { json = JSON.parse(bytes.toString('utf8')); } catch { /* a file */ } return { status: res.status, json, bytes };
  };
  const lists = async (b, token) => { const r = await store('POST', `object/list/${b}`, token, JSON.stringify({ prefix: '', limit: 100, offset: 0, search: `r25te-${run}` }), 'application/json'); return { names: Array.isArray(r.json) ? r.json.map((f) => f.name) : [], status: r.status }; };
  const gets = async (b, token, how) => { const r = await store('GET', `object/${how}${b}/${file}`, token); return { got: r.status === 200, same: r.status === 200 && r.bytes.equals(PNG), status: r.status }; };
  const control = []; const listed = []; const loaded = []; const uploaded = []; const locked = buckets.filter((b) => !b.public).map((b) => b.id);
  for (const { id: b } of buckets) {
    const put = await store('POST', `object/${b}/${file}`, SECRET, PNG, 'image/png');
    if (put.status !== 200 || !(await lists(b, SECRET)).names.includes(file) || !(await gets(b, SECRET, '')).same) control.push(`${b} ${put.status} ${put.json?.message ?? ''}`);
  }
  check(`F10-03 storage control: the secret key puts a picture into each of the ${buckets.length} buckets, lists it and gets it back`, buckets.length > 0 && !control.length, control.join(' | '));
  for (const [who, token] of [['the seller', a.token], ['the public key', null]]) {
    const all = await store('GET', 'bucket', token); if (Array.isArray(all.json) && all.json.length) listed.push(`${who} sees ${all.json.length} buckets`); if (!clearAnswer(all.status)) listed.push(`${who}: no clear answer for the buckets (${all.status})`);
    for (const { id: b } of buckets) {
      const l = await lists(b, token); if (l.names.length) listed.push(`${who} lists ${l.names.length} in ${b}`); if (!clearAnswer(l.status)) listed.push(`${who}: no clear answer for ${b} (${l.status})`);
      const up = await store('POST', `object/${b}/${direct}`, token, PNG, 'image/png'); if (!refusedByRule(up)) uploaded.push(`${who}, ${b}: ${up.status} ${up.json?.statusCode ?? ''} ${up.json?.message ?? ''}`);
    }
    for (const b of locked) for (const how of ['', 'authenticated/', 'public/']) { const g = await gets(b, token, how); if (g.got) loaded.push(`${who} gets it from ${b} (${how || 'object/'})`); else if (!clearAnswer(g.status)) loaded.push(`${who}: no clear answer for ${b} (${how || 'object/'} ${g.status})`); }
  }
  check('F10-03 storage: neither the seller nor the public key lists a bucket or this picture', !listed.length, listed.join(' | '));
  check(`F10-03 storage: neither can download it from the private bucket (${locked.length})`, locked.length > 0 && !loaded.length, loaded.join(' | '));
  check('F10-03 storage: a real picture sent without an upload link is refused by the access rules, in every bucket', !uploaded.length, uploaded.join(' | '));
}

/** One try on the real sign-in page of the local website, as a browser without JavaScript sends it. */
function makeLogin(cfg) {
  const fields = {};
  const load = async (area) => {
    const html = await (await fetch(`${cfg.webUrl}/${area}/login`)).text(); const plain = (s) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const attr = (t, n) => plain(new RegExp(` ${n}="([^"]*)"`).exec(t)?.[1] ?? '');
    fields[area] = (html.match(/<input[^>]*type="hidden"[^>]*>/g) ?? []).map((t) => [attr(t, 'name'), attr(t, 'value')]).filter(([n]) => n.startsWith('$ACTION'));
    if (!fields[area].length) throw new Error(`step failed: no sign-in form on /${area}/login`);
  };
  return async (area, ip, email, pw) => {
    if (!fields[area]) await load(area);
    const fd = new FormData(); for (const [n, v] of fields[area]) fd.append(n, v); fd.append('email', email); fd.append('password', pw);
    const res = await fetch(`${cfg.webUrl}/${area}/login`, { method: 'POST', body: fd, redirect: 'manual', headers: { origin: cfg.webUrl, 'x-forwarded-for': ip } }); const html = await res.text();
    const text = [/Email or password is wrong\./, /Too many tries\. Try again in \d+ minutes?\./, /Too many tries\. Please wait/, /We could not reach the sign-in service/].map((re) => re.exec(html)?.[0]).find(Boolean) ?? '';
    const out = res.status >= 300 && res.status < 400 && !/login/.test(res.headers.get('location') || '') ? 'in' : text.startsWith('Email') ? 'wrong' : /Try again in/.test(text) ? 'limited' : text.includes('Please wait') ? 'limited by Supabase' : `other ${res.status}`;
    return { out, text };
  };
}

/** Only the limit of 8 (visitor + email) is reached here. The limits of 40 per visitor and 100 per email: server/tests/signInLimits.test.ts. */
async function limits({ C, cfg, one, Q, run, sellers: { a }, mail }) {
  const login = makeLogin(cfg); const V = visitorsOf(run); const web = fingerprints(run, cfg.essSecret).web; const pys = fingerprints(run, cfg.essSecret).pys;
  const key = (c, v) => counterKey(cfg.boxKey, c, v); const hits = async (c, v) => (await one(Q.counter, [key(c, v)]))?.hits ?? 0;
  const counted = async (work) => { const n = checksMade(cfg).length; const r = await work(); return { r, n: checksMade(cfg).length - n }; };
  const tally = (list) => { const t = {}; for (const { out } of list) t[out] = (t[out] ?? 0) + 1; return JSON.stringify(t); };
  await room(cfg, 11);
  await login('seller', V[5], mail('nobody2'), password()); // loads the page and the form first, so that the ten below start together
  const ten = await counted(() => Promise.all(Array.from({ length: 10 }, () => login('seller', V[0], a.email, password()))));
  check('F10-06 ten wrong tries at the same moment: 8 password checks reach Supabase, 2 are refused', ten.n === 8 && ten.r.filter((x) => x.out === 'wrong').length === 8 && ten.r.filter((x) => x.out === 'limited').length === 2, `${ten.n} checks, ${tally(ten.r)}`);
  const right = await counted(() => login('seller', V[0], a.email, a.pw));
  check('F10-06 then even the right password is refused from there, without a password check', right.r.out === 'limited' && right.n === 0, right.r.out);
  check('F10-06 the website counts the first address it is given, as one connection (exact key)', (await hits('visitor-email', `${web[0]}:${a.email}`)) >= 10 && (await hits('visitor', web[0])) === 8);
  const other = await login('seller', `${V[1]}, 10.0.0.1`, a.email, a.pw);
  check('F10-06 the same seller signs in from another connection meanwhile', other.out === 'in' && (await hits('visitor', web[1])) === 1, other.out);
  const mine = [key('visitor-email', `${web[0]}:${a.email}`), key('visitor', web[0]), key('email', a.email)];
  await C.query(Q.moveCounters, [mine, 61]); const later = await login('seller', V[0], a.email, a.pw);
  check('F10-06 after the window (this run\'s own rows moved back) the right password works again', later.out === 'in' && (await hits('visitor-email', `${web[0]}:${a.email}`)) === 0, later.out);

  await room(cfg, 9); const nobody = mail('nobody'); const list = [];
  for (let i = 0; i < 9; i += 1) list.push(await login('admin', V[2], nobody, password()));
  const words = (x) => x.text.replace(/\d+/, 'N');
  check('F10-06 an email without an account, on the staff page: 8 tries, the 9th is refused', list.slice(0, 8).every((x) => x.out === 'wrong') && list[8].out === 'limited', tally(list));
  const seller = await login('seller', V[2], nobody, password());
  check('F10-06 the seller page shares that counter', seller.out === 'limited', seller.out);
  const known = ten.r.find((x) => x.out === 'limited'); const wrong = ten.r.find((x) => x.out === 'wrong');
  check('F10-06 the words are the same with and without an account', Boolean(known && wrong) && words(known) === words(list[8]) && words(wrong) === words(list[0]));

  await room(cfg, 1);
  const direct = await fetch(`${cfg.pysUrl}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `${V[3]}, ${V[4]}` }, body: JSON.stringify({ email: mail('nobody2'), password: password() }) });
  check('F10-06 the PYS sign-in counts the LAST address in the list (one trusted proxy), never the one a caller made up', direct.status === 401 && (await hits('visitor', pys[4])) === 1 && (await hits('visitor', pys[3])) === 0, String(direct.status));
}

/** Stops before any connection unless everything points at staging, both servers are local, and the write was confirmed. */
function start() {
  const g = guard(process.env, process.argv.slice(2));
  if (!g.ok) { console.error(g.text); process.exit(1); }
  return g.cfg;
}

async function main() {
  await session(start(), async (W) => {
    const { a, b } = W.sellers;
    for (const s of [a, b]) { await W.owner(s); s.enquiry = await W.enquiry(s); }
    await wrongPerson(W);
    const u = await link(W);
    await sessions(W, u);
    await database(W);
    await limits(W);
    await isolation(W); // last: its control changes seller A's own rows
  });
}

if (require.main === module) main().catch((e) => { console.error('ERROR', hide(e.message)); process.exitCode = 1; });
module.exports = { guard, start, sqlFor, visitorsOf, network, fingerprints, counterKey, counterKeys, cleanup, leftOf, notZero, leaks, hide, check, must, is, say, score, tokenPrint, remember, remembered, scanOutput, firstToShow, clearAnswer, refusedByRule, mostlyDenied, makeAuth: base.makeAuth, open, session, recordedRuns, password, ID_ROUTES, noRow, brokenRow, BUCKET, PNG };
