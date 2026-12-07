import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const guard = require('../scripts/staging-guard.cjs');
const m = require('../scripts/staging-concurrency-submit-intake.cjs');

const SCRIPT_FILE = path.join(__dirname, '..', 'scripts', 'staging-concurrency-submit-intake.cjs');
const RUNNER_FILE = path.join(__dirname, '..', 'scripts', 'run-staging-sql-test.cjs');
const MIGRATIONS = path.join(__dirname, '..', '..', 'supabase', 'migrations');
const R1_MIGRATION = path.join(MIGRATIONS, '20261210000000_marketplace_r1.sql');

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RUN = uuid(999);
const HASH = 'a'.repeat(64);

// ---------------------------------------------------------------------------------------------------------------------
describe('staging guard (shared with run-staging-sql-test.cjs)', () => {
  const S = guard.STAGING_REF;
  const L = guard.LIVE_REF;
  const POOLER = 'aws-0-ap-south-1.pooler.supabase.com';
  const staging = `postgresql://postgres.${S}:x@${POOLER}:5432/postgres`;
  const stagingDirect = `postgresql://postgres:x@db.${S}.supabase.co:5432/postgres`;
  const live = `postgresql://postgres.${L}:x@${POOLER}:5432/postgres`;
  const liveDirect = `postgresql://postgres:x@db.${L}.supabase.co:5432/postgres`;

  it('accepts the staging pooler (project named by the user) and the staging direct host', () => {
    expect(guard.checkStagingUrl(staging)).toEqual({ ok: true, kind: 'pooler', port: '5432' });
    expect(guard.checkStagingUrl(`postgresql://postgres.${S}:x@${POOLER}/postgres`)).toEqual({ ok: true, kind: 'pooler', port: '5432' });
    expect(guard.checkStagingUrl(`postgres://postgres.${S}:x@aws-1-us-east-1.pooler.supabase.com:6543/postgres`)).toEqual({ ok: true, kind: 'pooler', port: '6543' });
    expect(guard.checkStagingUrl(stagingDirect)).toEqual({ ok: true, kind: 'direct', port: '5432' });
    expect(guard.isStagingUrl(staging)).toBe(true);
  });

  it('refuses live URLs, and any URL that names the live ref anywhere', () => {
    expect(guard.isStagingUrl(live)).toBe(false);
    expect(guard.isStagingUrl(liveDirect)).toBe(false);
    expect(guard.isStagingUrl(`${staging}?x=${L}`)).toBe(false);
    expect(guard.isStagingUrl(`postgresql://postgres.${S}:${L}@${POOLER}:5432/postgres`)).toBe(false);
    expect(guard.isStagingUrl(`postgresql://postgres.${S}:x@${POOLER}:5432/${L}`)).toBe(false);
  });

  it('refuses the staging ref placed in the password, query, path, fragment or host of another database', () => {
    const others = [
      `postgresql://postgres:${S}@db.${L}.supabase.co:5432/postgres`, // live direct, staging ref as password
      `postgresql://postgres.x:${S}@${POOLER}:5432/postgres`, // pooler, staging ref only in the password
      `postgresql://postgres:${S}@evil.example.com:5432/postgres`, // unrelated host, password
      `postgresql://postgres@evil.example.com:5432/postgres?ref=${S}`, // query
      `postgresql://postgres@evil.example.com:5432/${S}`, // path (database name)
      `postgresql://postgres@evil.example.com:5432/postgres#${S}`, // fragment
      `postgresql://postgres.${S}:x@evil.example.com:5432/postgres`, // staging pooler user on an unrelated host
      `postgresql://postgres:x@db.${S}.supabase.co.evil.example.com:5432/postgres`, // look-alike host
      `postgresql://postgres:x@${S}.evil.example.com:5432/postgres`, // ref as a subdomain
      `postgresql://postgres.${S}:x@aws-0-ap-south-1.pooler.supabase.com.evil.example:5432/postgres`, // look-alike pooler
      `postgresql://postgres:x@localhost:5432/${S}`,
    ];
    for (const u of others) expect({ u, ok: guard.isStagingUrl(u) }).toEqual({ u, ok: false });
  });

  it('refuses query parameters pg would use to redirect the connection (host, port, user), and any other query', () => {
    expect(guard.checkStagingUrl(`${staging}?host=evil.example.com`)).toMatchObject({ ok: false, reason: expect.stringMatching(/query/) });
    expect(guard.checkStagingUrl(`${staging}?port=6543`).ok).toBe(false);
    expect(guard.checkStagingUrl(`${staging}?user=postgres.${L}`).ok).toBe(false);
    expect(guard.checkStagingUrl(`${staging}?sslmode=require`).ok).toBe(false);
    expect(guard.checkStagingUrl(`${stagingDirect}?host=evil.example.com`).ok).toBe(false);
  });

  it('refuses the wrong user or port for the recognised hosts', () => {
    expect(guard.isStagingUrl(`postgresql://postgres:x@${POOLER}:5432/postgres`)).toBe(false); // pooler needs postgres.<ref>
    expect(guard.isStagingUrl(`postgresql://other.${S}:x@${POOLER}:5432/postgres`)).toBe(false);
    expect(guard.isStagingUrl(`postgresql://postgres.${S}:x@db.${S}.supabase.co:5432/postgres`)).toBe(false); // direct needs postgres
    expect(guard.isStagingUrl(`postgresql://postgres:x@db.${S}.supabase.co:6543/postgres`)).toBe(false);
    expect(guard.isStagingUrl(`postgresql://postgres.${S}:x@${POOLER}:1234/postgres`)).toBe(false);
  });

  it('refuses missing, malformed and non-postgres URLs', () => {
    for (const u of ['', '   ', undefined, null, 42, 'not a url', `http://postgres.${S}:x@${POOLER}:5432/postgres`,
      `postgresql://postgres.${S}:%E0%A4%A@${POOLER}:5432/postgres`, 'postgresql://localhost/postgres']) {
      expect(guard.isStagingUrl(u as any)).toBe(false);
    }
  });

  it('refusal reasons never contain any part of the URL', () => {
    const secret = 'Sup3rS3cretPw';
    const urls = [
      `postgresql://postgres:${secret}@evil.example.com:5432/postgres`,
      `postgresql://postgres.${S}:${secret}@${POOLER}:5432/postgres?host=evil.example.com`,
      `postgresql://postgres:${secret}@db.${L}.supabase.co:5432/postgres`,
      `postgresql://postgres.${S}:${secret}@${POOLER}:1234/postgres`,
    ];
    for (const u of urls) {
      const r = guard.checkStagingUrl(u);
      expect(r.ok).toBe(false);
      for (const part of [secret, 'evil', S, L, POOLER, 'postgres:']) expect(r.reason).not.toContain(part);
      expect(() => m.guardUrl(u)).toThrow(/Refusing to run/);
      try { m.guardUrl(u); } catch (e: any) { for (const part of [secret, 'evil', S, L]) expect(e.message).not.toContain(part); }
    }
  });

  it('guardUrl throws the same refusal message as the SQL test runner', () => {
    expect(m.guardUrl(staging)).toBe(staging);
    expect(() => m.guardUrl(live)).toThrow(/Refusing to run: STAGING_DATABASE_URL is missing or does not point at the staging project/);
    expect(() => m.guardUrl('')).toThrow(/Refusing to run/);
  });

  it('guardUrl refuses the transaction-mode pooler port 6543 before any connection, and accepts 5432 or no port', () => {
    const at = (port: string) => `postgresql://postgres.${guard.STAGING_REF}:x@${POOLER}${port}/postgres`;
    expect(() => m.guardUrl(at(':6543'))).toThrow(/port 6543/);
    expect(() => m.guardUrl(at(':6543'))).not.toThrow(/x@/); // the message never echoes the URL
    expect(m.guardUrl(at(':5432'))).toBe(at(':5432'));
    expect(m.guardUrl(at(''))).toBe(at(''));
    expect(m.guardUrl(stagingDirect)).toBe(stagingDirect);
    expect(m.urlPort(at(':6543'))).toBe(m.POOLER_PORT);
    // 6543 smuggled in through a query parameter (pg would use it) is refused too, before the port check is even reached
    expect(() => m.guardUrl(`${at(':5432')}?port=6543`)).toThrow(/Refusing to run/);
  });

  it('connection options carry the three timeouts, and a mismatch is detected', () => {
    expect(m.connectionOptions()).toBe('-c statement_timeout=30s -c lock_timeout=20s -c idle_in_transaction_session_timeout=1min');
    expect(m.settingsMismatches({ ...m.SESSION_SETTINGS })).toEqual([]);
    expect(m.settingsMismatches({ ...m.SESSION_SETTINGS, lock_timeout: '0' })).toEqual(['lock_timeout']);
    expect(m.settingsMismatches({})).toEqual(Object.keys(m.SESSION_SETTINGS));
    const src = fs.readFileSync(SCRIPT_FILE, 'utf8');
    expect(src).toContain('options: connectionOptions()');
    expect(src).toContain('verifySessionSettings(c, name)');
  });

  it('both scripts use the shared guard; the new script holds no project ref', () => {
    const runner = fs.readFileSync(RUNNER_FILE, 'utf8');
    expect(runner).toContain("require('./staging-guard.cjs')");
    expect(runner).toContain('const urlCheck = checkStagingUrl(url);');
    expect(runner).toContain('if (!urlCheck.ok)');
    expect(fs.readFileSync(SCRIPT_FILE, 'utf8')).not.toMatch(/isStagingUrl\(/); // the script uses checkStagingUrl (its port)
    const script = fs.readFileSync(SCRIPT_FILE, 'utf8');
    expect(script).not.toContain(guard.STAGING_REF);
    expect(script).not.toContain(guard.LIVE_REF);
    expect(script).toContain("require('./staging-guard.cjs')");
  });

  it('loads no .env, no pg and reads no connection string unless run directly', () => {
    const script = fs.readFileSync(SCRIPT_FILE, 'utf8');
    const mainAt = script.indexOf('if (require.main === module)');
    expect(mainAt).toBeGreaterThan(0);
    expect(script.indexOf("require('dotenv')")).toBeGreaterThan(mainAt);
    expect(script.indexOf('process.env.STAGING_DATABASE_URL')).toBeGreaterThan(mainAt);
    expect(script).not.toMatch(/^const .*require\('pg'\)/m); // pg only inside the runner functions
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('arguments and evidence folder', () => {
  it('a test run needs the owner note on staging services', () => {
    expect(() => m.parseArgs([])).toThrow(/--staging-services/);
    expect(m.parseArgs(['--staging-services', 'no API on staging']).recover).toBe(false);
  });

  it('recovery is a dry run unless --apply, and --apply needs --confirm <sha256>', () => {
    expect(m.parseArgs(['--recover'])).toMatchObject({ recover: true, apply: false });
    expect(() => m.parseArgs(['--apply'])).toThrow(/only valid with --recover/);
    expect(() => m.parseArgs(['--recover', '--apply'])).toThrow(/--confirm/);
    expect(() => m.parseArgs(['--recover', '--apply', '--confirm', 'yes'])).toThrow(/--confirm/);
    expect(() => m.parseArgs(['--recover', '--confirm', HASH])).toThrow(/only valid with --recover --apply/);
    expect(m.parseArgs(['--recover', '--apply', '--confirm', HASH])).toMatchObject({ apply: true, confirm: HASH });
  });

  it('refuses unknown arguments (there is no flag to skip a preflight)', () => {
    expect(() => m.parseArgs(['--staging-services', 'x', '--skip-lock-check'])).toThrow(/unknown argument/);
    expect(() => m.parseArgs(['--recover', '--yes'])).toThrow(/unknown argument/);
    expect(() => m.parseArgs(['--recover', '--evidence-dir'])).toThrow(/needs a value/);
  });

  it('evidence folder: option, then R1_EVIDENCE_DIR, then a relative default next to the repo', () => {
    expect(m.resolveEvidenceDir({ evidenceDir: '/tmp/a' }, { R1_EVIDENCE_DIR: '/tmp/b' })).toBe(path.resolve('/tmp/a'));
    expect(m.resolveEvidenceDir({}, { R1_EVIDENCE_DIR: '/tmp/b' })).toBe(path.resolve('/tmp/b'));
    const def = m.resolveEvidenceDir({}, {});
    expect(def.replace(/\\/g, '/')).toMatch(/PYS-ESS-docs\/plans\/r1-db-evidence$/);
    expect(path.resolve(path.join(__dirname, '..', '..', '..'), 'PYS-ESS-docs', 'plans', 'r1-db-evidence')).toBe(def);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('payloads', () => {
  const migration = fs.readFileSync(R1_MIGRATION, 'utf8');
  const arrayOf = (name: string) => {
    const mm = migration.match(new RegExp(`${name} CONSTANT text\\[\\] := ARRAY\\[([\\s\\S]*?)\\];`));
    return [...(mm as RegExpMatchArray)[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  };

  it('the allowed keys equal submit_web_intake c_intake_keys / c_item_keys', () => {
    expect(m.INTAKE_KEYS).toEqual(arrayOf('c_intake_keys'));
    expect(m.ITEM_KEYS).toEqual(arrayOf('c_item_keys'));
  });

  it('every row is marked: marker name, TEST_PHONE, no email, fresh id; fingerprint and id equal the parameters', () => {
    const s = m.buildSubmission({ intakeNumber: 'R1CT-x-1A', clientRequestId: uuid(1) });
    for (const k of Object.keys(s.intake)) expect(m.INTAKE_KEYS).toContain(k);
    for (const line of s.items) expect(Object.keys(line).sort()).toEqual([...m.ITEM_KEYS].sort());
    expect(s.intake.contact_name).toBe('R1-CONCURRENCY-TEST');
    expect(s.intake.contact_phone).toBe(m.TEST_PHONE);
    expect(s.intake.contact_email).toBeNull();
    expect(s.intake.status).toBe('PENDING_REVIEW');
    expect(s.intake.client_request_id).toBe(uuid(1));
    expect(s.intake.request_fingerprint).toBe(s.fingerprint);
    expect(s.items.map((l: { line_no: number }) => l.line_no)).toEqual([1, 2]);
    expect(() => m.buildSubmission({ intakeNumber: 'x', clientRequestId: 'not-a-uuid' })).toThrow(/uuid/);
  });

  it('TEST_PHONE passes the table rule (6-20 chars) and has 10+ digits for the phone-match trigger', () => {
    for (const p of [m.TEST_PHONE, m.TEST_PHONE_ALT]) {
      expect(p.length).toBeGreaterThanOrEqual(6);
      expect(p.length).toBeLessThanOrEqual(20);
      expect(p.replace(/[^0-9]/g, '').length).toBeGreaterThanOrEqual(10);
    }
    expect(m.TEST_PHONE).not.toBe(m.TEST_PHONE_ALT);
  });

  it('same payload = same fingerprint (intake number ignored); other phone and items = other fingerprint', () => {
    const a = m.buildSubmission({ intakeNumber: 'R1CT-x-1A', clientRequestId: uuid(1) });
    const b = m.buildSubmission({ intakeNumber: 'R1CT-x-1B', clientRequestId: uuid(1) });
    const c = m.buildSubmission({ intakeNumber: 'R1CT-x-2B', clientRequestId: uuid(1), phone: m.TEST_PHONE_ALT, itemsVariant: 'other' });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(c.fingerprint).not.toBe(a.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the forced-failure payload breaks line_no BETWEEN 1 AND 50 on the 2nd line only', () => {
    const lines = m.buildItems('failing');
    expect(lines[0].line_no).toBe(1);
    expect(lines[1].line_no).toBeGreaterThan(50);
    expect(() => m.buildItems('nope')).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('journal (ids only, one fsync-ed line per entry)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-journal-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  // A real fs that records the calls in order.
  const recordingFs = (ops: string[], calls: string[], failFsync = false) => ({
    openSync: (f: string, flag: string) => { ops.push(`open:${flag}`); return fs.openSync(f, flag); },
    writeSync: (fd: number, s: string) => { ops.push('write'); calls.push(s); return fs.writeSync(fd, s); },
    fsyncSync: (fd: number) => { ops.push('fsync'); if (failFsync) throw new Error('EIO: fsync failed'); return fs.fsyncSync(fd); },
    closeSync: (fd: number) => { ops.push('close'); return fs.closeSync(fd); },
  });

  it('writes one JSON line per entry with ids only, and fsyncs it before append returns', () => {
    const calls: string[] = [];
    const ops: string[] = [];
    const j = m.createJournal(dir, RUN, recordingFs(ops, calls));
    j.append({ case: 1, role: 'A', phase: 'begin', clientRequestId: uuid(1) });
    j.append({ case: 1, role: 'A', phase: 'pre-commit', clientRequestId: uuid(1), intakeIds: [uuid(2)] });
    expect(ops).toEqual(['open:a', 'write', 'fsync', 'close', 'open:a', 'write', 'fsync', 'close']);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.endsWith('\n') && c.split('\n').length === 2)).toBe(true);
    const text = fs.readFileSync(j.file, 'utf8');
    expect(path.basename(j.file)).toBe(`concurrency-journal-${RUN}.jsonl`);
    expect(JSON.parse(text.split('\n')[1])).toEqual({ runId: RUN, case: 1, role: 'A', phase: 'pre-commit', clientRequestId: uuid(1), intakeIds: [uuid(2)] });
    expect(text).not.toContain(m.TEST_PHONE);
    expect(text).not.toContain(m.MARKER_NAME);
  });

  it('a failed fsync throws (so the caller never reaches COMMIT) and still closes the file', () => {
    const ops: string[] = [];
    const j = m.createJournal(dir, RUN, recordingFs(ops, [], true));
    expect(() => j.append({ case: 1, role: 'A', phase: 'pre-commit', clientRequestId: uuid(1), intakeIds: [uuid(2)] })).toThrow(/fsync failed/);
    expect(ops).toEqual(['open:a', 'write', 'fsync', 'close']);
    // in the script, the pre-commit append comes before COMMIT inside commitWithJournal
    const src = fs.readFileSync(SCRIPT_FILE, 'utf8');
    const body = src.slice(src.indexOf('async function prepareCommit'), src.indexOf('async function runControlCase'));
    expect(body.indexOf("phase: 'pre-commit'")).toBeGreaterThan(0);
    expect(body.indexOf("phase: 'pre-commit'")).toBeLessThan(body.indexOf("db.query('COMMIT')"));
  });

  it('refuses any name, phone, number or tracking code, and anything that is not an id', () => {
    const j = m.createJournal(dir, RUN);
    const base = { case: 1, role: 'A', phase: 'committed', clientRequestId: uuid(1), intakeIds: [uuid(2)] };
    for (const extra of [{ contact_name: 'x' }, { phone: m.TEST_PHONE }, { intakeNumber: 'WEB-1' }, { trackingCode: 'ESS-ABCD-EFGH' }]) {
      expect(() => j.append({ ...base, ...extra })).toThrow(/forbidden key/);
    }
    expect(() => j.append({ ...base, intakeIds: ['ESS-ABCD-EFGH'] })).toThrow(/uuids/);
    expect(() => j.append({ ...base, clientRequestId: 'x' })).toThrow(/uuid/);
    expect(() => j.append({ ...base, case: 9 })).toThrow(/case/);
    expect(() => j.append({ ...base, phase: 'done' })).toThrow(/phase/);
    expect(fs.existsSync(j.file)).toBe(false);
  });

  it('readJournals unions every journal file; a bad line stops recovery', () => {
    const run2 = uuid(998);
    m.createJournal(dir, RUN).append({ case: 1, role: 'A', phase: 'committed', clientRequestId: uuid(1), intakeIds: [uuid(2)] });
    m.createJournal(dir, run2).append({ case: 3, role: 'B', phase: 'pre-commit', clientRequestId: uuid(3), intakeIds: [uuid(4)] });
    fs.writeFileSync(path.join(dir, 'concurrency-2026-12-08.txt'), 'not a journal');
    const j = m.readJournals(dir);
    expect(j.files).toHaveLength(2);
    expect([...j.intakeIds].sort()).toEqual([uuid(2), uuid(4)]);
    expect([...j.clientRequestIds].sort()).toEqual([uuid(1), uuid(3)]);
    fs.appendFileSync(path.join(dir, `concurrency-journal-${run2}.jsonl`), '{"broken"\n');
    expect(() => m.readJournals(dir)).toThrow(/not valid/);
  });

  it('a line with another runId than its file name is refused', () => {
    const file = path.join(dir, `concurrency-journal-${RUN}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ runId: uuid(5), case: 1, role: 'A', phase: 'begin', clientRequestId: uuid(1) }) + '\n');
    expect(() => m.readJournals(dir)).toThrow(/another runId/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('outbox code check (approval condition 1)', () => {
  // The reviewed function bodies, from the repo migrations (last definition wins).
  const bodies = new Map<string, string>();
  for (const f of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql')).sort()) {
    const text = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8');
    for (const mm of text.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.([a-z_]+)\([\s\S]*?AS \$function\$([\s\S]*?)\$function\$;/g)) {
      bodies.set(mm[1], mm[2]);
    }
  }
  const reviewed = () => {
    const functions = [...bodies.entries()].filter(([, src]) => /outbound_events/i.test(src))
      .map(([name, src]) => ({ schema: 'public', name, src }));
    return { claimDef: `CREATE OR REPLACE FUNCTION public.claim_outbound_events(...)\nAS $function$${bodies.get('claim_outbound_events')}$function$`, functions, outboxTriggers: [] };
  };

  it('the reviewed repo code passes, with exactly the expected functions', () => {
    const r = reviewed();
    expect(r.functions.map((f) => f.name).sort()).toEqual([...m.OUTBOX_CONSUMERS, ...m.OUTBOX_INSERT_ONLY].sort());
    expect(m.checkOutboxCode(r)).toEqual({ ok: true, problems: [] });
  });

  it('fails when claim no longer requires next_attempt_at <= now()', () => {
    const r = reviewed();
    r.claimDef = r.claimDef.replace('next_attempt_at <= now()', 'true');
    r.functions = r.functions.map((f) => (f.name === 'claim_outbound_events' ? { ...f, src: f.src.replace('next_attempt_at <= now()', 'true') } : f));
    expect(m.checkOutboxCode(r).ok).toBe(false);
    expect(m.checkOutboxCode({ ...reviewed(), claimDef: null }).ok).toBe(false);
  });

  it('fails on any other function that mentions outbound_events, in any schema', () => {
    const r = reviewed();
    expect(m.checkOutboxCode({ ...r, functions: [...r.functions, { schema: 'public', name: 'drain_outbox', src: 'SELECT 1 FROM outbound_events' }] }).problems)
      .toEqual(['unexpected function public.drain_outbox mentions outbound_events']);
    expect(m.checkOutboxCode({ ...r, functions: [...r.functions, { schema: 'extensions', name: 'web_intakes_after_insert', src: 'x outbound_events' }] }).ok).toBe(false);
  });

  it('fails when retry is no longer limited to FAILED/DEAD', () => {
    const r = reviewed();
    r.functions = r.functions.map((f) => (f.name === 'retry_outbound_event' ? { ...f, src: f.src.replace("status IN ('FAILED', 'DEAD')", "status IN ('FAILED', 'DEAD', 'PENDING')") } : f));
    expect(m.checkOutboxCode(r).problems).toEqual(['retry_outbound_event body differs from the reviewed code', 'retry_outbound_event is no longer limited to FAILED/DEAD']);
  });

  it('the reviewed consumer body hashes match the repo migration; whitespace-only differences pass', () => {
    for (const name of m.OUTBOX_CONSUMERS) expect(m.bodySha256(bodies.get(name))).toBe(m.REVIEWED_CONSUMER_SHA256[name]);
    const r = reviewed();
    r.functions = r.functions.map((f) => (f.name === 'complete_outbound_event' ? { ...f, src: f.src.replace(/\n/g, '\r\n  ') } : f));
    expect(m.checkOutboxCode(r).ok).toBe(true);
  });

  it('a consumer with any other body fails, even if the key phrases are still there', () => {
    const r = reviewed();
    r.functions = r.functions.map((f) => (f.name === 'complete_outbound_event' ? { ...f, src: f.src + '\n-- changed' } : f));
    expect(m.checkOutboxCode(r).problems).toEqual(['complete_outbound_event body differs from the reviewed code']);
  });

  it('"next_attempt_at <= now() + interval ..." does not count as the due check', () => {
    const r = reviewed();
    const widen = (t: string) => t.replace('next_attempt_at <= now()', "next_attempt_at <= now() + interval '365 days'");
    r.claimDef = widen(r.claimDef);
    r.functions = r.functions.map((f) => (f.name === 'claim_outbound_events' ? { ...f, src: widen(f.src) } : f));
    expect(m.checkOutboxCode(r).problems).toEqual([
      'claim_outbound_events(integer,text[]) does not require next_attempt_at <= now()',
      'claim_outbound_events body differs from the reviewed code',
      'claim_outbound_events body lacks next_attempt_at <= now()',
    ]);
  });

  it('fails when an insert-only function updates events, uses DO UPDATE or dynamic SQL', () => {
    for (const add of ['UPDATE public.outbound_events SET next_attempt_at = now();', 'ON CONFLICT (idempotency_key) DO UPDATE SET status = \'PENDING\';', "EXECUTE 'x';", 'DELETE FROM outbound_events;']) {
      const r = reviewed();
      r.functions = r.functions.map((f) => (f.name === 'web_intakes_after_insert' ? { ...f, src: f.src + add } : f));
      expect(m.checkOutboxCode(r).ok).toBe(false);
    }
  });

  it('fails on any trigger on outbound_events and when a consumer is missing', () => {
    expect(m.checkOutboxCode({ ...reviewed(), outboxTriggers: [{ name: 'trg_x' }] }).ok).toBe(false);
    const r = reviewed();
    expect(m.checkOutboxCode({ ...r, functions: r.functions.filter((f) => f.name !== 'complete_outbound_event') }).problems)
      .toContain('complete_outbound_event not found');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('lock visibility (approval condition 2: fail-closed)', () => {
  const advisory = { state: 'active', wait_event_type: 'Lock', wait_event: 'advisory', hidden: false };

  it('one sample: no row, NULL, hidden or <insufficient privilege> = invisible, never "not waiting"', () => {
    expect(m.lockVisibilityVerdict(undefined, 'advisory')).toBe('invisible');
    expect(m.lockVisibilityVerdict({ ...advisory, hidden: true }, 'advisory')).toBe('invisible');
    expect(m.lockVisibilityVerdict({ ...advisory, state: null }, 'advisory')).toBe('invisible');
    expect(m.lockVisibilityVerdict({ ...advisory, wait_event_type: '<insufficient privilege>' }, 'advisory')).toBe('invisible');
    expect(m.lockVisibilityVerdict({ state: '<insufficient privilege>', wait_event_type: null, wait_event: null }, null)).toBe('invisible');
  });

  it('waiting only on Lock (and the expected event when given)', () => {
    expect(m.lockVisibilityVerdict(advisory, 'advisory')).toBe('waiting');
    expect(m.lockVisibilityVerdict({ ...advisory, wait_event: 'transactionid' }, 'advisory')).toBe('not-waiting');
    expect(m.lockVisibilityVerdict({ ...advisory, wait_event: 'transactionid' }, null)).toBe('waiting');
    expect(m.lockVisibilityVerdict({ state: 'active', wait_event_type: null, wait_event: null, hidden: false }, null)).toBe('not-waiting');
    expect(m.lockVisibilityVerdict({ state: 'active', wait_event_type: 'LWLock', wait_event: 'x', hidden: false }, null)).toBe('not-waiting');
  });

  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  it('poll: passes as soon as the session is seen waiting', async () => {
    const samples = [{ state: 'active', wait_event_type: null, wait_event: null }, advisory];
    const r = await m.pollForLockWait(async () => samples.shift(), { expectWaitEvent: 'advisory', ...clock() });
    expect(r).toMatchObject({ pass: true, waitEvent: 'advisory' });
  });

  it('poll: never visible within 5 s -> abort with the visibility message', async () => {
    const r = await m.pollForLockWait(async () => undefined, { expectWaitEvent: 'advisory', ...clock() });
    expect(r).toMatchObject({ pass: false, timedOut: true, reason: m.VISIBILITY_MESSAGE });
    const r2 = await m.pollForLockWait(async () => { throw new Error('permission denied'); }, { ...clock() });
    expect(r2.reason).toBe('Cannot observe lock waits with this role');
  });

  it('poll: visible but never waiting -> "B was not seen waiting"', async () => {
    const r = await m.pollForLockWait(async () => ({ state: 'idle in transaction', wait_event_type: 'Client', wait_event: 'ClientRead', hidden: false }), { ...clock() });
    expect(r).toMatchObject({ pass: false, reason: 'B was not seen waiting' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('Safeguard 1 proof and case verdicts', () => {
  const ok = { status: 'PENDING', attempt_count: 0, deferred: true };
  const unclaimedOk = { ok: true, problems: [] };
  const expected = { WEB_INTAKE_RECEIVED: 1 };
  const A = { outcome: 'NEW', intakeNumber: 'WEB-1', trackingCode: 'ESS-ABCD-EFGH', status: 'PENDING_REVIEW' };
  const base = { waited: true, lines: 2, outbox: { WEB_INTAKE_RECEIVED: 1 }, unclaimed: unclaimedOk };

  it('unclaimed only if PENDING, 0 attempts, deferred 29+ days, no attempt or email rows', () => {
    expect(m.checkOutboxUnclaimed({ events: [ok], attemptRows: 0, emailDeliveries: 0, emailAttempts: 0 }).ok).toBe(true);
    for (const bad of [{ ...ok, status: 'PROCESSING' }, { ...ok, attempt_count: 1 }, { ...ok, deferred: false }, { ...ok, deferred: null }]) {
      expect(m.checkOutboxUnclaimed({ events: [bad], attemptRows: 0, emailDeliveries: 0, emailAttempts: 0 }).ok).toBe(false);
    }
    expect(m.checkOutboxUnclaimed({ events: [ok], attemptRows: 1, emailDeliveries: 0, emailAttempts: 0 }).ok).toBe(false);
    expect(m.checkOutboxUnclaimed({ events: [ok], attemptRows: 0, emailDeliveries: 1, emailAttempts: 0 }).ok).toBe(false);
    expect(m.checkOutboxUnclaimed({ events: [ok], attemptRows: 0, emailDeliveries: 0, emailAttempts: 1 }).ok).toBe(false);
  });

  it('control case 0: passes only with NEW, 2 lines, no customer match, outbound_events only, all rows linked and deferred', () => {
    const good = { result: A, lines: 2, matchedCustomerIsNull: true, gained: { outbound_events: 1, email_deliveries: 0 }, xactOutbox: 1, linkedOutbox: 1, deferredRows: 1, unclaimed: unclaimedOk };
    expect(m.evaluateControlCase(good).pass).toBe(true);
    expect(m.evaluateControlCase({ ...good, result: { error: '23514' } }).pass).toBe(false);
    expect(m.evaluateControlCase({ ...good, matchedCustomerIsNull: false }).pass).toBe(false);
    const other = m.evaluateControlCase({ ...good, gained: { outbound_events: 1, email_deliveries: 1 } });
    expect(other.pass).toBe(false);
    expect(other.otherTables).toEqual(['email_deliveries']);
    expect(m.evaluateControlCase({ ...good, xactOutbox: 2 }).pass).toBe(false);
    expect(m.evaluateControlCase({ ...good, deferredRows: 0 }).pass).toBe(false);
  });

  it('case 1: A NEW, B REPLAY equal to A, waited, 1 enquiry of A, 2 lines, one outbox set', () => {
    const obs = { ...base, a: A, b: { ...A, outcome: 'REPLAY' }, enquiries: [{ is_a: true, is_b: false, fp_is_a: true }] };
    expect(m.evaluateCase(1, obs, expected)).toEqual({ pass: true, problems: [], same: true });
    expect(m.evaluateCase(1, { ...obs, waited: false }, expected).pass).toBe(false);
    expect(m.evaluateCase(1, { ...obs, b: { ...A, outcome: 'REPLAY', trackingCode: 'ESS-ZZZZ-ZZZZ' } }, expected).same).toBe(false);
    expect(m.evaluateCase(1, { ...obs, outbox: { WEB_INTAKE_RECEIVED: 2 } }, expected).pass).toBe(false);
    expect(m.evaluateCase(1, { ...obs, enquiries: [obs.enquiries[0], obs.enquiries[0]] }, expected).pass).toBe(false);
    expect(m.evaluateCase(1, { ...obs, unclaimed: { ok: false, problems: ['x'] } }, expected).pass).toBe(false);
  });

  it('case 2: B must be exactly {outcome: MISMATCH}', () => {
    const obs = { ...base, a: A, b: { outcome: 'MISMATCH' }, enquiries: [{ is_a: true, is_b: false, fp_is_a: true }] };
    expect(m.evaluateCase(2, obs, expected).pass).toBe(true);
    expect(m.evaluateCase(2, { ...obs, b: { outcome: 'MISMATCH', status: 'PENDING_REVIEW' } }, expected).pass).toBe(false);
    expect(m.evaluateCase(2, { ...obs, enquiries: [{ is_a: true, is_b: false, fp_is_a: false }] }, expected).pass).toBe(false);
  });

  it('case 3: B waited, B NEW, nothing from A remains', () => {
    const obs = { ...base, a: A, b: { ...A, intakeNumber: 'WEB-2', outcome: 'NEW' }, enquiries: [{ is_a: false, is_b: true, fp_is_a: true }], aRemnants: { enquiries: 0, lines: 0, outbox: 0 } };
    expect(m.evaluateCase(3, obs, expected).pass).toBe(true);
    expect(m.evaluateCase(3, { ...obs, aRemnants: { enquiries: 0, lines: 0, outbox: 1 } }, expected).pass).toBe(false);
    expect(m.evaluateCase(3, { ...obs, waited: false }, expected).pass).toBe(false);
  });

  it('case 4: a failed attempt never blocks a retry (B must NOT wait; A still open and aborted when B finished)', () => {
    const obs = { ...base, waited: false, aOpenAborted: true, a: { error: '23514' }, b: { ...A, intakeNumber: 'WEB-2', outcome: 'NEW' },
      enquiries: [{ is_a: false, is_b: true, fp_is_a: false }], aRemnants: { enquiries: 0, lines: 0, outbox: 0 } };
    expect(m.evaluateCase(4, obs, expected)).toEqual({ pass: true, problems: [], same: null });
    expect(m.evaluateCase(4, { ...obs, waited: true }, expected).problems).toContain('B waited on the failed A');
    expect(m.evaluateCase(4, { ...obs, waited: null }, expected).pass).toBe(false);
    expect(m.evaluateCase(4, { ...obs, aOpenAborted: false }, expected).problems).toContain('A was not still open (aborted) when B finished');
    expect(m.evaluateCase(4, { ...obs, a: A }, expected).problems).toContain('A did not raise');
    expect(m.evaluateCase(4, { ...obs, b: { error: '40001' } }, expected).problems).toContain('B not NEW');
    expect(m.evaluateCase(4, { ...obs, enquiries: [{ is_a: true, is_b: false, fp_is_a: true }] }, expected).pass).toBe(false);
    expect(m.evaluateCase(4, { ...obs, aRemnants: { enquiries: 1, lines: 0, outbox: 0 } }, expected).pass).toBe(false);
  });

  it('CASES: 1-3 and 5 unchanged; case 4 is the failed-attempt-never-blocks case', () => {
    expect(m.CASES).toEqual([
      { n: 1, aEnds: 'COMMIT', b: { itemsVariant: 'standard' } },
      { n: 2, aEnds: 'COMMIT', b: { itemsVariant: 'other', phone: m.TEST_PHONE_ALT } },
      { n: 3, aEnds: 'ROLLBACK', b: { itemsVariant: 'standard' } },
      { n: 4, aEnds: 'ROLLBACK', aFailsBNoWait: true, a: { itemsVariant: 'failing' }, b: { itemsVariant: 'standard' } },
      { n: 5, aEnds: 'COMMIT', bAfterACommit: true, b: { itemsVariant: 'standard' } },
    ]);
  });

  it('case 5: no wait (poll skipped), B REPLAY equal to A', () => {
    const obs = { ...base, waited: null, a: A, b: { ...A, outcome: 'REPLAY' }, enquiries: [{ is_a: true, is_b: false, fp_is_a: true }] };
    expect(m.evaluateCase(5, obs, expected).pass).toBe(true);
    expect(m.evaluateCase(5, { ...obs, waited: true }, expected).pass).toBe(false);
  });

  it('a case with an error (e.g. B not seen waiting) fails', () => {
    const obs = { ...base, a: A, b: { ...A, outcome: 'REPLAY' }, enquiries: [{ is_a: true, is_b: false, fp_is_a: true }], error: 'B was not seen waiting' };
    expect(m.evaluateCase(1, obs, expected).problems).toContain('B was not seen waiting');
  });

  it('across all cases', () => {
    const good = { markedWithoutLines: 0, unmarkedForRun: 0, orphanLines: 0, orphanOutbox: 0, unclaimed: unclaimedOk };
    expect(m.evaluateAcrossAll(good).pass).toBe(true);
    for (const k of ['markedWithoutLines', 'unmarkedForRun', 'orphanLines', 'orphanOutbox']) {
      expect(m.evaluateAcrossAll({ ...good, [k]: 1 }).pass).toBe(false);
    }
    expect(m.evaluateAcrossAll({ ...good, unclaimed: { ok: false, problems: [] } }).pass).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('recovery (approval condition 3)', () => {
  const journal = { intakeIds: new Set([uuid(1), uuid(2), uuid(9)]), clientRequestIds: new Set([uuid(101)]), files: ['x'] };
  const enquiries = [
    { id: uuid(1), client_request_id: uuid(101), has_marker: true, has_phone: true },
    { id: uuid(2), client_request_id: uuid(102), has_marker: true, has_phone: true },
    { id: uuid(3), client_request_id: uuid(103), has_marker: true, has_phone: true }, // marked, in no journal
  ];
  const lines = [{ id: uuid(11), intake_id: uuid(1) }, { id: uuid(12), intake_id: uuid(1) }, { id: uuid(13), intake_id: uuid(3) }];
  const ev = (id: number, agg: number) => ({ id: uuid(id), aggregate_id: uuid(agg), status: 'PENDING', attempt_count: 0, deferred: true });
  const events = [ev(21, 1), ev(22, 2), ev(23, 3), ev(24, 9)];
  const attempts = [{ id: uuid(31), event_id: uuid(21) }, { id: uuid(33), event_id: uuid(23) }];
  const input = { journal, enquiries, lines, events, attempts, emailDeliveries: [] };

  it('targets = journal ids that carry the marker and TEST_PHONE, plus exactly their lines, events and attempts', () => {
    const p = m.buildRecoveryPlan(input);
    expect(p.targets).toEqual({ enquiries: [uuid(1), uuid(2)], lines: [uuid(11), uuid(12)], events: [uuid(21), uuid(22)], attempts: [uuid(31)] });
    expect(p.reported.unjournaled).toEqual([uuid(3)]); // reported, not deleted
    expect(p.reported.orphanEvents).toEqual([uuid(24)]);
    expect(p.alreadyGone).toEqual([uuid(9)]);
    expect(p.blockers).toEqual([]);
    expect(p.allDeferred).toBe(true);
  });

  it('a journal id whose row lacks the marker or TEST_PHONE is a mismatch that blocks the whole apply', () => {
    for (const bad of [{ has_marker: false }, { has_phone: false }, { has_phone: null }]) {
      const p = m.buildRecoveryPlan({ ...input, enquiries: enquiries.map((e) => (e.id === uuid(2) ? { ...e, ...bad } : e)) });
      expect(p.mismatches).toEqual([uuid(2)]);
      expect(p.targets.enquiries).toEqual([uuid(1)]);
      expect(p.blockers.length).toBe(1);
      expect(m.checkConfirm(p, p.hash)).toMatchObject({ ok: false });
    }
  });

  it('email deliveries linked to a target block the apply', () => {
    const p = m.buildRecoveryPlan({ ...input, emailDeliveries: [{ id: uuid(41), entity_id: uuid(1) }] });
    expect(m.checkConfirm(p, p.hash).ok).toBe(false);
  });

  it('SHA-256 of the sorted target list: order-independent, changes with the targets', () => {
    const p1 = m.buildRecoveryPlan(input);
    const p2 = m.buildRecoveryPlan({ ...input, enquiries: [...enquiries].reverse(), lines: [...lines].reverse(), events: [...events].reverse() });
    expect(p1.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(p2.hash).toBe(p1.hash);
    const p3 = m.buildRecoveryPlan({ ...input, lines: [...lines, { id: uuid(14), intake_id: uuid(2) }] });
    expect(p3.hash).not.toBe(p1.hash);
    expect(m.targetHash(p1.targets)).toBe(p1.hash);
  });

  it('--confirm must equal the current hash (no "yes to all")', () => {
    const p = m.buildRecoveryPlan(input);
    expect(m.checkConfirm(p, p.hash)).toEqual({ ok: true });
    expect(m.checkConfirm(p, HASH).reason).toMatch(/run --recover again/);
    expect(m.checkConfirm(p, undefined).ok).toBe(false);
  });

  it('re-validation inside the delete transaction: exact rows, marker and TEST_PHONE on every enquiry', () => {
    const p = m.buildRecoveryPlan(input);
    const locked = {
      enquiries: [{ id: uuid(1), has_marker: true, has_phone: true }, { id: uuid(2), has_marker: true, has_phone: true }],
      lines: [{ id: uuid(11), intake_id: uuid(1) }, { id: uuid(12), intake_id: uuid(1) }],
      events: [{ id: uuid(21), aggregate_id: uuid(1) }, { id: uuid(22), aggregate_id: uuid(2) }],
      attempts: [{ id: uuid(31), event_id: uuid(21) }],
      emailDeliveries: 0,
    };
    expect(m.revalidateLocked(p, locked)).toEqual({ ok: true, problems: [] });
    expect(m.revalidateLocked(p, { ...locked, enquiries: [locked.enquiries[0], { id: uuid(2), has_marker: true, has_phone: false }] }).ok).toBe(false);
    expect(m.revalidateLocked(p, { ...locked, lines: [...locked.lines, { id: uuid(15), intake_id: uuid(2) }] }).ok).toBe(false);
    expect(m.revalidateLocked(p, { ...locked, events: [{ id: uuid(21), aggregate_id: uuid(7) }, locked.events[1]] }).ok).toBe(false);
    expect(m.revalidateLocked(p, { ...locked, attempts: [] }).ok).toBe(false);
    expect(m.revalidateLocked(p, { ...locked, emailDeliveries: 1 }).ok).toBe(false);
    expect(m.checkDeleteCount('web_intakes', 2, 2)).toBeNull();
    expect(m.checkDeleteCount('web_intakes', 1, 2)).toMatch(/expected 2/);
  });

  it('the dry-run text lists every target id, the hash, reported rows and urgency after 25 days', () => {
    const p = { ...m.buildRecoveryPlan(input), oldestAgeDays: 26 };
    const text = m.formatRecoveryPlan(p).join('\n');
    for (const id of [uuid(1), uuid(2), uuid(11), uuid(12), uuid(21), uuid(22), uuid(31)]) expect(text).toContain(id);
    expect(text).toContain(`RECOVERY SHA-256 ${p.hash}`);
    expect(text).toContain(`REPORTED (not in any journal, not deleted; needs a separate owner decision) enquiry ${uuid(3)}`);
    expect(text).toContain('RECOVERY URGENT');
    expect(text).toContain('none can fire');
    expect(m.formatRecoveryPlan({ ...p, oldestAgeDays: 3 }).join('\n')).not.toContain('URGENT');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('database steps with a scripted fake client (order and refusals)', () => {
  type Call = { sql: string; params?: unknown[] };
  const fake = (handler: (sql: string, params?: unknown[]) => { rows?: unknown[]; rowCount?: number } | undefined) => {
    const calls: Call[] = [];
    return {
      calls,
      async query(sql: string, params?: unknown[]) {
        calls.push({ sql, params });
        const r = handler(sql, params) || {};
        return { rows: r.rows || [], rowCount: r.rowCount ?? (r.rows ? r.rows.length : 0) };
      },
    };
  };

  it('commitWithJournal: ids journaled before COMMIT, outbox deferred before COMMIT, committed entry after', async () => {
    const order: string[] = [];
    const journal = { append: (e: { phase: string }) => { order.push(`journal:${e.phase}`); } };
    const db = fake((sql) => {
      if (sql === m.SQL.ownIntakeIds) return { rows: [{ id: uuid(1), matched_null: true }] };
      if (sql === m.SQL.lineIds) return { rows: [{ id: uuid(11) }, { id: uuid(12) }] };
      if (sql === m.SQL.defer) { order.push('defer'); return { rowCount: 1 }; }
      if (sql === m.SQL.xactRows) return { rows: [{ web_intakes: 1, outbound_events: 1, foreign_events: 0, undeferred_events: 0, outbound_event_attempts: 0, email_deliveries: 0, email_delivery_attempts: 0 }] };
      if (sql === 'COMMIT') { order.push('COMMIT'); }
      return undefined;
    });
    const ctx = { journal, createdIds: new Set(), createdLineIds: new Set() };
    await m.commitWithJournal(db, ctx, { caseNo: 1, role: 'A', clientRequestId: uuid(101), expectedOutboxTotal: 1, expectNew: true });
    expect(order).toEqual(['journal:pre-commit', 'defer', 'COMMIT', 'journal:committed']);
    expect(db.calls.find((c) => c.sql === m.SQL.defer)?.params).toEqual([[uuid(1), uuid(11), uuid(12)]]);
    expect(m.SQL.defer).toContain("next_attempt_at = now() + interval '30 days'");
  });

  it('prepareCommit refuses (no COMMIT) when an outbox row of the transaction is unlinked, undeferred or another table was written', async () => {
    const good = { web_intakes: 1, outbound_events: 1, foreign_events: 0, undeferred_events: 0, outbound_event_attempts: 0, email_deliveries: 0, email_delivery_attempts: 0 };
    for (const bad of [{ foreign_events: 1 }, { undeferred_events: 1 }, { email_deliveries: 1 }, { outbound_events: 2 }]) {
      const db = fake((sql) => {
        if (sql === m.SQL.ownIntakeIds) return { rows: [{ id: uuid(1) }] };
        if (sql === m.SQL.lineIds) return { rows: [] };
        if (sql === m.SQL.defer) return { rowCount: 1 };
        if (sql === m.SQL.xactRows) return { rows: [{ ...good, ...bad }] };
        return undefined;
      });
      const ctx = { journal: { append: () => {} }, createdIds: new Set(), createdLineIds: new Set() };
      await expect(m.commitWithJournal(db, ctx, { caseNo: 1, role: 'A', clientRequestId: uuid(101), expectedOutboxTotal: 1, expectNew: true }))
        .rejects.toBeInstanceOf(m.Abort);
      expect(db.calls.some((c) => c.sql === 'COMMIT')).toBe(false);
    }
  });

  it('prepareCommit refuses when a REPLAY/MISMATCH transaction created an enquiry', async () => {
    const db = fake((sql) => (sql === m.SQL.ownIntakeIds ? { rows: [{ id: uuid(1) }] } : undefined));
    await expect(m.prepareCommit(db, { journal: { append: () => {} }, caseNo: 2, role: 'B', clientRequestId: uuid(101), expectedOutboxTotal: 0, expectNew: false }))
      .rejects.toThrow(/created 1 enquiries, expected 0/);
  });

  const plan = () => m.buildRecoveryPlan({
    journal: { intakeIds: new Set([uuid(1)]), clientRequestIds: new Set(), files: [] },
    enquiries: [{ id: uuid(1), client_request_id: uuid(101), has_marker: true, has_phone: true }],
    lines: [{ id: uuid(11), intake_id: uuid(1) }],
    events: [{ id: uuid(21), aggregate_id: uuid(1), status: 'PENDING', attempt_count: 0, deferred: true }],
    attempts: [], emailDeliveries: [],
  });
  const lockedRows = (sql: string) => {
    if (sql === m.SQL.lockEnquiries) return { rows: [{ id: uuid(1), has_marker: true, has_phone: true }] };
    if (sql === m.SQL.lockLines) return { rows: [{ id: uuid(11), intake_id: uuid(1) }] };
    if (sql === m.SQL.lockEvents) return { rows: [{ id: uuid(21), aggregate_id: uuid(1) }] };
    if (sql === m.SQL.lockAttempts) return { rows: [] };
    if (sql === m.SQL.countEmail) return { rows: [{ n: 0 }] };
    return undefined;
  };

  it('applyRecovery: deletes attempts -> events -> lines -> enquiries by exact ids, then verifies 0 left', async () => {
    const db = fake((sql) => {
      const l = lockedRows(sql); if (l) return l;
      if (sql === m.SQL.deleteAttemptsById) return { rowCount: 0 };
      if (sql === m.SQL.deleteEventsById || sql === m.SQL.deleteLinesById || sql === m.SQL.deleteIntakesById) return { rowCount: 1 };
      if (sql === m.SQL.recoveryZeroLeft) return { rows: [{ enquiries: 0, lines: 0, events: 0, attempts: 0 }] };
      return undefined;
    });
    const r = await m.applyRecovery(db, plan());
    expect(r).toMatchObject({ applied: true, pass: true });
    const seq = db.calls.map((c) => c.sql).filter((s) => s.startsWith('DELETE') || s === 'BEGIN' || s === 'COMMIT');
    expect(seq).toEqual(['BEGIN', m.SQL.deleteAttemptsById, m.SQL.deleteEventsById, m.SQL.deleteLinesById, m.SQL.deleteIntakesById, 'COMMIT']);
    expect(db.calls.find((c) => c.sql === m.SQL.deleteIntakesById)?.params).toEqual([[uuid(1)]]);
    expect(m.SQL.lockEnquiries).toMatch(/FOR UPDATE/);
  });

  it('applyRecovery: a changed row or a different delete count -> ROLLBACK, nothing deleted / kept', async () => {
    const changed = fake((sql) => (sql === m.SQL.lockEnquiries ? { rows: [{ id: uuid(1), has_marker: true, has_phone: false }] } : lockedRows(sql)));
    const r1 = await m.applyRecovery(changed, plan());
    expect(r1.applied).toBe(false);
    expect(changed.calls.some((c) => c.sql.startsWith('DELETE'))).toBe(false);
    expect(changed.calls.map((c) => c.sql)).toContain('ROLLBACK');
    expect(changed.calls.map((c) => c.sql)).not.toContain('COMMIT');

    const counts = fake((sql) => {
      const l = lockedRows(sql); if (l) return l;
      if (sql === m.SQL.deleteEventsById) return { rowCount: 2 };
      if (sql.startsWith('DELETE')) return { rowCount: sql === m.SQL.deleteAttemptsById ? 0 : 1 };
      return undefined;
    });
    const r2 = await m.applyRecovery(counts, plan());
    expect(r2).toMatchObject({ applied: false });
    expect(r2.reason).toMatch(/outbound_events: deleted 2, expected 1/);
    expect(counts.calls.map((c) => c.sql)).not.toContain('COMMIT');
  });

  it('cleanupRun deletes only rows of this run with the marker and TEST_PHONE, in the order outbox -> lines -> enquiries', async () => {
    const db = fake((sql) => {
      if (sql === m.SQL.runIntakeIdsLocked) return { rows: [{ id: uuid(1) }] };
      if (sql === m.SQL.lineIds) return { rows: [{ id: uuid(11) }, { id: uuid(12) }] };
      if (sql.startsWith('DELETE')) return { rowCount: 1 };
      if (sql === m.SQL.zeroLeft) return { rows: [{ marked_any_phone: 0, enquiries: 0, lines: 0, outbox: 0 }] };
      return undefined;
    });
    const r = await m.cleanupRun(db, { runCrids: [uuid(101)], knownIds: [uuid(5)] });
    expect(r.pass).toBe(true);
    expect(db.calls.find((c) => c.sql === m.SQL.runIntakeIdsLocked)?.params).toEqual([[uuid(101)], m.MARKER_NAME, m.TEST_PHONE]);
    const dels = db.calls.filter((c) => c.sql.startsWith('DELETE')).map((c) => c.sql);
    expect(dels).toEqual([m.SQL.deleteOutboxOf, m.SQL.deleteLinesOf, m.SQL.deleteIntakes]);
    const fail = fake((sql) => (sql === m.SQL.zeroLeft ? { rows: [{ marked_any_phone: 1, enquiries: 0, lines: 0, outbox: 0 }] } : sql === m.SQL.runIntakeIdsLocked ? { rows: [] } : undefined));
    expect((await m.cleanupRun(fail, { runCrids: [uuid(101)], knownIds: [] })).pass).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('output never shows a tracking code, number or phone', () => {
  it('redact removes tracking codes by pattern, the test phones and every registered secret', () => {
    const secrets = new Set(['R1CT-abcd1234-1A', 'WEB-00042']);
    const out = m.redact(`x ESS-ABCD-EFGH y R1CT-abcd1234-1A z WEB-00042 ${m.TEST_PHONE} ${m.TEST_PHONE_ALT}`, secrets);
    expect(out).not.toMatch(/ESS-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}/);
    expect(out).not.toContain('R1CT-abcd1234-1A');
    expect(out).not.toContain('WEB-00042');
    expect(out).not.toContain(m.TEST_PHONE);
    expect(m.redact('number R1CT-deadbeef-3B was stored')).toBe('number [redacted] was stored');
  });

  it('a case line reports equality as same=true and carries outcomes and counts only', () => {
    const verdict = { pass: true, problems: [], same: true };
    const line = m.formatCaseLine(1, verdict, { a: 'NEW', b: 'REPLAY', waited: true, enquiries: 1, lines: 2, outbox: { WEB_INTAKE_RECEIVED: 1 }, unclaimed: true });
    expect(line).toBe('CASE 1 PASS a=NEW b=REPLAY same=true waited=true enquiries=1 lines=2 outbox=WEB_INTAKE_RECEIVED:1 outbox_unclaimed=true');
    const fail = m.formatCaseLine(5, { pass: false, problems: ['B differs from A'], same: false }, { a: 'NEW', b: 'REPLAY', waited: null, enquiries: 1, lines: 2, outbox: {}, unclaimed: false });
    expect(fail).toBe('CASE 5 FAIL a=NEW b=REPLAY same=false waited=skipped enquiries=1 lines=2 outbox=none outbox_unclaimed=false problems=B differs from A');
  });

  it('errorText uses the SQLSTATE and the first message line only, never the DETAIL with the row', () => {
    const e = Object.assign(new Error('new row violates check constraint "x"\nmore'), { code: '23514', detail: `Failing row contains (${m.TEST_PHONE})` });
    expect(m.errorText(e)).toBe('23514 new row violates check constraint "x"');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The forced race, with scripted fake clients (the real race needs two sessions on staging).
describe('race orchestration with fake clients (ordering only; the real race needs staging)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-race-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const goodX = { web_intakes: 1, outbound_events: 1, foreign_events: 0, undeferred_events: 0, outbound_event_attempts: 0, email_deliveries: 0, email_delivery_attempts: 0 };
  const zeroX = { ...goodX, web_intakes: 0, outbound_events: 0 };
  const A_RES = { outcome: 'NEW', intakeNumber: 'R1CT-00000000-1A', trackingCode: 'ESS-AAAA-BBBB', status: 'PENDING_REVIEW' };

  function setup({ cWaits }: { cWaits: boolean }) {
    const log: string[] = [];
    let release: () => void = () => {};
    const aDone = new Promise<void>((r) => { release = r; });
    let bPending = false;
    const client = (name: string, h: (sql: string) => unknown) => ({
      async query(sql: string) {
        const label = sql === m.SQL.submit ? 'submit' : sql === m.SQL.activity ? 'activity' : sql.split(/\s/)[0];
        if (label !== 'activity' && label !== 'SELECT') log.push(`${name}:${label}`);
        const r = await h(sql);
        return { rows: (r as { rows?: unknown[] })?.rows || [], rowCount: (r as { rowCount?: number })?.rowCount ?? 0 };
      },
    });
    const A = client('A', (sql) => {
      if (sql === m.SQL.submit) return { rows: [{ r: A_RES }] };
      if (sql === m.SQL.ownIntakeIds) return { rows: [{ id: uuid(1) }] };
      if (sql === m.SQL.lineIds) return { rows: [{ id: uuid(11) }, { id: uuid(12) }] };
      if (sql === m.SQL.defer) return { rowCount: 1 };
      if (sql === m.SQL.xactRows) return { rows: [goodX] };
      if (sql === 'COMMIT' || sql === 'ROLLBACK') release();
      return undefined;
    });
    const B = client('B', async (sql) => {
      if (sql.includes('pg_backend_pid')) return { rows: [{ pid: 42 }] };
      if (sql === m.SQL.submit) { bPending = true; await aDone; bPending = false; return { rows: [{ r: { ...A_RES, outcome: 'REPLAY' } }] }; }
      if (sql === m.SQL.ownIntakeIds) return { rows: [] };
      if (sql === m.SQL.xactRows) return { rows: [zeroX] };
      return undefined;
    });
    const C = client('C', (sql) => {
      if (sql === m.SQL.activity) {
        if (bPending && cWaits) { log.push('C:saw-B-waiting'); return { rows: [{ state: 'active', wait_event_type: 'Lock', wait_event: 'transactionid', hidden: false }] }; }
        return { rows: [{ state: 'active', wait_event_type: null, wait_event: null, hidden: false }] };
      }
      if (sql === m.SQL.caseEnquiries) return { rows: [{ id: uuid(1), is_a: true, is_b: false, fp_is_a: true }] };
      if (sql === m.SQL.lineIds) return { rows: [{ id: uuid(11) }, { id: uuid(12) }] };
      if (sql === m.SQL.outboxRows) return { rows: [{ status: 'PENDING', attempt_count: 0, deferred: true }] };
      if (sql === m.SQL.sideRows) return { rows: [{ attempts: 0, email_deliveries: 0, email_attempts: 0 }] };
      if (sql === m.SQL.outboxByType) return { rows: [{ event_type: 'WEB_INTAKE_RECEIVED', n: 1 }] };
      return undefined;
    });
    const out: string[] = [];
    let t = 0;
    const ctx = {
      A, B, C, runId: RUN, secrets: new Set<string>(), emit: (l: string) => out.push(m.redact(l, ctx.secrets)),
      runCrids: [] as string[], knownIds: new Set(), createdIds: new Set(), createdLineIds: new Set(),
      expectedOutbox: { WEB_INTAKE_RECEIVED: 1 }, journal: m.createJournal(dir, RUN),
      pollOptions: { now: () => t, sleep: async (ms: number) => { t += ms; await new Promise((r) => setImmediate(r)); } },
    };
    return { ctx, log, out };
  }

  it('case 1: B is sent and seen waiting before A commits; B commits after A; one PASS line without tracking codes', async () => {
    const { ctx, log, out } = setup({ cWaits: true });
    const pass = await m.runRaceCase(ctx, m.CASES[0]);
    expect(out).toEqual(['CASE 1 PASS a=NEW b=REPLAY same=true waited=true enquiries=1 lines=2 outbox=WEB_INTAKE_RECEIVED:1 outbox_unclaimed=true']);
    expect(pass).toBe(true);
    const at = (s: string) => log.indexOf(s);
    expect(at('B:submit')).toBeGreaterThan(at('A:submit'));
    expect(at('C:saw-B-waiting')).toBeGreaterThan(at('B:submit'));
    expect(at('A:UPDATE')).toBeGreaterThan(at('C:saw-B-waiting')); // the deferral, then A's COMMIT
    expect(at('A:COMMIT')).toBeGreaterThan(at('A:UPDATE'));
    expect(at('B:COMMIT')).toBeGreaterThan(at('A:COMMIT'));
    const journal = fs.readFileSync(ctx.journal.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(journal.map((e) => `${e.role}:${e.phase}`)).toEqual(['A:begin', 'B:begin', 'A:pre-commit', 'A:committed', 'B:pre-commit', 'B:committed']);
    expect(JSON.stringify(journal)).not.toMatch(/ESS-|R1CT-|R1-CONCURRENCY/);
  });

  it('B never seen waiting -> case FAIL, both roll back, nothing is committed', async () => {
    const { ctx, log, out } = setup({ cWaits: false });
    const pass = await m.runRaceCase(ctx, m.CASES[0]);
    expect(pass).toBe(false);
    expect(out[0]).toMatch(/^CASE 1 FAIL .*problems=B was not seen waiting/);
    expect(log).not.toContain('A:COMMIT');
    expect(log).not.toContain('B:COMMIT');
    expect(log).toContain('A:ROLLBACK');
    expect(log).toContain('B:ROLLBACK');
    expect(log.indexOf('B:ROLLBACK')).toBeGreaterThan(log.indexOf('A:ROLLBACK'));
  });

  // Case 4: A's call fails inside A's open transaction; B is sent while A is still open (aborted) and must finish
  // without waiting; only then does A roll back and B commit.
  function setup4({ bBlocksUntilA, aState = 'idle in transaction (aborted)' }: { bBlocksUntilA: boolean; aState?: string }) {
    const log: string[] = [];
    let release: () => void = () => {};
    const aEnded = new Promise<void>((r) => { release = r; });
    const client = (name: string, h: (sql: string) => unknown) => ({
      async query(sql: string) {
        const label = sql === m.SQL.submit ? 'submit' : sql === m.SQL.activity ? 'activity' : sql.split(/\s/)[0];
        if (label !== 'activity' && label !== 'SELECT') log.push(`${name}:${label}`);
        const r = await h(sql);
        if (label === 'submit') log.push(`${name}:submit-returned`);
        return { rows: (r as { rows?: unknown[] })?.rows || [], rowCount: (r as { rowCount?: number })?.rowCount ?? 0 };
      },
    });
    const B_RES = { outcome: 'NEW', intakeNumber: 'R1CT-00000000-4B', trackingCode: 'ESS-CCCC-DDDD', status: 'PENDING_REVIEW' };
    const A = client('A', (sql) => {
      if (sql.includes('pg_backend_pid')) return { rows: [{ pid: 41 }] };
      if (sql === m.SQL.submit) throw Object.assign(new Error('new row violates check constraint'), { code: '23514' });
      if (sql === 'ROLLBACK') release();
      return undefined;
    });
    const B = client('B', async (sql) => {
      if (sql.includes('pg_backend_pid')) return { rows: [{ pid: 42 }] };
      if (sql === m.SQL.submit) { if (bBlocksUntilA) await aEnded; return { rows: [{ r: B_RES }] }; }
      if (sql === m.SQL.ownIntakeIds) return { rows: [{ id: uuid(2) }] };
      if (sql === m.SQL.lineIds) return { rows: [{ id: uuid(21) }, { id: uuid(22) }] };
      if (sql === m.SQL.defer) return { rowCount: 1 };
      if (sql === m.SQL.xactRows) return { rows: [goodX] };
      return undefined;
    });
    const C = client('C', (sql) => {
      if (sql === m.SQL.activity) { log.push('C:sampled-A'); return { rows: [{ state: aState, wait_event_type: 'Client', wait_event: 'ClientRead', hidden: false }] }; }
      if (sql === m.SQL.caseEnquiries) return { rows: [{ id: uuid(2), is_a: false, is_b: true, fp_is_a: false }] };
      if (sql === m.SQL.lineIds) return { rows: [{ id: uuid(21) }, { id: uuid(22) }] };
      if (sql === m.SQL.outboxRows) return { rows: [{ status: 'PENDING', attempt_count: 0, deferred: true }] };
      if (sql === m.SQL.sideRows) return { rows: [{ attempts: 0, email_deliveries: 0, email_attempts: 0 }] };
      if (sql === m.SQL.outboxByType) return { rows: [{ event_type: 'WEB_INTAKE_RECEIVED', n: 1 }] };
      if (sql === m.SQL.remnants) return { rows: [{ enquiries: 0, lines: 0, outbox: 0 }] };
      return undefined;
    });
    const out: string[] = [];
    const ctx = {
      A, B, C, runId: RUN, secrets: new Set<string>(), emit: (l: string) => out.push(m.redact(l, ctx.secrets)),
      runCrids: [] as string[], knownIds: new Set(), createdIds: new Set(), createdLineIds: new Set(),
      expectedOutbox: { WEB_INTAKE_RECEIVED: 1 }, journal: m.createJournal(dir, RUN), noWaitTimeoutMs: 50,
    };
    return { ctx, log, out };
  }

  it('case 4: B finishes while A is still open and aborted, then A rolls back and B commits; PASS', async () => {
    const { ctx, log, out } = setup4({ bBlocksUntilA: false });
    const pass = await m.runRaceCase(ctx, m.CASES[3]);
    expect(out).toEqual(['CASE 4 PASS a=ERROR(23514) b=NEW waited=false enquiries=1 lines=2 outbox=WEB_INTAKE_RECEIVED:1 outbox_unclaimed=true']);
    expect(pass).toBe(true);
    const at = (s: string) => log.indexOf(s);
    expect(at('B:submit')).toBeGreaterThan(at('A:submit'));
    expect(at('B:submit-returned')).toBeLessThan(at('A:ROLLBACK')); // B did not need A to end
    expect(at('C:sampled-A')).toBeGreaterThan(at('B:submit-returned'));
    expect(at('C:sampled-A')).toBeLessThan(at('A:ROLLBACK'));
    expect(at('B:COMMIT')).toBeGreaterThan(at('A:ROLLBACK'));
    expect(log).not.toContain('A:COMMIT');
    const journal = fs.readFileSync(ctx.journal.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(journal.map((e) => `${e.role}:${e.phase}`)).toEqual(['A:begin', 'B:begin', 'B:pre-commit', 'B:committed']);
  });

  it('case 4: B blocked by the failed A -> FAIL, both roll back, nothing is committed', async () => {
    const { ctx, log, out } = setup4({ bBlocksUntilA: true });
    const pass = await m.runRaceCase(ctx, m.CASES[3]);
    expect(pass).toBe(false);
    expect(out[0]).toMatch(/^CASE 4 FAIL .*waited=true.*problems=B waited on the failed A/);
    expect(log).not.toContain('A:COMMIT');
    expect(log).not.toContain('B:COMMIT');
    expect(log).toContain('A:ROLLBACK');
    expect(log).toContain('B:ROLLBACK');
  });

  it('case 4: A not seen open and aborted when B finished (e.g. invisible) -> FAIL, nothing is committed', async () => {
    const { ctx, log, out } = setup4({ bBlocksUntilA: false, aState: 'idle' });
    const pass = await m.runRaceCase(ctx, m.CASES[3]);
    expect(pass).toBe(false);
    expect(out[0]).toMatch(/^CASE 4 FAIL .*A was not still open \(aborted\) when B finished/);
    expect(log).not.toContain('B:COMMIT');
    expect(log).toContain('B:ROLLBACK');
  });
});
