// Two-session concurrency test of public.submit_web_intake on the STAGING database (S14 R1, Task 3b step 4b).
//
// PGlite and run-staging-sql-test.cjs use one connection inside one rolled-back transaction, so they cannot show two
// sessions racing on the unique index uq_web_intakes_client_request. This script does, with three separate connections:
//   A and B race (same client_request_id), C only observes (pg_stat_activity) and checks the results.
// Cases 1-5 COMMIT, so this script WRITES TO STAGING. Running it needs its own owner OK; --recover and --recover --apply
// each need their own owner OK at the time. It never runs against live (staging-guard.cjs).
//
// Safety, in short (details at each function):
//   * every row is marked: contact_name MARKER_NAME, contact_phone TEST_PHONE, contact_email NULL, a fresh client_request_id;
//   * every transaction that creates test rows defers its outbox rows by 30 days before its COMMIT, so no worker can claim
//     them (claim_outbound_events needs next_attempt_at <= now()); the reviewed outbox code is checked first;
//   * C must be able to see lock waits (fail-closed), and every race case must show B really waiting;
//   * ids are journaled (ids only) before each COMMIT; the finally block cleans up and verifies 0 left;
//   * --recover (dry run) / --recover --apply --confirm <sha256> remove only journaled, marked rows.
// Output never contains a name, phone, intake number or tracking code: equality is printed as same=true.
//
// Usage (from the PYS folder):
//   node server/scripts/staging-concurrency-submit-intake.cjs --staging-services "<owner's written note>"
//   node server/scripts/staging-concurrency-submit-intake.cjs --recover
//   node server/scripts/staging-concurrency-submit-intake.cjs --recover --apply --confirm <sha256 from the dry run>
// Options: --evidence-dir <dir> (or env R1_EVIDENCE_DIR); default ../PYS-ESS-docs/plans/r1-db-evidence next to the repo.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkStagingUrl } = require('./staging-guard.cjs');

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------
const MARKER_NAME = 'R1-CONCURRENCY-TEST';
// The one test phone number. Not a real subscriber (all zeros); 15 characters, inside the table's 6-20 rule.
const TEST_PHONE = '+91 00000 00001';
// Case 2 only: B's "different phone". B must end as MISMATCH, so a row with it is never stored (checked).
const TEST_PHONE_ALT = '+91 00000 00002';
const DEFER_SQL_INTERVAL = "interval '30 days'";
const MIN_DEFER_SQL_INTERVAL = "interval '29 days'";
const POLL_TIMEOUT_MS = 5000;
// Case 4: how long B may take while the failed A is still open before it counts as waiting on A.
const NO_WAIT_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 100;
const VISIBILITY_MESSAGE = 'Cannot observe lock waits with this role';
const OUTBOX_DIFFERS_MESSAGE = 'outbox code on staging differs from the reviewed code';
const DEFAULT_EVIDENCE_DIR = path.join(__dirname, '..', '..', '..', 'PYS-ESS-docs', 'plans', 'r1-db-evidence');
const JOURNAL_RE = /^concurrency-journal-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TRACKING_RE = /ESS-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}/g;
const TEST_NUMBER_RE = /R1CT-[0-9A-Za-z-]+/g; // the script's own intake numbers

// submit_web_intake's allowed p_intake / p_items keys (migration 20261210000000 section 4; a test compares them).
const INTAKE_KEYS = [
  'intake_number', 'kind', 'status', 'source_channel', 'external_reference_id', 'contact_name', 'contact_phone', 'contact_email',
  'address_line', 'area', 'landmark', 'city', 'pincode', 'ac_type', 'ac_brand', 'ac_tonnage', 'ac_inverter', 'ac_age_years',
  'ac_units', 'catalog_service_code', 'amc_plan_code', 'message', 'preferred_date', 'preferred_slot', 'consent_privacy',
  'consent_marketing', 'privacy_notice_version', 'spam_score', 'client_ip_hash', 'matched_customer_id', 'customer_id',
  'client_request_id', 'request_fingerprint'];
const ITEM_KEYS = [
  'line_no', 'item_type', 'catalog_service_code', 'amc_plan_code', 'product_id', 'seller_id', 'item_name', 'quantity',
  'ac_type', 'ac_tonnage', 'ac_brand', 'notes', 'price_snapshot'];

// Safeguard 1, approval condition 1: the functions whose body may mention outbound_events (reviewed 6 Dec 2026).
// Consumers have their own checks; every other listed function may only INSERT events.
const OUTBOX_CONSUMERS = ['claim_outbound_events', 'complete_outbound_event', 'retry_outbound_event'];
const OUTBOX_INSERT_ONLY = [
  'web_intakes_after_insert', 'record_service_request_status', 'record_service_schedule_status', 'queue_ess_revalidate',
  'approve_web_intake', 'reject_web_intake'];
// SHA-256 of each consumer's body (prosrc, whitespace collapsed) as reviewed in 20261118030000 (a test recomputes them).
const REVIEWED_CONSUMER_SHA256 = {
  claim_outbound_events: 'd6b4bb57816c73cef44bcfd651e09462bddbca10821d3af0f821e9cdd89091fd',
  complete_outbound_event: '0dc17d3bbcb5ad7c2501504576af44d85cd6237d3db486295f43fd5551bb2b38',
  retry_outbound_event: '610dfdc5e9970d7f9c105eceebd68a1dde34b497e00364397e39dcc7318d92ff',
};
const bodySha256 = (src) => crypto.createHash('sha256').update(String(src || '').replace(/\s+/g, ' ').trim()).digest('hex');
// "next_attempt_at <= now()" as a whole comparison (not "<= now() + interval ...").
const DUE_RE = /next_attempt_at\s*<=\s*now\(\)(?!\s*[-+*/|:])/;
const OUTBOX_TABLES =['outbound_events', 'outbound_event_attempts', 'email_deliveries', 'email_delivery_attempts'];

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers (no database): arguments, guard, payloads, journal, verdicts, recovery plan, output
// ---------------------------------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = { recover: false, apply: false, confirm: null, evidenceDir: null, stagingServices: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--recover') opts.recover = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--confirm') opts.confirm = value();
    else if (a === '--evidence-dir') opts.evidenceDir = value();
    else if (a === '--staging-services') opts.stagingServices = value();
    else throw new Error(`unknown argument ${a}`);
  }
  if (opts.apply && !opts.recover) throw new Error('--apply is only valid with --recover');
  if (opts.confirm !== null && !opts.apply) throw new Error('--confirm is only valid with --recover --apply');
  if (opts.apply && !/^[0-9a-f]{64}$/.test(opts.confirm || '')) {
    throw new Error('--recover --apply needs --confirm <the SHA-256 printed by the dry run>');
  }
  if (!opts.recover && !(opts.stagingServices && opts.stagingServices.trim())) {
    throw new Error('a test run needs --staging-services "<the owner\'s written note of which services use the staging database>"');
  }
  return opts;
}

function resolveEvidenceDir(opts, env) {
  return path.resolve((opts && opts.evidenceDir) || (env && env.R1_EVIDENCE_DIR) || DEFAULT_EVIDENCE_DIR);
}

// Throws unless the URL is the staging project (same rule as run-staging-sql-test.cjs).
// Supabase's transaction-mode pooler listens on 6543. It hands each statement to any server connection, so a session-level SET,
// a session advisory lock or a plain BEGIN across calls would not hold, and the race this script shows would be meaningless.
const POOLER_PORT = '6543';

// Pure. Returns the port of a postgres URL as text ('' when none is written). Never echoes the URL.
function urlPort(url) {
  try { return new URL(url).port; } catch { throw new Error('Refusing to run: STAGING_DATABASE_URL cannot be parsed as a URL.'); }
}

// The port tested is the one the shared guard validated, i.e. the port pg will really use (the guard refuses query strings
// such as ?port=, and checks that pg's own parser reads the same port as the URL).
function guardUrl(url) {
  const check = checkStagingUrl(url);
  if (!check.ok) {
    throw new Error(`Refusing to run: STAGING_DATABASE_URL is missing or does not point at the staging project (${check.reason}).`);
  }
  if (check.port === POOLER_PORT || urlPort(url) === POOLER_PORT) {
    throw new Error('Refusing to run: STAGING_DATABASE_URL uses port 6543 (the transaction-mode pooler). Session settings, locks and open transactions do not hold through it. Use the direct connection or the session pooler on port 5432.');
  }
  return url;
}

// Settings every connection must carry. Sent as startup options (-c ...) so they hold for the whole connection, then verified with SHOW.
// Each value is written the way SHOW prints it (PostgreSQL prints 60s as "1min"), because the check compares text exactly.
const SESSION_SETTINGS = { statement_timeout: '30s', lock_timeout: '20s', idle_in_transaction_session_timeout: '1min' };

function connectionOptions(settings = SESSION_SETTINGS) {
  return Object.entries(settings).map(([k, v]) => `-c ${k}=${v}`).join(' ');
}

// Pure. `actual` = { name: value as SHOW returned it }. Returns the names that differ from the wanted values.
function settingsMismatches(actual, settings = SESSION_SETTINGS) {
  return Object.keys(settings).filter((k) => actual[k] !== settings[k]);
}

async function verifySessionSettings(c, name) {
  const actual = {};
  for (const k of Object.keys(SESSION_SETTINGS)) actual[k] = (await c.query(`SHOW ${k}`)).rows[0][k];
  const bad = settingsMismatches(actual);
  if (bad.length) throw new Abort(`connection ${name} does not carry the required session settings (${bad.join(', ')}): stopping`);
}

function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((o, k) => { o[k] = sortedKeys(value[k]); return o; }, {});
  }
  return value;
}

// The request fingerprint: SHA-256 of what the visitor sent (not the per-attempt intake number or the ids).
function fingerprintOf(intakeFields, items) {
  const { intake_number, client_request_id, request_fingerprint, ...rest } = intakeFields;
  return crypto.createHash('sha256').update(JSON.stringify(sortedKeys({ intake: rest, items }))).digest('hex');
}

function buildItems(variant) {
  const line = (n, name, qty) => ({
    line_no: n, item_type: 'PRODUCT', catalog_service_code: null, amc_plan_code: null, product_id: null, seller_id: null,
    item_name: name, quantity: qty, ac_type: null, ac_tonnage: null, ac_brand: null, notes: null, price_snapshot: null,
  });
  if (variant === 'standard') return [line(1, 'R1 concurrency test line 1', 1), line(2, 'R1 concurrency test line 2', 1)];
  if (variant === 'other') return [line(1, 'R1 concurrency test other 1', 2), line(2, 'R1 concurrency test other 2', 3)];
  // Forced failure: the 2nd line breaks web_intake_items line_no BETWEEN 1 AND 50, after the enquiry insert.
  if (variant === 'failing') return [line(1, 'R1 concurrency test line 1', 1), line(51, 'R1 concurrency test line 2', 1)];
  throw new Error(`unknown items variant ${variant}`);
}

// One submit_web_intake call: p_intake (exactly the allowed keys, marked) + p_items + id + fingerprint.
function buildSubmission({ intakeNumber, clientRequestId, phone = TEST_PHONE, itemsVariant = 'standard' }) {
  if (!UUID_RE.test(clientRequestId)) throw new Error('clientRequestId must be a uuid');
  const fields = {
    intake_number: intakeNumber, kind: 'PRODUCT_ENQUIRY', status: 'PENDING_REVIEW', source_channel: 'EXTREME_SALES_SERVICES',
    external_reference_id: null, contact_name: MARKER_NAME, contact_phone: phone, contact_email: null,
    address_line: null, area: null, landmark: null, city: null, pincode: null, ac_type: null, ac_brand: null, ac_tonnage: null,
    ac_inverter: null, ac_age_years: null, ac_units: 1, catalog_service_code: null, amc_plan_code: null, message: null,
    preferred_date: null, preferred_slot: null, consent_privacy: true, consent_marketing: false, privacy_notice_version: null,
    spam_score: 0, client_ip_hash: null,
  };
  const items = buildItems(itemsVariant);
  const fingerprint = fingerprintOf(fields, items);
  const intake = { ...fields, client_request_id: clientRequestId, request_fingerprint: fingerprint };
  return { intake, items, clientRequestId, fingerprint };
}

// --- Journal (Safeguard 3): ids only, one JSON line per entry, written and fsync'ed before each COMMIT ----------
const JOURNAL_KEYS = ['runId', 'case', 'role', 'phase', 'clientRequestId', 'intakeIds'];
const JOURNAL_PHASES = ['begin', 'pre-commit', 'committed'];

// Returns a clean entry or throws: only the listed keys, uuids, a case number, a role and a phase. Nothing else can
// get in (no name, phone, intake number or tracking code).
function sanitizeJournalEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error('journal entry must be an object');
  for (const k of Object.keys(e)) if (!JOURNAL_KEYS.includes(k)) throw new Error(`journal entry has a forbidden key: ${k}`);
  if (!UUID_RE.test(e.runId || '')) throw new Error('journal runId must be a uuid');
  if (!Number.isInteger(e.case) || e.case < 0 || e.case > 5) throw new Error('journal case must be 0-5');
  if (!['A', 'B'].includes(e.role)) throw new Error('journal role must be A or B');
  if (!JOURNAL_PHASES.includes(e.phase)) throw new Error('journal phase is not known');
  if (!UUID_RE.test(e.clientRequestId || '')) throw new Error('journal clientRequestId must be a uuid');
  const ids = e.intakeIds === undefined ? [] : e.intakeIds;
  if (!Array.isArray(ids) || !ids.every((id) => UUID_RE.test(id))) throw new Error('journal intakeIds must be uuids');
  if (e.phase === 'begin' && ids.length) throw new Error('a begin entry has no intake ids');
  const out = { runId: e.runId, case: e.case, role: e.role, phase: e.phase, clientRequestId: e.clientRequestId };
  if (e.phase !== 'begin') out.intakeIds = [...ids];
  return out;
}

function journalPath(dir, runId) {
  if (!UUID_RE.test(runId)) throw new Error('runId must be a uuid');
  return path.join(dir, `concurrency-journal-${runId}.jsonl`);
}

function createJournal(dir, runId, fsImpl = fs) {
  const file = journalPath(dir, runId);
  return {
    file,
    // Durable: the line is written and fsync'ed (file data to the disk, not only to the OS cache) before append returns, so it
    // is on disk before the caller's COMMIT. Any write or fsync error throws, and the caller then does not COMMIT.
    append(entry) {
      const clean = sanitizeJournalEntry({ ...entry, runId });
      const fd = fsImpl.openSync(file, 'a');
      try {
        fsImpl.writeSync(fd, JSON.stringify(clean) + '\n');
        fsImpl.fsyncSync(fd);
      } finally {
        fsImpl.closeSync(fd);
      }
      return clean;
    },
  };
}

// Reads every journal file in the folder. A line that does not parse or validate stops recovery (fail-closed).
function readJournals(dir, fsImpl = fs) {
  const intakeIds = new Set();
  const clientRequestIds = new Set();
  const files = [];
  const names = fsImpl.existsSync(dir) ? fsImpl.readdirSync(dir).filter((n) => JOURNAL_RE.test(n)).sort() : [];
  for (const name of names) {
    const runId = name.match(JOURNAL_RE)[1];
    files.push(name);
    const lines = fsImpl.readFileSync(path.join(dir, name), 'utf8').split('\n').filter((l) => l.trim() !== '');
    lines.forEach((line, i) => {
      let entry;
      try { entry = sanitizeJournalEntry(JSON.parse(line)); } catch (err) {
        throw new Error(`journal ${name} line ${i + 1} is not valid: ${err.message}`);
      }
      if (entry.runId !== runId) throw new Error(`journal ${name} line ${i + 1} has another runId`);
      clientRequestIds.add(entry.clientRequestId);
      for (const id of entry.intakeIds || []) intakeIds.add(id);
    });
  }
  return { files, intakeIds, clientRequestIds };
}

// --- Safeguard 1, approval condition 1: the outbox code on the database is the reviewed code -------------------------
// input: { claimDef, functions: [{schema, name, src}], outboxTriggers: [{name}] }
function checkOutboxCode({ claimDef, functions, outboxTriggers }) {
  const problems = [];
  if (typeof claimDef !== 'string' || !DUE_RE.test(claimDef)) {
    problems.push('claim_outbound_events(integer,text[]) does not require next_attempt_at <= now()');
  }
  if (typeof claimDef === 'string' && !/status\s+IN\s*\(\s*'PENDING'\s*,\s*'FAILED'\s*\)/i.test(claimDef)) {
    problems.push("claim_outbound_events does not limit claims to status IN ('PENDING','FAILED')");
  }
  const writesEvents = /\b(UPDATE|DELETE\s+FROM|TRUNCATE(\s+TABLE)?)\s+(ONLY\s+)?("?public"?\s*\.\s*)?"?outbound_events\b/i;
  for (const f of functions || []) {
    const id = `${f.schema}.${f.name}`;
    if (f.schema !== 'public') { problems.push(`unexpected function ${id} mentions outbound_events`); continue; }
    if (OUTBOX_INSERT_ONLY.includes(f.name)) {
      if (writesEvents.test(f.src || '')) problems.push(`${id} changes outbound_events (expected INSERT only)`);
      if (/\bDO\s+UPDATE\b/i.test(f.src || '')) problems.push(`${id} has ON CONFLICT DO UPDATE (expected INSERT only)`);
      if (/\bEXECUTE\b/i.test(f.src || '')) problems.push(`${id} runs dynamic SQL (cannot be reviewed)`);
    } else if (OUTBOX_CONSUMERS.includes(f.name) && bodySha256(f.src) !== REVIEWED_CONSUMER_SHA256[f.name]) {
      problems.push(`${f.name} body differs from the reviewed code`);
    }
    if (f.name === 'retry_outbound_event') {
      const updates = ((f.src || '').match(/\bUPDATE\b/gi) || []).length;
      if (updates !== 1 || !/WHERE\s+id\s*=\s*p_event_id\s+AND\s+status\s+IN\s*\(\s*'FAILED'\s*,\s*'DEAD'\s*\)/i.test(f.src)) {
        problems.push('retry_outbound_event is no longer limited to FAILED/DEAD');
      }
    } else if (f.name === 'complete_outbound_event') {
      if (!/status\s*<>\s*'PROCESSING'/i.test(f.src || '')) problems.push('complete_outbound_event no longer requires PROCESSING');
    } else if (f.name === 'claim_outbound_events') {
      if (!DUE_RE.test(f.src || '')) problems.push('claim_outbound_events body lacks next_attempt_at <= now()');
    } else if (!OUTBOX_INSERT_ONLY.includes(f.name)) {
      problems.push(`unexpected function ${id} mentions outbound_events`);
    }
  }
  for (const name of OUTBOX_CONSUMERS) {
    if (!(functions || []).some((f) => f.schema === 'public' && f.name === name)) problems.push(`${name} not found`);
  }
  for (const t of outboxTriggers || []) problems.push(`trigger ${t.name} on outbound_events (could change next_attempt_at or status)`);
  return { ok: problems.length === 0, problems };
}

// --- Safeguard 2, approval condition 2: what one pg_stat_activity sample means (fail-closed) -------------------------
// sample: undefined (no row) | { state, wait_event_type, wait_event, hidden }. hidden = query is '<insufficient privilege>'.
// 'invisible' = this role cannot see the session; never read as "B was not waiting".
function lockVisibilityVerdict(sample, expectWaitEvent) {
  if (!sample) return 'invisible';
  const bad = (v) => v === null || v === undefined || v === '<insufficient privilege>';
  if (sample.hidden === true || bad(sample.state)) return 'invisible';
  if (sample.wait_event_type === '<insufficient privilege>' || sample.wait_event === '<insufficient privilege>') return 'invisible';
  if (sample.wait_event_type === 'Lock' && (!expectWaitEvent || sample.wait_event === expectWaitEvent)) return 'waiting';
  return 'not-waiting';
}

// Polls until the session is seen waiting on a lock, or timeoutMs passes. A sampling error counts as invisible.
async function pollForLockWait(sampleFn, { expectWaitEvent = null, timeoutMs = POLL_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS,
  now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const start = now();
  let last = 'invisible';
  for (;;) {
    let sample;
    try { sample = await sampleFn(); } catch { sample = undefined; }
    last = lockVisibilityVerdict(sample, expectWaitEvent);
    if (last === 'waiting') return { pass: true, verdict: last, waitEvent: sample.wait_event };
    if (now() - start >= timeoutMs) {
      return { pass: false, verdict: last, timedOut: true,
        reason: last === 'not-waiting' ? 'B was not seen waiting' : VISIBILITY_MESSAGE };
    }
    await sleep(intervalMs);
  }
}

// --- Safeguard 1 proof: every test outbox row stayed unclaimed --------------------------------------------------------
// events: [{status, attempt_count, deferred}] (deferred = next_attempt_at > now() + 29 days, computed in SQL)
function checkOutboxUnclaimed({ events, attemptRows, emailDeliveries, emailAttempts }) {
  const problems = [];
  for (const e of events) {
    if (e.status !== 'PENDING') problems.push(`outbox status ${e.status}`);
    if (Number(e.attempt_count) !== 0) problems.push(`outbox attempt_count ${e.attempt_count}`);
    if (e.deferred !== true) problems.push('outbox row not deferred 29+ days');
  }
  if (Number(attemptRows) !== 0) problems.push(`${attemptRows} outbound_event_attempts rows`);
  if (Number(emailDeliveries) !== 0) problems.push(`${emailDeliveries} email_deliveries rows`);
  if (Number(emailAttempts) !== 0) problems.push(`${emailAttempts} email_delivery_attempts rows`);
  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

function outboxEqual(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && Number(a[k]) === Number(b[k]));
}
const outboxText = (o) => (Object.keys(o || {}).length ? Object.keys(o).sort().map((k) => `${k}:${o[k]}`).join(',') : 'none');

function sameResult(a, b) {
  return Boolean(a && b) && a.intakeNumber === b.intakeNumber && a.trackingCode === b.trackingCode && a.status === b.status
    && typeof a.intakeNumber === 'string' && typeof a.trackingCode === 'string';
}
const isNew = (r) => Boolean(r && r.outcome === 'NEW');
const isReplay = (r) => Boolean(r && r.outcome === 'REPLAY');
const isExactMismatch = (r) => Boolean(r && !r.error && Object.keys(r).length === 1 && r.outcome === 'MISMATCH');

// --- Control case 0 verdict ------------------------------------------------------------------------------------------
// obs: { result, lines, matchedCustomerIsNull, outbox, gained: {table: n}, xactOutbox, linkedOutbox, deferredRows, unclaimed }
function evaluateControlCase(obs) {
  const problems = [];
  if (!isNew(obs.result)) problems.push(`submit was not NEW (${obs.result && obs.result.error ? 'error ' + obs.result.error : 'other'})`);
  if (obs.lines !== 2) problems.push(`lines ${obs.lines}`);
  if (obs.matchedCustomerIsNull !== true) problems.push('TEST_PHONE matched an existing customer');
  const otherTables = Object.keys(obs.gained || {}).filter((t) => t !== 'outbound_events' && Number(obs.gained[t]) > 0);
  if (otherTables.length) problems.push(`tables other than outbound_events gained rows: ${otherTables.sort().join(',')}`);
  if (Number(obs.xactOutbox) !== Number(obs.linkedOutbox)) problems.push('an outbox row of this transaction is not linked to the enquiry or its lines');
  if (Number(obs.gained && obs.gained.outbound_events) !== Number(obs.linkedOutbox)) problems.push('outbound_events count diff differs from the linked rows');
  if (Number(obs.deferredRows) !== Number(obs.linkedOutbox)) problems.push('the deferral did not cover every outbox row');
  if (!obs.unclaimed || !obs.unclaimed.ok) problems.push(...((obs.unclaimed && obs.unclaimed.problems) || ['unclaimed check missing']));
  return { pass: problems.length === 0, problems, otherTables };
}

// --- Cases 1-5 verdict -----------------------------------------------------------------------------------------------
// obs: { a, b, waited (true | false | null = poll skipped), enquiries: [{is_a, is_b, fp_is_a}], lines, outbox,
//        aRemnants: {enquiries, lines, outbox}, unclaimed: {ok, problems}, error }
function evaluateCase(caseNo, obs, expectedOutbox) {
  const p = [];
  const need = (cond, msg) => { if (!cond) p.push(msg); };
  if (obs.error) p.push(obs.error);
  const one = obs.enquiries && obs.enquiries.length === 1 ? obs.enquiries[0] : null;
  need(obs.enquiries && obs.enquiries.length === 1, `enquiries ${obs.enquiries ? obs.enquiries.length : '?'}`);
  need(obs.lines === 2, `lines ${obs.lines}`);
  need(outboxEqual(obs.outbox, expectedOutbox), `outbox ${outboxText(obs.outbox)} != expected ${outboxText(expectedOutbox)}`);
  need(obs.unclaimed && obs.unclaimed.ok, `outbox not unclaimed: ${((obs.unclaimed && obs.unclaimed.problems) || []).join('; ')}`);
  if (caseNo === 5) need(obs.waited === null, 'case 5 must not wait');
  else if (caseNo === 4) need(obs.waited === false, 'B waited on the failed A');
  else need(obs.waited === true, 'B was not seen waiting');
  let same = null;
  switch (caseNo) {
    case 1:
      need(isNew(obs.a), 'A not NEW');
      need(isReplay(obs.b), 'B not REPLAY');
      same = sameResult(obs.a, obs.b);
      need(same, 'B differs from A');
      need(one && one.is_a, 'stored enquiry is not A\'s');
      break;
    case 2:
      need(isNew(obs.a), 'A not NEW');
      need(isExactMismatch(obs.b), 'B is not exactly {outcome: MISMATCH}');
      need(one && one.is_a && one.fp_is_a, 'stored enquiry is not A\'s with A\'s fingerprint');
      break;
    case 3:
      need(isNew(obs.a), 'A not NEW before its ROLLBACK');
      need(isNew(obs.b), 'B not NEW');
      need(one && one.is_b && !one.is_a, 'stored enquiry is not B\'s');
      need(obs.aRemnants && obs.aRemnants.enquiries === 0 && obs.aRemnants.lines === 0 && obs.aRemnants.outbox === 0, 'something from A remains');
      break;
    case 4:
      need(Boolean(obs.a && obs.a.error), 'A did not raise');
      need(obs.aOpenAborted === true, 'A was not still open (aborted) when B finished');
      need(isNew(obs.b), 'B not NEW');
      need(one && one.is_b && !one.is_a, 'stored enquiry is not B\'s');
      need(obs.aRemnants && obs.aRemnants.enquiries === 0 && obs.aRemnants.lines === 0 && obs.aRemnants.outbox === 0, 'something from A remains');
      break;
    case 5:
      need(isNew(obs.a), 'A not NEW');
      need(isReplay(obs.b), 'B not REPLAY');
      same = sameResult(obs.a, obs.b);
      need(same, 'B differs from A');
      need(one && one.is_a, 'stored enquiry is not A\'s');
      break;
    default:
      p.push(`unknown case ${caseNo}`);
  }
  return { pass: p.length === 0, problems: p, same };
}

// --- Across all cases ------------------------------------------------------------------------------------------------
// obs: { markedWithoutLines, unmarkedForRun, orphanLines, orphanOutbox, unclaimed }
function evaluateAcrossAll(obs) {
  const p = [];
  if (obs.markedWithoutLines !== 0) p.push(`${obs.markedWithoutLines} marked enquiries with 0 lines`);
  if (obs.unmarkedForRun !== 0) p.push(`${obs.unmarkedForRun} enquiries of this run without the marker or TEST_PHONE`);
  if (obs.orphanLines !== 0) p.push(`${obs.orphanLines} lines point at a missing enquiry`);
  if (obs.orphanOutbox !== 0) p.push(`${obs.orphanOutbox} outbox rows point at a missing enquiry`);
  if (!obs.unclaimed || !obs.unclaimed.ok) p.push(`outbox not unclaimed: ${((obs.unclaimed && obs.unclaimed.problems) || []).join('; ')}`);
  return { pass: p.length === 0, problems: p };
}

// --- Recovery (Safeguard 3, approval condition 3) --------------------------------------------------------------------
// Inputs come from recoveryScan (all as ids and booleans; no names or phones leave the database):
//   enquiries: [{id, client_request_id, has_marker, has_phone}], lines: [{id, intake_id}], events: [{id, aggregate_id,
//   status, attempt_count, deferred}], attempts: [{id, event_id}], emailDeliveries: [{id, entity_id}]
function buildRecoveryPlan({ journal, enquiries, lines, events, attempts, emailDeliveries }) {
  const jIds = journal.intakeIds;
  const byId = new Map(enquiries.map((e) => [e.id, e]));
  const targets = enquiries.filter((e) => jIds.has(e.id) && e.has_marker === true && e.has_phone === true);
  const mismatches = enquiries.filter((e) => jIds.has(e.id) && !(e.has_marker === true && e.has_phone === true));
  const unjournaled = enquiries.filter((e) => !jIds.has(e.id));
  const alreadyGone = [...jIds].filter((id) => !byId.has(id)).sort();
  const tSet = new Set(targets.map((e) => e.id));
  const tLines = lines.filter((l) => tSet.has(l.intake_id));
  const lSet = new Set(tLines.map((l) => l.id));
  const tEvents = events.filter((ev) => tSet.has(ev.aggregate_id) || lSet.has(ev.aggregate_id));
  const eSet = new Set(tEvents.map((ev) => ev.id));
  const tAttempts = attempts.filter((a) => eSet.has(a.event_id));
  const linkedEmail = emailDeliveries.filter((d) => tSet.has(d.entity_id));
  const orphanEvents = events.filter((ev) => jIds.has(ev.aggregate_id) && !byId.has(ev.aggregate_id));
  const ids = (rows) => rows.map((r) => r.id).sort();
  const plan = {
    targets: { enquiries: ids(targets), lines: ids(tLines), events: ids(tEvents), attempts: ids(tAttempts) },
    reported: { unjournaled: ids(unjournaled), orphanEvents: ids(orphanEvents), emailDeliveries: ids(linkedEmail) },
    mismatches: ids(mismatches),
    alreadyGone,
    allDeferred: tEvents.every((ev) => ev.status === 'PENDING' && Number(ev.attempt_count) === 0 && ev.deferred === true),
    blockers: [],
  };
  if (mismatches.length) plan.blockers.push('a journal id whose row lacks the marker name or TEST_PHONE (mismatch)');
  if (linkedEmail.length) plan.blockers.push('email deliveries are linked to a target enquiry');
  plan.hash = targetHash(plan.targets);
  return plan;
}

function targetHash(targets) {
  const list = [];
  for (const [table, ids] of Object.entries({ enquiry: targets.enquiries, line: targets.lines, event: targets.events, attempt: targets.attempts })) {
    for (const id of ids) list.push(`${table}:${id}`);
  }
  list.sort();
  return crypto.createHash('sha256').update(list.join('\n')).digest('hex');
}

// The --confirm check: the hash the owner copied from the dry run must equal the hash of the targets found now.
function checkConfirm(plan, confirm) {
  if (plan.blockers.length) return { ok: false, reason: `apply blocked: ${plan.blockers.join('; ')}` };
  if (typeof confirm !== 'string' || confirm !== plan.hash) {
    return { ok: false, reason: 'the targets changed since the dry run (or --confirm is wrong): run --recover again and use its new SHA-256' };
  }
  return { ok: true };
}

// Inside the delete transaction, after SELECT ... FOR UPDATE: every row must still be exactly the planned target.
// locked: { enquiries: [{id, has_marker, has_phone}], lines: [{id, intake_id}], events: [{id, aggregate_id}],
//           attempts: [{id, event_id}], emailDeliveries: n }
function revalidateLocked(plan, locked) {
  const p = [];
  const sameSet = (a, b) => {
    const sa = [...a].sort(); const sb = [...b].sort();
    return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
  };
  const tE = new Set(plan.targets.enquiries);
  const tL = new Set(plan.targets.lines);
  const tEv = new Set(plan.targets.events);
  if (!sameSet(locked.enquiries.map((r) => r.id), plan.targets.enquiries)) p.push('enquiry targets changed');
  for (const r of locked.enquiries) if (!(r.has_marker === true && r.has_phone === true)) p.push(`enquiry ${r.id} lacks the marker or TEST_PHONE`);
  if (!sameSet(locked.lines.map((r) => r.id), plan.targets.lines)) p.push('line targets changed');
  for (const r of locked.lines) if (!tE.has(r.intake_id)) p.push(`line ${r.id} does not belong to a target enquiry`);
  if (!sameSet(locked.events.map((r) => r.id), plan.targets.events)) p.push('outbox targets changed');
  for (const r of locked.events) if (!tE.has(r.aggregate_id) && !tL.has(r.aggregate_id)) p.push(`outbox row ${r.id} does not belong to a target`);
  if (!sameSet(locked.attempts.map((r) => r.id), plan.targets.attempts)) p.push('attempt targets changed');
  for (const r of locked.attempts) if (!tEv.has(r.event_id)) p.push(`attempt ${r.id} does not belong to a target event`);
  if (Number(locked.emailDeliveries) !== 0) p.push('email deliveries are linked to a target enquiry');
  return { ok: p.length === 0, problems: p };
}

function checkDeleteCount(table, rowCount, expected) {
  return rowCount === expected ? null : `${table}: deleted ${rowCount}, expected ${expected}`;
}

// --- Output ---------------------------------------------------------------------------------------------------------
// Every printed line goes through redact(): tracking codes (by pattern), the test phones and every intake number and
// tracking code the run has seen (registered in `secrets`) are replaced, so they can never reach the console or file.
function redact(line, secrets = new Set()) {
  let out = String(line).replace(TRACKING_RE, '[redacted]').replace(TEST_NUMBER_RE, '[redacted]');
  for (const s of [...secrets, TEST_PHONE, TEST_PHONE_ALT]) if (s) out = out.split(s).join('[redacted]');
  return out;
}

function formatCaseLine(caseNo, verdict, f) {
  const parts = [`CASE ${caseNo} ${verdict.pass ? 'PASS' : 'FAIL'}`];
  if (f.a !== undefined) parts.push(`a=${f.a}`);
  if (f.b !== undefined) parts.push(`b=${f.b}`);
  if (verdict.same !== null && verdict.same !== undefined) parts.push(`same=${verdict.same}`);
  if (f.waited !== undefined) parts.push(`waited=${f.waited === null ? 'skipped' : f.waited}`);
  parts.push(`enquiries=${f.enquiries}`, `lines=${f.lines}`, `outbox=${outboxText(f.outbox)}`, `outbox_unclaimed=${f.unclaimed}`);
  if (!verdict.pass) parts.push(`problems=${verdict.problems.join('; ')}`);
  return parts.join(' ');
}

const outcomeText = (r) => (!r ? 'none' : r.error ? `ERROR(${r.error})` : r.outcome || 'unknown');

// A short, value-free description of a database error: SQLSTATE and the first line of the message only (the DETAIL,
// which can contain the failing row, is never used).
function errorText(e) {
  return `${(e && e.code) || 'ERROR'} ${String((e && e.message) || '').split('\n')[0].slice(0, 160)}`;
}

function today(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------------
// Database steps. Each takes a client with query(sql, params) -> { rows, rowCount } (pg Client, or a PGlite adapter in
// the local evidence harness). Parameters: $marker = MARKER_NAME, $phone = TEST_PHONE.
// ---------------------------------------------------------------------------------------------------------------------
const CUR_XID = '(pg_catalog.pg_current_xact_id()::text::bigint % 4294967296)::text::xid';

const SQL = {
  leftovers: `SELECT count(*) FILTER (WHERE contact_phone = $2)::int AS marked, count(*)::int AS marker_name
                FROM public.web_intakes WHERE contact_name = $1`,
  submitExists: `SELECT to_regprocedure('public.submit_web_intake(jsonb,jsonb,uuid,text)') IS NOT NULL AS ok`,
  claimDef: `SELECT pg_catalog.pg_get_functiondef('public.claim_outbound_events(integer,text[])'::regprocedure) AS def`,
  outboxFunctions: `SELECT n.nspname AS schema, p.proname AS name, p.prosrc AS src
                      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                     WHERE p.prosrc ILIKE '%outbound_events%' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                     ORDER BY 1, 2`,
  outboxTriggers: `SELECT t.tgname AS name FROM pg_catalog.pg_trigger t
                    WHERE t.tgrelid = 'public.outbound_events'::regclass AND NOT t.tgisinternal`,
  submit: `SELECT public.submit_web_intake($1::jsonb, $2::jsonb, $3::uuid, $4::text) AS r`,
  activity: `SELECT state, wait_event_type, wait_event, (query = '<insufficient privilege>') AS hidden
               FROM pg_catalog.pg_stat_activity WHERE pid = $1`,
  tableCounts: `SELECT (SELECT count(*) FROM public.outbound_events)::int AS outbound_events,
                       (SELECT count(*) FROM public.outbound_event_attempts)::int AS outbound_event_attempts,
                       (SELECT count(*) FROM public.email_deliveries)::int AS email_deliveries,
                       (SELECT count(*) FROM public.email_delivery_attempts)::int AS email_delivery_attempts`,
  // Rows written by the current transaction (xmin = its xid), per table.
  xactRows: `SELECT (SELECT count(*) FROM public.web_intakes WHERE xmin = ${CUR_XID})::int AS web_intakes,
                    (SELECT count(*) FROM public.outbound_events WHERE xmin = ${CUR_XID})::int AS outbound_events,
                    (SELECT count(*) FROM public.outbound_events WHERE xmin = ${CUR_XID} AND NOT (aggregate_id = ANY($1::uuid[])))::int AS foreign_events,
                    (SELECT count(*) FROM public.outbound_events WHERE xmin = ${CUR_XID}
                        AND next_attempt_at <= now() + ${MIN_DEFER_SQL_INTERVAL})::int AS undeferred_events,
                    (SELECT count(*) FROM public.outbound_event_attempts WHERE xmin = ${CUR_XID})::int AS outbound_event_attempts,
                    (SELECT count(*) FROM public.email_deliveries WHERE xmin = ${CUR_XID})::int AS email_deliveries,
                    (SELECT count(*) FROM public.email_delivery_attempts WHERE xmin = ${CUR_XID})::int AS email_delivery_attempts`,
  ownIntakeIds: `SELECT id, (matched_customer_id IS NULL) AS matched_null FROM public.web_intakes
                  WHERE client_request_id = $1 AND xmin = ${CUR_XID}`,
  lineIds: `SELECT id, intake_id FROM public.web_intake_items WHERE intake_id = ANY($1::uuid[]) ORDER BY id`,
  defer: `UPDATE public.outbound_events SET next_attempt_at = now() + ${DEFER_SQL_INTERVAL} WHERE aggregate_id = ANY($1::uuid[])`,
  outboxByType: `SELECT event_type, count(*)::int AS n FROM public.outbound_events WHERE aggregate_id = ANY($1::uuid[]) GROUP BY 1`,
  outboxRows: `SELECT id, status, attempt_count, (next_attempt_at > now() + ${MIN_DEFER_SQL_INTERVAL}) AS deferred
                 FROM public.outbound_events WHERE aggregate_id = ANY($1::uuid[])`,
  sideRows: `SELECT (SELECT count(*) FROM public.outbound_event_attempts a JOIN public.outbound_events e ON e.id = a.event_id
                      WHERE e.aggregate_id = ANY($1::uuid[]))::int AS attempts,
                    (SELECT count(*) FROM public.email_deliveries d WHERE d.entity_id = ANY($1::uuid[]))::int AS email_deliveries,
                    (SELECT count(*) FROM public.email_delivery_attempts x JOIN public.email_deliveries d ON d.id = x.delivery_id
                      WHERE d.entity_id = ANY($1::uuid[]))::int AS email_attempts`,
  caseEnquiries: `SELECT id, (intake_number = $2) AS is_a, (intake_number = $3) AS is_b, (request_fingerprint = $4) AS fp_is_a
                    FROM public.web_intakes WHERE client_request_id = $1`,
  remnants: `SELECT (SELECT count(*) FROM public.web_intakes WHERE id = ANY($1::uuid[]) OR intake_number = $2)::int AS enquiries,
                    (SELECT count(*) FROM public.web_intake_items WHERE intake_id = ANY($1::uuid[]))::int AS lines,
                    (SELECT count(*) FROM public.outbound_events WHERE aggregate_id = ANY($1::uuid[]))::int AS outbox`,
  acrossAll: `SELECT
      (SELECT count(*) FROM public.web_intakes w WHERE w.client_request_id = ANY($1::uuid[]) AND w.contact_name = $3
          AND w.contact_phone = $4 AND NOT EXISTS (SELECT 1 FROM public.web_intake_items i WHERE i.intake_id = w.id))::int AS marked_without_lines,
      (SELECT count(*) FROM public.web_intakes w WHERE w.client_request_id = ANY($1::uuid[])
          AND NOT (w.contact_name = $3 AND w.contact_phone = $4))::int AS unmarked_for_run,
      (SELECT count(*) FROM public.web_intake_items i WHERE i.intake_id = ANY($2::uuid[])
          AND NOT EXISTS (SELECT 1 FROM public.web_intakes w WHERE w.id = i.intake_id))::int AS orphan_lines,
      (SELECT count(*) FROM public.outbound_events e WHERE e.aggregate_id = ANY($2::uuid[])
          AND NOT EXISTS (SELECT 1 FROM public.web_intakes w WHERE w.id = e.aggregate_id)
          AND NOT EXISTS (SELECT 1 FROM public.web_intake_items i WHERE i.id = e.aggregate_id))::int AS orphan_outbox`,
  runIntakeIds: `SELECT w.id FROM public.web_intakes w WHERE w.client_request_id = ANY($1::uuid[])
                   AND w.contact_name = $2 AND w.contact_phone = $3 ORDER BY w.id`,
  runIntakeIdsLocked: `SELECT w.id FROM public.web_intakes w WHERE w.client_request_id = ANY($1::uuid[])
                         AND w.contact_name = $2 AND w.contact_phone = $3 ORDER BY w.id FOR UPDATE`,
  deleteOutboxOf: `DELETE FROM public.outbound_events WHERE aggregate_id = ANY($1::uuid[])`,
  deleteLinesOf: `DELETE FROM public.web_intake_items WHERE intake_id = ANY($1::uuid[])`,
  deleteIntakes: `DELETE FROM public.web_intakes WHERE id = ANY($1::uuid[])`,
  zeroLeft: `SELECT (SELECT count(*) FROM public.web_intakes WHERE contact_name = $1)::int AS marked_any_phone,
                    (SELECT count(*) FROM public.web_intakes WHERE id = ANY($2::uuid[]) OR client_request_id = ANY($3::uuid[]))::int AS enquiries,
                    (SELECT count(*) FROM public.web_intake_items WHERE intake_id = ANY($2::uuid[]))::int AS lines,
                    (SELECT count(*) FROM public.outbound_events WHERE aggregate_id = ANY($4::uuid[]))::int AS outbox`,
  // Recovery scan: by the marker name (any phone, to report rows that lack TEST_PHONE) and by every journal id.
  scanEnquiries: `SELECT id, client_request_id, (contact_name = $1) AS has_marker, (contact_phone = $2) AS has_phone,
                         floor(extract(epoch FROM now() - created_at) / 86400)::int AS age_days
                    FROM public.web_intakes
                   WHERE contact_name = $1 OR id = ANY($3::uuid[]) OR client_request_id = ANY($4::uuid[]) ORDER BY id`,
  scanLines: `SELECT id, intake_id FROM public.web_intake_items WHERE intake_id = ANY($1::uuid[]) ORDER BY id`,
  scanEvents: `SELECT id, aggregate_id, status, attempt_count, (next_attempt_at > now() + ${MIN_DEFER_SQL_INTERVAL}) AS deferred
                 FROM public.outbound_events WHERE aggregate_id = ANY($1::uuid[]) ORDER BY id`,
  scanAttempts: `SELECT id, event_id FROM public.outbound_event_attempts WHERE event_id = ANY($1::uuid[]) ORDER BY id`,
  scanEmail: `SELECT id, entity_id FROM public.email_deliveries WHERE entity_id = ANY($1::uuid[]) ORDER BY id`,
  lockEnquiries: `SELECT id, (contact_name = $2) AS has_marker, (contact_phone = $3) AS has_phone
                    FROM public.web_intakes WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
  lockLines: `SELECT id, intake_id FROM public.web_intake_items WHERE intake_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
  lockEvents: `SELECT id, aggregate_id FROM public.outbound_events WHERE aggregate_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
  lockAttempts: `SELECT id, event_id FROM public.outbound_event_attempts WHERE event_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
  countEmail: `SELECT count(*)::int AS n FROM public.email_deliveries WHERE entity_id = ANY($1::uuid[])`,
  deleteAttemptsById: `DELETE FROM public.outbound_event_attempts WHERE id = ANY($1::uuid[])`,
  deleteEventsById: `DELETE FROM public.outbound_events WHERE id = ANY($1::uuid[])`,
  deleteLinesById: `DELETE FROM public.web_intake_items WHERE id = ANY($1::uuid[])`,
  deleteIntakesById: `DELETE FROM public.web_intakes WHERE id = ANY($1::uuid[])`,
  recoveryZeroLeft: `SELECT (SELECT count(*) FROM public.web_intakes WHERE id = ANY($1::uuid[]))::int AS enquiries,
                            (SELECT count(*) FROM public.web_intake_items WHERE id = ANY($2::uuid[]) OR intake_id = ANY($1::uuid[]))::int AS lines,
                            (SELECT count(*) FROM public.outbound_events WHERE id = ANY($3::uuid[]) OR aggregate_id = ANY($1::uuid[]))::int AS events,
                            (SELECT count(*) FROM public.outbound_event_attempts WHERE id = ANY($4::uuid[]))::int AS attempts`,
};

class Abort extends Error {}

async function countLeftovers(db) {
  const r = (await db.query(SQL.leftovers, [MARKER_NAME, TEST_PHONE])).rows[0];
  return { marked: Number(r.marked), markerName: Number(r.marker_name) };
}

async function readOutboxCode(db) {
  let claimDef = null;
  try { claimDef = (await db.query(SQL.claimDef)).rows[0].def; } catch { claimDef = null; }
  const functions = (await db.query(SQL.outboxFunctions)).rows;
  let outboxTriggers;
  try { outboxTriggers = (await db.query(SQL.outboxTriggers)).rows; } catch { outboxTriggers = [{ name: '(cannot read)' }]; }
  return { claimDef, functions, outboxTriggers };
}

async function callSubmit(db, sub) {
  const r = (await db.query(SQL.submit, [JSON.stringify(sub.intake), JSON.stringify(sub.items), sub.clientRequestId, sub.fingerprint])).rows[0].r;
  return typeof r === 'string' ? JSON.parse(r) : r;
}

async function outboxProof(db, ids) {
  const events = (await db.query(SQL.outboxRows, [ids])).rows;
  const side = (await db.query(SQL.sideRows, [ids])).rows[0];
  const byType = {};
  for (const row of (await db.query(SQL.outboxByType, [ids])).rows) byType[row.event_type] = Number(row.n);
  const unclaimed = checkOutboxUnclaimed({ events, attemptRows: side.attempts, emailDeliveries: side.email_deliveries, emailAttempts: side.email_attempts });
  return { byType, unclaimed, eventCount: events.length };
}

// In the caller's open transaction, before its COMMIT: find what this transaction created for clientRequestId,
// journal the ids (flushed), defer every one of its outbox rows by 30 days, and prove that nothing this transaction
// wrote to the outbox tables is claimable or unlinked. Throws Abort (the caller then rolls back) on any difference.
// expectNew: this transaction's call returned NEW, so exactly 1 enquiry of its own must exist (else exactly 0).
async function prepareCommit(db, { journal, caseNo, role, clientRequestId, expectedOutboxTotal, expectNew }) {
  const own = (await db.query(SQL.ownIntakeIds, [clientRequestId])).rows;
  if (own.length !== (expectNew ? 1 : 0)) throw new Abort(`${role} created ${own.length} enquiries, expected ${expectNew ? 1 : 0}`);
  const intakeIds = own.map((r) => r.id);
  const lineIds = intakeIds.length ? (await db.query(SQL.lineIds, [intakeIds])).rows.map((r) => r.id) : [];
  const linked = [...intakeIds, ...lineIds];
  journal.append({ case: caseNo, role, phase: 'pre-commit', clientRequestId, intakeIds });
  const deferred = linked.length ? (await db.query(SQL.defer, [linked])).rowCount : 0;
  const x = (await db.query(SQL.xactRows, [linked])).rows[0];
  const problems = [];
  if (x.web_intakes !== intakeIds.length) problems.push('unexpected enquiry rows in this transaction');
  if (x.foreign_events !== 0) problems.push('an outbox row of this transaction is not linked to its enquiry');
  if (x.undeferred_events !== 0) problems.push('an outbox row of this transaction is not deferred');
  if (x.outbound_events !== deferred) problems.push('outbox rows of this transaction differ from the deferred rows');
  if (x.outbound_event_attempts || x.email_deliveries || x.email_delivery_attempts) problems.push('this transaction wrote to another outbox table');
  if (expectedOutboxTotal !== null && intakeIds.length && deferred !== expectedOutboxTotal) problems.push(`deferred ${deferred} outbox rows, expected ${expectedOutboxTotal}`);
  if (problems.length) throw new Abort(`${role} before COMMIT: ${problems.join('; ')}`);
  return { intakeIds, lineIds, deferred };
}

async function commitWithJournal(db, ctx, { caseNo, role, clientRequestId, expectedOutboxTotal, expectNew }) {
  const prep = await prepareCommit(db, { journal: ctx.journal, caseNo, role, clientRequestId, expectedOutboxTotal, expectNew });
  await db.query('COMMIT');
  ctx.journal.append({ case: caseNo, role, phase: 'committed', clientRequestId, intakeIds: prep.intakeIds });
  for (const id of prep.intakeIds) ctx.createdIds.add(id);
  for (const id of prep.lineIds) ctx.createdLineIds.add(id);
  return prep;
}

// Control case 0 (rolled back): one NEW submit with 2 lines. Records expectedOutbox, runs the outbox-table preflight
// (which tables gain rows) and rehearses the deferral. Nothing is committed.
async function runControlCase(db, { runId }) {
  const sub = buildSubmission({ intakeNumber: `R1CT-${runId.slice(0, 8)}-0A`, clientRequestId: crypto.randomUUID() });
  const obs = { clientRequestId: sub.clientRequestId };
  await db.query('BEGIN');
  try {
    const before = (await db.query(SQL.tableCounts)).rows[0];
    try { obs.result = await callSubmit(db, sub); } catch (e) { obs.result = { error: e.code || 'ERROR' }; obs.errorText = errorText(e); }
    if (isNew(obs.result)) {
      const own = (await db.query(SQL.ownIntakeIds, [sub.clientRequestId])).rows;
      const intakeIds = own.map((r) => r.id);
      obs.matchedCustomerIsNull = own.length === 1 && own[0].matched_null === true;
      const lineIds = (await db.query(SQL.lineIds, [intakeIds])).rows.map((r) => r.id);
      obs.lines = lineIds.length;
      const linked = [...intakeIds, ...lineIds];
      const after = (await db.query(SQL.tableCounts)).rows[0];
      obs.gained = {};
      for (const t of OUTBOX_TABLES) obs.gained[t] = Number(after[t]) - Number(before[t]);
      const x0 = (await db.query(SQL.xactRows, [linked])).rows[0];
      for (const t of ['outbound_event_attempts', 'email_deliveries', 'email_delivery_attempts']) obs.gained[t] = Math.max(obs.gained[t], x0[t]);
      obs.xactOutbox = x0.outbound_events;
      obs.deferredRows = (await db.query(SQL.defer, [linked])).rowCount;
      const proof = await outboxProof(db, linked);
      obs.outbox = proof.byType;
      obs.linkedOutbox = proof.eventCount;
      obs.unclaimed = proof.unclaimed;
    }
  } finally {
    await db.query('ROLLBACK'); // always: case 0 never commits
  }
  obs.verdict = evaluateControlCase(obs);
  return obs;
}

// Normal-end cleanup (finally): outbox rows, then lines, then enquiries, only rows of this run that carry the marker
// and TEST_PHONE; then verify 0 marked enquiries, 0 lines and 0 outbox rows remain.
async function cleanupRun(db, { runCrids, knownIds }) {
  const result = { ids: [], deleted: {}, left: null, pass: false };
  await db.query('BEGIN');
  try {
    const ids = (await db.query(SQL.runIntakeIdsLocked, [runCrids, MARKER_NAME, TEST_PHONE])).rows.map((r) => r.id);
    const lineIds = ids.length ? (await db.query(SQL.lineIds, [ids])).rows.map((r) => r.id) : [];
    result.ids = ids;
    result.deleted.outbox = (await db.query(SQL.deleteOutboxOf, [[...ids, ...lineIds]])).rowCount;
    result.deleted.lines = (await db.query(SQL.deleteLinesOf, [ids])).rowCount;
    result.deleted.enquiries = (await db.query(SQL.deleteIntakes, [ids])).rowCount;
    await db.query('COMMIT');
    result.lineIds = lineIds;
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    result.error = errorText(e);
  }
  const allIds = [...new Set([...result.ids, ...knownIds])];
  const allLinked = [...new Set([...allIds, ...(result.lineIds || [])])];
  result.left = (await db.query(SQL.zeroLeft, [MARKER_NAME, allIds, runCrids, allLinked])).rows[0];
  result.pass = !result.error && result.left.marked_any_phone === 0 && result.left.enquiries === 0
    && result.left.lines === 0 && result.left.outbox === 0;
  return result;
}

// Recovery scan (read-only): leftovers by the marker and by every journal id, unioned, as ids and booleans only.
async function recoveryScan(db, journal) {
  const enquiries = (await db.query(SQL.scanEnquiries, [MARKER_NAME, TEST_PHONE, [...journal.intakeIds], [...journal.clientRequestIds]])).rows;
  const eIds = enquiries.map((e) => e.id);
  const lines = (await db.query(SQL.scanLines, [eIds])).rows;
  const aggregateIds = [...new Set([...eIds, ...lines.map((l) => l.id), ...journal.intakeIds])];
  const events = (await db.query(SQL.scanEvents, [aggregateIds])).rows;
  const attempts = (await db.query(SQL.scanAttempts, [events.map((e) => e.id)])).rows;
  const emailDeliveries = (await db.query(SQL.scanEmail, [eIds])).rows;
  const plan = buildRecoveryPlan({ journal, enquiries, lines, events, attempts, emailDeliveries });
  plan.oldestAgeDays = enquiries.reduce((m, e) => Math.max(m, Number(e.age_days) || 0), 0);
  return plan;
}

// --recover --apply: one transaction; lock and re-validate every target, delete attempts -> events -> lines ->
// enquiries by exact ids with row counts compared to the plan; any difference -> ROLLBACK, nothing deleted.
async function applyRecovery(db, plan) {
  const t = plan.targets;
  await db.query('BEGIN');
  try {
    const locked = {
      enquiries: (await db.query(SQL.lockEnquiries, [t.enquiries, MARKER_NAME, TEST_PHONE])).rows,
      lines: (await db.query(SQL.lockLines, [t.enquiries])).rows,
      events: (await db.query(SQL.lockEvents, [[...t.enquiries, ...t.lines]])).rows,
      attempts: (await db.query(SQL.lockAttempts, [t.events])).rows,
      emailDeliveries: Number((await db.query(SQL.countEmail, [t.enquiries])).rows[0].n),
    };
    const v = revalidateLocked(plan, locked);
    if (!v.ok) throw new Abort(`re-validation failed: ${v.problems.join('; ')}`);
    const problems = [
      checkDeleteCount('outbound_event_attempts', (await db.query(SQL.deleteAttemptsById, [t.attempts])).rowCount, t.attempts.length),
      checkDeleteCount('outbound_events', (await db.query(SQL.deleteEventsById, [t.events])).rowCount, t.events.length),
      checkDeleteCount('web_intake_items', (await db.query(SQL.deleteLinesById, [t.lines])).rowCount, t.lines.length),
      checkDeleteCount('web_intakes', (await db.query(SQL.deleteIntakesById, [t.enquiries])).rowCount, t.enquiries.length),
    ].filter(Boolean);
    if (problems.length) throw new Abort(`delete counts differ: ${problems.join('; ')}`);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    return { applied: false, reason: e instanceof Abort ? e.message : errorText(e) };
  }
  const left = (await db.query(SQL.recoveryZeroLeft, [t.enquiries, t.lines, t.events, t.attempts])).rows[0];
  const pass = left.enquiries === 0 && left.lines === 0 && left.events === 0 && left.attempts === 0;
  return { applied: true, left, pass };
}

function formatRecoveryPlan(plan) {
  const out = [];
  const t = plan.targets;
  out.push(`RECOVERY TARGETS enquiries=${t.enquiries.length} lines=${t.lines.length} outbound_events=${t.events.length} attempts=${t.attempts.length}`);
  for (const [k, ids] of Object.entries(t)) for (const id of ids) out.push(`  target ${k} ${id}`);
  out.push(`RECOVERY SHA-256 ${plan.hash}`);
  out.push(plan.allDeferred
    ? 'RECOVERY the target test events are PENDING, never attempted and deferred 29+ days: none can fire before recovery'
    : 'RECOVERY WARNING: not every target event is PENDING / unattempted / deferred: check them now');
  for (const id of plan.reported.unjournaled) out.push(`  REPORTED (not in any journal, not deleted; needs a separate owner decision) enquiry ${id}`);
  for (const id of plan.reported.orphanEvents) out.push(`  REPORTED (outbox row of a journal id whose enquiry is gone, not deleted) event ${id}`);
  for (const id of plan.reported.emailDeliveries) out.push(`  REPORTED email delivery linked to a target ${id}`);
  for (const id of plan.mismatches) out.push(`  MISMATCH journal id without the marker or TEST_PHONE: enquiry ${id}`);
  for (const id of plan.alreadyGone) out.push(`  journal id already absent: ${id}`);
  if (plan.oldestAgeDays > 25) out.push(`RECOVERY URGENT: the oldest leftover is ${plan.oldestAgeDays} days old; test events become due after 30 days`);
  out.push(plan.blockers.length ? `RECOVERY APPLY BLOCKED: ${plan.blockers.join('; ')}` : 'RECOVERY apply possible with --recover --apply --confirm <the SHA-256 above>');
  return out;
}

module.exports = {
  REVIEWED_CONSUMER_SHA256, bodySha256, MARKER_NAME, TEST_PHONE, TEST_PHONE_ALT, INTAKE_KEYS, ITEM_KEYS, OUTBOX_CONSUMERS, OUTBOX_INSERT_ONLY, VISIBILITY_MESSAGE,
  OUTBOX_DIFFERS_MESSAGE, DEFAULT_EVIDENCE_DIR, SQL, Abort,
  parseArgs, resolveEvidenceDir, guardUrl, urlPort, POOLER_PORT, SESSION_SETTINGS, connectionOptions, settingsMismatches, verifySessionSettings, fingerprintOf, buildItems, buildSubmission,
  sanitizeJournalEntry, journalPath, createJournal, readJournals,
  checkOutboxCode, lockVisibilityVerdict, pollForLockWait, checkOutboxUnclaimed, outboxEqual, sameResult,
  evaluateControlCase, evaluateCase, evaluateAcrossAll,
  buildRecoveryPlan, targetHash, checkConfirm, revalidateLocked, checkDeleteCount,
  redact, formatCaseLine, formatRecoveryPlan, errorText, today,
  countLeftovers, readOutboxCode, callSubmit, outboxProof, prepareCommit, commitWithJournal, runControlCase,
  cleanupRun, recoveryScan, applyRecovery,
  get CASES() { return CASES; }, get runRaceCase() { return runRaceCase; },
};

// ---------------------------------------------------------------------------------------------------------------------
// Runner (staging only; never run by the tests)
// ---------------------------------------------------------------------------------------------------------------------
const CASES = [
  { n: 1, aEnds: 'COMMIT', b: { itemsVariant: 'standard' } },
  { n: 2, aEnds: 'COMMIT', b: { itemsVariant: 'other', phone: TEST_PHONE_ALT } },
  { n: 3, aEnds: 'ROLLBACK', b: { itemsVariant: 'standard' } },
  // Case 4: a failed attempt never blocks a retry. PostgreSQL aborts A's transaction (and drops its locks) when A's
  // call raises, so B must finish WITHOUT waiting while A is still open in the aborted state; then A rolls back.
  { n: 4, aEnds: 'ROLLBACK', aFailsBNoWait: true, a: { itemsVariant: 'failing' }, b: { itemsVariant: 'standard' } },
  { n: 5, aEnds: 'COMMIT', bAfterACommit: true, b: { itemsVariant: 'standard' } },
];

async function runRaceCase(ctx, spec) {
  const { A, B, C } = ctx;
  const n = spec.n;
  const crid = crypto.randomUUID();
  ctx.runCrids.push(crid);
  const aSub = buildSubmission({ intakeNumber: `R1CT-${ctx.runId.slice(0, 8)}-${n}A`, clientRequestId: crid, ...(spec.a || {}) });
  const bSub = buildSubmission({ intakeNumber: `R1CT-${ctx.runId.slice(0, 8)}-${n}B`, clientRequestId: crid, ...(spec.b || {}) });
  ctx.secrets.add(aSub.intake.intake_number);
  ctx.secrets.add(bSub.intake.intake_number);
  const expectedTotal = Object.values(ctx.expectedOutbox).reduce((s, v) => s + v, 0);
  const obs = { waited: false, aIds: [] };
  let aOpen = false; let bOpen = false; let bPending = null;
  ctx.journal.append({ case: n, role: 'A', phase: 'begin', clientRequestId: crid });
  ctx.journal.append({ case: n, role: 'B', phase: 'begin', clientRequestId: crid });
  try {
    // Case 4 needs A's pid to see A's state later; A cannot run queries once its transaction is aborted.
    const aPid = spec.aFailsBNoWait ? (await A.query('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0].pid : null;
    await A.query('BEGIN'); aOpen = true;
    try { obs.a = await callSubmit(A, aSub); } catch (e) { obs.a = { error: e.code || 'ERROR' }; }
    if (obs.a && obs.a.trackingCode) ctx.secrets.add(obs.a.trackingCode);
    if (isNew(obs.a)) obs.aIds = (await A.query(SQL.ownIntakeIds, [crid])).rows.map((r) => r.id);
    if (spec.bAfterACommit) {
      await commitWithJournal(A, ctx, { caseNo: n, role: 'A', clientRequestId: crid, expectedOutboxTotal: expectedTotal, expectNew: isNew(obs.a) }); aOpen = false;
      await B.query('BEGIN'); bOpen = true;
      obs.b = await callSubmit(B, bSub);
      obs.waited = null; // the poll is skipped: B is sent after A committed
    } else if (spec.aFailsBNoWait) {
      // A's call has raised; A stays open in the aborted state. B must finish on its own, before A ends.
      if (!(obs.a && obs.a.error)) throw new Abort('A did not raise');
      await B.query('BEGIN'); bOpen = true;
      bPending = callSubmit(B, bSub).then((r) => ({ r }), (e) => ({ e }));
      let timer;
      const timeout = new Promise((r) => { timer = setTimeout(() => r(null), ctx.noWaitTimeoutMs ?? NO_WAIT_TIMEOUT_MS); });
      const br = await Promise.race([bPending, timeout]);
      clearTimeout(timer);
      if (br === null) { obs.waited = true; throw new Abort('B waited on the failed A'); }
      bPending = null;
      obs.waited = false;
      obs.b = br.e ? { error: br.e.code || 'ERROR' } : br.r;
      // C confirms A was still open and aborted at that moment (fail-closed: no row, hidden or another state = false).
      const aSample = (await C.query(SQL.activity, [aPid])).rows[0];
      obs.aOpenAborted = Boolean(aSample && aSample.hidden !== true && aSample.state === 'idle in transaction (aborted)');
      if (!obs.aOpenAborted) throw new Abort('A was not still open (aborted) when B finished');
      await A.query('ROLLBACK'); aOpen = false;
    } else {
      await B.query('BEGIN'); bOpen = true;
      const bPid = (await B.query('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0].pid;
      bPending = callSubmit(B, bSub).then((r) => ({ r }), (e) => ({ e }));
      const seen = await pollForLockWait(async () => (await C.query(SQL.activity, [bPid])).rows[0], ctx.pollOptions || {});
      if (!seen.pass) throw new Abort(seen.reason);
      obs.waited = true;
      if (spec.aEnds === 'COMMIT') {
        await commitWithJournal(A, ctx, { caseNo: n, role: 'A', clientRequestId: crid, expectedOutboxTotal: expectedTotal, expectNew: isNew(obs.a) });
      } else {
        await A.query('ROLLBACK');
      }
      aOpen = false;
      const br = await bPending; bPending = null;
      obs.b = br.e ? { error: br.e.code || 'ERROR' } : br.r;
    }
    if (obs.b && obs.b.trackingCode) ctx.secrets.add(obs.b.trackingCode);
    // B: defer and commit if it created the enquiry; otherwise prove it wrote nothing and commit.
    await commitWithJournal(B, ctx, { caseNo: n, role: 'B', clientRequestId: crid, expectedOutboxTotal: isNew(obs.b) ? expectedTotal : 0, expectNew: isNew(obs.b) });
    bOpen = false;
  } catch (e) {
    obs.error = e instanceof Abort ? e.message : errorText(e);
  } finally {
    if (aOpen) await A.query('ROLLBACK').catch(() => {});
    if (bPending) await bPending;
    if (bOpen) await B.query('ROLLBACK').catch(() => {});
  }
  // C checks the committed state.
  const enquiries = (await C.query(SQL.caseEnquiries, [crid, aSub.intake.intake_number, bSub.intake.intake_number, aSub.fingerprint])).rows;
  const ids = enquiries.map((e) => e.id);
  const lineIds = ids.length ? (await C.query(SQL.lineIds, [ids])).rows.map((r) => r.id) : [];
  const proof = await outboxProof(C, [...ids, ...lineIds]);
  obs.enquiries = enquiries;
  obs.lines = lineIds.length;
  obs.outbox = proof.byType;
  obs.unclaimed = proof.unclaimed;
  if (n === 3 || n === 4) {
    const r = (await C.query(SQL.remnants, [obs.aIds, aSub.intake.intake_number])).rows[0];
    obs.aRemnants = { enquiries: r.enquiries, lines: r.lines, outbox: r.outbox };
  }
  for (const id of obs.aIds) ctx.knownIds.add(id);
  for (const id of ids) ctx.knownIds.add(id);
  const verdict = evaluateCase(n, obs, ctx.expectedOutbox);
  ctx.emit(formatCaseLine(n, verdict, { a: outcomeText(obs.a), b: outcomeText(obs.b), waited: obs.waited,
    enquiries: enquiries.length, lines: obs.lines, outbox: obs.outbox, unclaimed: proof.unclaimed.ok }));
  return verdict.pass;
}

async function lockVisibilityPreflight({ A, B, C }) {
  const key = crypto.randomBytes(8).readBigInt64BE().toString();
  let aOpen = false; let bOpen = false; let bPending = null;
  try {
    await A.query('BEGIN'); aOpen = true;
    await A.query('SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', [key]);
    await B.query('BEGIN'); bOpen = true;
    const bPid = (await B.query('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0].pid;
    bPending = B.query('SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', [key]).then(() => ({}), (e) => ({ e }));
    return await pollForLockWait(async () => (await C.query(SQL.activity, [bPid])).rows[0], { expectWaitEvent: 'advisory' });
  } finally {
    if (aOpen) await A.query('ROLLBACK').catch(() => {});
    if (bPending) await bPending;
    if (bOpen) await B.query('ROLLBACK').catch(() => {});
  }
}

async function connect(url, name) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false }, application_name: `r1-concurrency-${name}`, options: connectionOptions() });
  await c.connect();
  // A crashed run cannot hold locks or an open transaction for long; READ COMMITTED is checked, not assumed.
  // The settings are asked for twice (startup options, then SET) and then read back: a pooler that drops either is caught here.
  for (const [k, v] of Object.entries(SESSION_SETTINGS)) await c.query(`SET ${k} = '${v}'`);
  try { await verifySessionSettings(c, name); } catch (e) { await c.end().catch(() => {}); throw e; }
  const iso = (await c.query('SHOW transaction_isolation')).rows[0].transaction_isolation;
  if (iso !== 'read committed') throw new Abort(`connection ${name} is not READ COMMITTED`);
  return c;
}

function makeEmitter(secrets) {
  const lines = [];
  return {
    lines,
    emit(line) { const safe = redact(line, secrets); lines.push(safe); console.log(safe); },
  };
}

function writeEvidence(dir, header, lines) {
  const file = path.join(dir, `concurrency-${today()}.txt`);
  fs.appendFileSync(file, [...header, ...lines, ''].join('\n'));
  return file;
}

async function mainRun(url, opts, dir) {
  const runId = crypto.randomUUID();
  const secrets = new Set();
  const { lines, emit } = makeEmitter(secrets);
  const ctx = { runId, secrets, emit, runCrids: [], knownIds: new Set(), createdIds: new Set(), createdLineIds: new Set(),
    expectedOutbox: null, journal: createJournal(dir, runId) };
  const header = [`=== concurrency run ${runId} ${new Date().toISOString()}`,
    `owner note on services using the staging database: ${redact(opts.stagingServices.trim(), secrets)}`];
  let ok = false;
  const clients = [];
  try {
    ctx.A = await connect(url, 'A'); clients.push(ctx.A);
    ctx.B = await connect(url, 'B'); clients.push(ctx.B);
    ctx.C = await connect(url, 'C'); clients.push(ctx.C);
    const left = await countLeftovers(ctx.C);
    emit(`PREFLIGHT LEFTOVERS ${left.markerName}`);
    if (left.markerName !== 0) {
      throw new Abort(`${left.markerName} leftover marked enquiries from an earlier run: run --recover (see RECOVERY.md) first`);
    }
    if (!(await ctx.C.query(SQL.submitExists)).rows[0].ok) throw new Abort('submit_web_intake is not on this database');
    const code = checkOutboxCode(await readOutboxCode(ctx.C));
    if (!code.ok) throw new Abort(`${OUTBOX_DIFFERS_MESSAGE}: ${code.problems.join('; ')}`);
    emit('PREFLIGHT OUTBOX-CODE PASS');
    const vis = await lockVisibilityPreflight(ctx);
    if (!vis.pass) throw new Abort(VISIBILITY_MESSAGE);
    emit('PREFLIGHT LOCK-VISIBILITY PASS');
    const c0 = await runControlCase(ctx.A, { runId });
    if (!c0.verdict.pass) {
      emit(`CASE 0 FAIL problems=${c0.verdict.problems.join('; ')}${c0.errorText ? ' error=' + c0.errorText : ''}`);
      throw new Abort(c0.verdict.otherTables.length
        ? `PREFLIGHT OUTBOX-TABLES ${c0.verdict.otherTables.join(',')} gained rows: no deferral exists for them; revise the plan before running`
        : 'control case 0 failed');
    }
    if ((await ctx.C.query(SQL.caseEnquiries, [c0.clientRequestId, '', '', ''])).rows.length !== 0) throw new Abort('control case 0 left a row');
    emit('PREFLIGHT OUTBOX-TABLES outbound_events only');
    ctx.expectedOutbox = c0.outbox;
    emit(`CASE 0 PASS a=NEW rolled_back=true lines=${c0.lines} expected_outbox=${outboxText(c0.outbox)} outbox_unclaimed=${c0.unclaimed.ok}`);
    let all = true;
    for (const spec of CASES) {
      const pass = await runRaceCase(ctx, spec);
      if (!pass) { all = false; break; } // any failure stops the run; the finally block cleans up
    }
    if (all) {
      const known = [...new Set([...ctx.knownIds, ...ctx.createdIds])];
      const x = (await ctx.C.query(SQL.acrossAll, [ctx.runCrids, known, MARKER_NAME, TEST_PHONE])).rows[0];
      const proof = await outboxProof(ctx.C, [...known, ...ctx.createdLineIds]);
      const v = evaluateAcrossAll({ markedWithoutLines: x.marked_without_lines, unmarkedForRun: x.unmarked_for_run,
        orphanLines: x.orphan_lines, orphanOutbox: x.orphan_outbox, unclaimed: proof.unclaimed });
      emit(`ACROSS-ALL ${v.pass ? 'PASS' : 'FAIL'} outbox_unclaimed=${proof.unclaimed.ok}${v.pass ? '' : ' problems=' + v.problems.join('; ')}`);
      ok = v.pass;
    }
  } catch (e) {
    emit(`ABORT ${e instanceof Abort ? e.message : errorText(e)}`);
    ok = false;
  } finally {
    if (ctx.C && ctx.runCrids.length) {
      try {
        // Safeguard 1, checked again just before cleanup (on every path, also after a failed case).
        const pre = await outboxProof(ctx.C, [...ctx.createdIds, ...ctx.createdLineIds]);
        emit(`PRE-CLEANUP outbox_unclaimed=${pre.unclaimed.ok}${pre.unclaimed.ok ? '' : ' problems=' + pre.unclaimed.problems.join('; ')}`);
        if (!pre.unclaimed.ok) ok = false;
      } catch (e) {
        emit(`PRE-CLEANUP check failed ${errorText(e)}`);
        ok = false;
      }
      try {
        const r = await cleanupRun(ctx.C, { runCrids: ctx.runCrids, knownIds: [...ctx.knownIds, ...ctx.createdIds] });
        if (r.pass) emit(`CLEANUP PASS deleted enquiries=${r.deleted.enquiries} lines=${r.deleted.lines} outbox=${r.deleted.outbox}`);
        else {
          emit(`CLEANUP FAIL left=${JSON.stringify(r.left)}${r.error ? ' error=' + r.error : ''} ids=${r.ids.join(',')}`);
          emit(`run --recover (journal ${path.basename(ctx.journal.file)})`);
          ok = false;
        }
      } catch (e) {
        emit(`CLEANUP FAIL ${errorText(e)}: run --recover (journal ${path.basename(ctx.journal.file)})`);
        ok = false;
      }
    } else {
      emit('CLEANUP SKIPPED nothing was created');
    }
    for (const c of clients) await c.end().catch(() => {});
    const file = writeEvidence(dir, header, lines);
    console.log(`evidence: ${file}`);
  }
  return ok;
}

async function mainRecover(url, opts, dir) {
  const { lines, emit } = makeEmitter(new Set());
  const header = [`=== concurrency recovery ${opts.apply ? 'APPLY' : 'DRY RUN'} ${new Date().toISOString()}`];
  let ok = false;
  const { Client } = require('pg');
  const db = new Client({ connectionString: url, ssl: { rejectUnauthorized: false }, application_name: 'r1-concurrency-recover', options: connectionOptions() });
  try {
    await db.connect();
    for (const [k, v] of Object.entries(SESSION_SETTINGS)) await db.query(`SET ${k} = '${v}'`);
    await verifySessionSettings(db, 'recover');
    const journal = readJournals(dir);
    emit(`RECOVERY journals=${journal.files.length} journal_enquiry_ids=${journal.intakeIds.size}`);
    const plan = await recoveryScan(db, journal);
    for (const l of formatRecoveryPlan(plan)) emit(l);
    if (!opts.apply) {
      ok = true;
    } else {
      const c = checkConfirm(plan, opts.confirm);
      if (!c.ok) { emit(`RECOVERY REFUSED ${c.reason}`); }
      else {
        const r = await applyRecovery(db, plan);
        if (!r.applied) emit(`RECOVERY ROLLED BACK nothing deleted: ${r.reason}`);
        else {
          emit(`${r.pass ? 'CLEANUP PASS' : 'CLEANUP FAIL'} left=${JSON.stringify(r.left)} deleted enquiries=${plan.targets.enquiries.join(',') || 'none'}`);
          ok = r.pass;
        }
      }
    }
  } catch (e) {
    emit(`RECOVERY ERROR ${e instanceof Abort ? e.message : errorText(e)}`);
  } finally {
    await db.end().catch(() => {});
    const file = writeEvidence(dir, header, lines);
    console.log(`evidence: ${file}`);
  }
  return ok;
}

if (require.main === module) {
  (async () => {
    let opts;
    try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`Usage error: ${e.message}`); process.exit(1); }
    require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
    let url;
    try { url = guardUrl(process.env.STAGING_DATABASE_URL || ''); } catch (e) { console.error(e.message); process.exit(1); }
    const dir = resolveEvidenceDir(opts, process.env);
    if (!fs.existsSync(dir)) { console.error(`Evidence folder not found: ${dir} (use --evidence-dir)`); process.exit(1); }
    const ok = opts.recover ? await mainRecover(url, opts, dir) : await mainRun(url, opts, dir);
    process.exit(ok ? 0 : 1);
  })().catch((e) => { console.error('ERROR', errorText(e)); process.exit(1); });
}
