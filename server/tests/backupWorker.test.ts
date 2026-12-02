import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateIdentity, identityToRecipient } from 'age-encryption';
// @ts-ignore plain ESM scripts (not part of the API build)
import { loadConfig, ConfigError } from '../scripts/backup/config.mjs';
// @ts-ignore
import { runBackup, runIdFor } from '../scripts/backup/run-backup.mjs';
// @ts-ignore
import { encryptFile, decryptBuffer, EncryptionError, sha256 } from '../scripts/backup/crypto.mjs';
// @ts-ignore
import { selectForDeletion } from '../scripts/backup/retention.mjs';
// @ts-ignore
import { createDrive, DriveError, APP_MARKER } from '../scripts/backup/drive.mjs';
// @ts-ignore
import { acquireProcessLock, acquireDriveLock, LockError } from '../scripts/backup/lock.mjs';
// @ts-ignore
import { makeLogger, scrub } from '../scripts/backup/log.mjs';
// @ts-ignore
import { dumpArgs, pgEnv } from '../scripts/backup/dump.mjs';

/* ---------------------------------------------------------------- fakes */

type FFile = { id: string; name: string; parents: string[]; data: Buffer; appProperties: Record<string, string>; mime?: string };

function fakeDrive(opts: { failUploadTimes?: number; corruptDownload?: boolean; failAuth?: boolean; failRemove?: boolean } = {}) {
  const files = new Map<string, FFile>();
  let seq = 0;
  let uploadFailures = opts.failUploadTimes ?? 0;
  const calls = { uploads: 0, removes: [] as string[] };
  const inParent = (q: string) => /'([^']+)' in parents/.exec(q)?.[1];
  const byName = (q: string) => /name = '([^']+)'/.exec(q)?.[1];
  const api = {
    files,
    calls,
    async token() {
      if (opts.failAuth) throw new DriveError('Google sign-in refused (invalid_grant)', { auth: true });
      return 'tok';
    },
    async list(q: string) {
      return [...files.values()].filter((f) => {
        if (q.includes('appProperties has')) return f.appProperties[APP_MARKER.key] === APP_MARKER.value;
        const p = inParent(q);
        const n = byName(q);
        return (!p || f.parents.includes(p)) && (!n || f.name === n) && (!q.includes("mimeType = 'application/vnd.google-apps.folder'") || f.mime === 'folder');
      });
    },
    async findOrCreateFolder(name: string, parentId: string) {
      const found = [...files.values()].find((f) => f.mime === 'folder' && f.name === name && f.parents.includes(parentId));
      if (found) return found.id;
      const id = `fold-${++seq}`;
      files.set(id, { id, name, parents: [parentId], data: Buffer.alloc(0), appProperties: { [APP_MARKER.key]: APP_MARKER.value }, mime: 'folder' });
      return id;
    },
    async upload({ name, parentId, data, appProperties = {} }: { name: string; parentId: string; data: Buffer; appProperties?: Record<string, string> }) {
      calls.uploads++;
      if (uploadFailures > 0) {
        uploadFailures--;
        throw new DriveError('Google Drive busy (503)', { retryable: true, status: 503 });
      }
      const id = `file-${++seq}`;
      files.set(id, { id, name, parents: [parentId], data: Buffer.from(data), appProperties: { [APP_MARKER.key]: APP_MARKER.value, ...appProperties } });
      return id;
    },
    async download(id: string) {
      const f = files.get(id)!;
      return opts.corruptDownload ? Buffer.concat([f.data, Buffer.from('x')]) : f.data;
    },
    async remove(id: string) {
      if (opts.failRemove) throw new DriveError('Google Drive error 500', { status: 500 });
      calls.removes.push(id);
      if (!files.delete(id)) throw new DriveError('Google Drive error 404', { status: 404 });
    },
  };
  return api;
}

const okDump = async ({ outFile, part }: { outFile: string; part: string }) => writeFileSync(outFile, `PGDMP fake ${part} dump content`);
const failDump = async () => {
  const { DumpError } = await import('../scripts/backup/dump.mjs');
  throw new DumpError('pg_dump (app) failed with exit 1: connection refused');
};

let recipient: string;
let identity: string;
let tmp: string;
let lockDir: string;

beforeEach(async () => {
  identity = await generateIdentity();
  recipient = await identityToRecipient(identity);
  tmp = mkdtempSync(join(tmpdir(), 'bk-test-'));
  lockDir = mkdtempSync(join(tmpdir(), 'bk-lock-'));
});

const baseEnv = () => ({
  BACKUP_ENABLED: 'true',
  BACKUP_DATABASE_URL: 'postgresql://postgres:pw@db.eqhnaarawjbnjikajfpz.supabase.co:5432/postgres',
  BACKUP_AGE_RECIPIENT: recipient,
  BACKUP_GOOGLE_CLIENT_ID: 'cid',
  BACKUP_GOOGLE_CLIENT_SECRET: 'secret',
  BACKUP_GOOGLE_REFRESH_TOKEN: 'refresh',
  BACKUP_GOOGLE_FOLDER_ID: 'root',
});

function run(drive: ReturnType<typeof fakeDrive>, extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const cfg = loadConfig(baseEnv());
  const notified: unknown[] = [];
  return runBackup(cfg, {
    drive,
    runPgDump: okDump,
    pgDumpVersion: async () => 'pg_dump (PostgreSQL) 17.2',
    tmpRoot: tmp,
    lockDir,
    logger: makeLogger((l: string) => lines.push(l)),
    notify: async (_c: unknown, info: unknown) => {
      notified.push(info);
      return { sent: true };
    },
    ...extra,
  }).then((res: any) => ({ res, lines, notified }));
}

/* ---------------------------------------------------------------- config */

describe('backup settings', () => {
  it('refuses the production database unless BACKUP_ALLOW_PRODUCTION=yes', () => {
    const env = { ...baseEnv(), BACKUP_DATABASE_URL: 'postgresql://postgres:pw@db.jvccvdxfilzlncbgiplk.supabase.co:5432/postgres' };
    expect(() => loadConfig(env)).toThrow(/Refusing the production database/);
    expect(() => loadConfig({ ...env, BACKUP_ALLOW_PRODUCTION: 'true' })).toThrow(ConfigError);
    expect(loadConfig({ ...env, BACKUP_ALLOW_PRODUCTION: 'yes' }).databaseLabel).toBe('production');
  });
  it('does nothing unless BACKUP_ENABLED is "true"; rejects a bad key and retention', () => {
    expect(() => loadConfig({ ...baseEnv(), BACKUP_ENABLED: '' })).toThrow(/BACKUP_ENABLED/);
    expect(() => loadConfig({ ...baseEnv(), BACKUP_AGE_RECIPIENT: 'AGE-SECRET-KEY-1ABC' })).toThrow(/age public key/);
    expect(() => loadConfig({ ...baseEnv(), BACKUP_RETENTION_DAYS: '2' })).toThrow(/RETENTION/);
    expect(loadConfig(baseEnv()).retentionDays).toBe(30);
  });
  it('keeps the connection off the command line', () => {
    const args = dumpArgs('app', '/tmp/x.dump');
    expect(args.join(' ')).not.toMatch(/postgres(ql)?:\/\//);
    expect(args).toEqual(expect.arrayContaining(['--format=custom', '--no-owner', '--schema=public', '--schema=supabase_migrations']));
    expect(args).not.toContain('--no-acl'); // grants are kept for the app part (restore drill finding)
    expect(dumpArgs('platform', '/tmp/y')).toContain('--no-acl');
    expect(dumpArgs('platform', '/tmp/y')).toEqual(expect.arrayContaining(['--data-only', '--table=auth.users', '--table=storage.objects']));
    expect(pgEnv('postgresql://u%40x:p%23w@h.example:6543/db?sslmode=require')).toEqual({ PGHOST: 'h.example', PGPORT: '6543', PGUSER: 'u@x', PGPASSWORD: 'p#w', PGDATABASE: 'db', PGSSLMODE: 'require' });
  });
});

/* ---------------------------------------------------------------- encryption */

describe('encryption and checksums', () => {
  it('encrypts to the public key, removes the plaintext, and only the private key decrypts', async () => {
    const plain = join(tmp, 'p.dump');
    writeFileSync(plain, 'secret rows');
    const cipher = await encryptFile(plain, join(tmp, 'p.age'), recipient);
    expect(existsSync(plain)).toBe(false);
    expect(cipher.toString()).not.toContain('secret rows');
    expect((await decryptBuffer(cipher, identity)).toString()).toBe('secret rows');
    const other = await generateIdentity();
    await expect(decryptBuffer(cipher, other)).rejects.toBeInstanceOf(EncryptionError);
    await expect(decryptBuffer(cipher, 'not-a-key')).rejects.toThrow(/invalid age identity/);
  });
  it('an invalid public key fails AND still removes the plaintext', async () => {
    const plain = join(tmp, 'p2.dump');
    writeFileSync(plain, 'rows');
    await expect(encryptFile(plain, join(tmp, 'p2.age'), 'age1notvalid')).rejects.toBeInstanceOf(EncryptionError);
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(join(tmp, 'p2.age'))).toBe(false);
  });
  it('checksums change with any byte', () => {
    expect(sha256(Buffer.from('a'))).not.toBe(sha256(Buffer.from('b')));
  });
});

/* ---------------------------------------------------------------- full run */

describe('nightly run', () => {
  it('happy path: two encrypted parts + verified manifest in ESS-PYS/YYYY/MM, logs hold no secrets', async () => {
    const drive = fakeDrive();
    const { res, lines } = await run(drive);
    expect(res.ok).toBe(true);
    const names = [...drive.files.values()].filter((f) => f.mime !== 'folder').map((f) => f.name);
    expect(names.filter((n) => n.endsWith('.app.dump.age'))).toHaveLength(1);
    expect(names.filter((n) => n.endsWith('.platform.dump.age'))).toHaveLength(1);
    const manifestFile = [...drive.files.values()].find((f) => f.name.endsWith('.manifest.json'))!;
    expect(manifestFile.appProperties.verified).toBe('true');
    const m = JSON.parse(manifestFile.data.toString());
    expect(m).toMatchObject({ project: 'ESS-PYS', database: 'staging', encrypted: true, backup_status: 'verified', retention_days: 30, restore_test_status: 'pending' });
    expect(m.artifacts).toHaveLength(2);
    const encFile = [...drive.files.values()].find((f) => f.name.endsWith('.app.dump.age'))!;
    expect(m.artifacts.find((a: any) => a.part === 'app').sha256).toBe(sha256(encFile.data));
    expect((await decryptBuffer(encFile.data, identity)).toString()).toBe('PGDMP fake app dump content');
    const all = lines.join('\n');
    expect(all).not.toMatch(/postgres(ql)?:\/\/|pw@|refresh|secret|AGE-SECRET-KEY/);
    expect(lines.map((l) => JSON.parse(l).stage)).toEqual(
      expect.arrayContaining(['backup_started', 'export_completed', 'encryption_completed', 'upload_completed', 'integrity_verified', 'manifest_uploaded', 'retention_completed', 'backup_completed']),
    );
    expect(readdirSync(tmp)).toHaveLength(0); // no dump or ciphertext left behind
    expect(JSON.stringify(m)).not.toMatch(/pw|postgres:\/\//);
  });

  it('export failure: nothing uploaded, nothing deleted, failure reported and notified, temp cleaned', async () => {
    const drive = fakeDrive();
    const { res, notified } = await run(drive, { runPgDump: failDump });
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('export');
    expect(drive.calls.uploads).toBe(1); // only the Drive lock file
    expect(drive.calls.removes.length).toBeLessThanOrEqual(1); // only the lock release
    expect(notified).toHaveLength(1);
    expect(readdirSync(tmp)).toHaveLength(0);
  });

  it('Google sign-in failure is reported as drive_auth', async () => {
    const { res } = await run(fakeDrive({ failAuth: true }));
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('drive_auth');
    expect(res.error.message).toMatch(/invalid_grant/);
  });

  it('upload failure fails the run and leaves no manifest (so retention never runs)', async () => {
    const drive = fakeDrive({ failUploadTimes: 99 });
    const { res } = await run(drive);
    expect(res.ok).toBe(false);
    expect(['lock', 'upload']).toContain(res.failedStage);
    expect([...drive.files.values()].some((f) => f.name.endsWith('.manifest.json'))).toBe(false);
  });

  it('checksum mismatch after upload fails at verify and writes no verified manifest', async () => {
    const drive = fakeDrive({ corruptDownload: true });
    const { res } = await run(drive);
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('verify');
    expect([...drive.files.values()].some((f) => f.name.endsWith('.manifest.json'))).toBe(false);
  });

  it('duplicate prevention: same run id + same checksum is not uploaded twice; different content is refused', async () => {
    const drive = fakeDrive();
    const fixed = () => new Date('2026-11-25T02:00:00Z');
    const first = await run(drive, { now: fixed });
    expect(first.res.ok).toBe(true);
    const uploadsAfterFirst = drive.calls.uploads;
    // Same run again with identical bytes: encryption is randomised, so emulate "already uploaded" by matching checksum
    const appFile = [...drive.files.values()].find((f) => f.name.endsWith('.app.dump.age'))!;
    appFile.appProperties.sha256 = 'different';
    const second = await run(drive, { now: fixed });
    expect(second.res.ok).toBe(false);
    expect(second.res.error.message).toMatch(/different file named/);
    expect(drive.calls.uploads).toBeGreaterThan(uploadsAfterFirst); // only lock files
  });

  it('duplicate prevention: a re-run with identical encrypted bytes uploads nothing new', async () => {
    const drive = fakeDrive();
    const fixed = () => new Date('2026-11-25T02:00:00Z');
    // deterministic "encryption" so both runs produce identical bytes
    const det = async (plain: string, out: string) => {
      const { readFileSync, rmSync: rm2 } = await import('node:fs');
      const b = Buffer.from('enc:' + readFileSync(plain, 'utf8'));
      rm2(plain);
      writeFileSync(out, b);
      return b;
    };
    expect((await run(drive, { now: fixed, encryptFile: det })).res.ok).toBe(true);
    const dumpsBefore = [...drive.files.values()].filter((f) => f.name.endsWith('.dump.age')).length;
    const second = await run(drive, { now: fixed, encryptFile: det });
    expect(second.res.ok).toBe(true);
    expect([...drive.files.values()].filter((f) => f.name.endsWith('.dump.age')).length).toBe(dumpsBefore);
    expect(second.lines.some((l: string) => JSON.parse(l).stage === 'upload_skipped_duplicate')).toBe(true);
  });

  it('a notification failure never hides the backup failure', async () => {
    const { res } = await run(fakeDrive(), {
      runPgDump: failDump,
      notify: async () => {
        throw new Error('smtp down');
      },
    });
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('export');
  });

  it('a retention failure is reported, but the new verified backup stays', async () => {
    const drive = fakeDrive();
    // an old run to delete
    const old = runIdFor('ESS-PYS', new Date('2026-09-01T02:00:00Z'));
    drive.files.set('old1', { id: 'old1', name: `${old}.manifest.json`, parents: ['x'], data: Buffer.from('{}'), appProperties: { [APP_MARKER.key]: APP_MARKER.value, verified: 'true' } });
    const cfg = loadConfig(baseEnv());
    const res = await runBackup(cfg, {
      drive: { ...drive, remove: async () => { throw new DriveError('Google Drive error 500', { status: 500 }); } },
      runPgDump: okDump, pgDumpVersion: async () => '17', tmpRoot: tmp, lockDir, logger: makeLogger(() => undefined), notify: async () => ({ sent: false }),
      now: () => new Date('2026-11-25T02:00:00Z'),
    });
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('retention');
    expect([...drive.files.values()].some((f) => f.name.endsWith('.manifest.json') && f.name.includes('2026-11-25'))).toBe(true);
  });
});

/* ---------------------------------------------------------------- retention */

describe('30-day retention', () => {
  const now = new Date('2026-11-25T02:00:00Z');
  const mk = (daysAgo: number, verified = true, label = 'ESS-PYS', marker = true) => {
    const id = runIdFor(label, new Date(now.getTime() - daysAgo * 86_400_000));
    const ap = marker ? { [APP_MARKER.key]: APP_MARKER.value } : {};
    return [
      { id: `${id}-a`, name: `${id}.app.dump.age`, appProperties: { ...ap } },
      { id: `${id}-p`, name: `${id}.platform.dump.age`, appProperties: { ...ap } },
      ...(verified ? [{ id: `${id}-m`, name: `${id}.manifest.json`, appProperties: { ...ap, verified: 'true' } }] : []),
    ];
  };

  it('29 and 30 days are kept, 31 is deleted (all files of that run)', () => {
    const files = [...mk(0), ...mk(29), ...mk(30), ...mk(31)];
    const plan = selectForDeletion(files, { now, days: 30, label: 'ESS-PYS' });
    expect(plan.deleteRuns).toHaveLength(1);
    expect(plan.deleteIds).toHaveLength(3);
    expect(plan.deleteRuns[0]).toContain('2026-10-25');
  });

  it('never deletes the newest verified run, even if it is old (e.g. backups have been failing)', () => {
    const files = [...mk(40), ...mk(45), ...mk(2, false)];
    const plan = selectForDeletion(files, { now, days: 30, label: 'ESS-PYS' });
    expect(plan.keptNewestRun).toContain('2026-10-16');
    expect(plan.deleteRuns).toHaveLength(1);
    expect(plan.deleteRuns[0]).toContain('2026-10-11');
  });

  it('never touches files without the marker, from another label, or with other names', () => {
    const files = [
      ...mk(60, true, 'ESS-PYS', false),
      ...mk(60, true, 'OTHER'),
      { id: 'x', name: 'holiday-photo.jpg', appProperties: { [APP_MARKER.key]: APP_MARKER.value } },
      ...mk(0),
    ];
    const plan = selectForDeletion(files, { now, days: 30, label: 'ESS-PYS' });
    expect(plan.deleteIds).toEqual([]);
  });

  it('is idempotent: a second pass over the remaining files deletes nothing more', () => {
    const files = [...mk(0), ...mk(40)];
    const first = selectForDeletion(files, { now, days: 30, label: 'ESS-PYS' });
    const left = files.filter((f) => !first.deleteIds.includes(f.id));
    expect(selectForDeletion(left, { now, days: 30, label: 'ESS-PYS' }).deleteIds).toEqual([]);
  });
});

/* ---------------------------------------------------------------- locks */

describe('single-run locks', () => {
  it('a second run on the same machine is refused while the first holds the lock', async () => {
    const release = await acquireProcessLock(lockDir);
    await expect(acquireProcessLock(lockDir)).rejects.toBeInstanceOf(LockError);
    await release();
    const again = await acquireProcessLock(lockDir);
    await again();
  });

  it('a live Drive lock refuses a second run; an expired one (crashed run) is replaced', async () => {
    const drive = fakeDrive();
    const t0 = new Date('2026-11-25T02:00:00Z');
    await acquireDriveLock(drive, 'logs', { now: () => t0 });
    await expect(acquireDriveLock(drive, 'logs', { now: () => new Date(t0.getTime() + 60_000) })).rejects.toBeInstanceOf(LockError);
    const rel = await acquireDriveLock(drive, 'logs', { now: () => new Date(t0.getTime() + 3 * 3600_000) });
    await rel();
  });

  it('concurrent full runs: the second fails at the lock and uploads no backup', async () => {
    const drive = fakeDrive();
    const release = await acquireProcessLock(lockDir);
    const { res } = await run(drive);
    expect(res.ok).toBe(false);
    expect(res.failedStage).toBe('lock');
    expect([...drive.files.values()].some((f) => f.name.endsWith('.dump.age'))).toBe(false);
    await release();
  });
});

/* ---------------------------------------------------------------- Drive client */

describe('Google Drive client', () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

  it('an expired refresh token is an auth error with a clear fix', async () => {
    const d = createDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetchImpl: async () => json(400, { error: 'invalid_grant' }), sleep: async () => {} });
    const err = await d.token().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect((err as any).auth).toBe(true);
    expect((err as Error).message).toMatch(/invalid_grant.*google-auth\.mjs/);
  });

  it('retries a busy Drive (503) and then succeeds; gives up after 3 tries', async () => {
    let n = 0;
    const fetchImpl = async (url: string) => {
      if (url.includes('oauth2')) return json(200, { access_token: 'a', expires_in: 3600 });
      n++;
      return n < 3 ? json(503, {}) : json(200, { files: [{ id: '1', name: 'f' }] });
    };
    const d = createDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetchImpl, sleep: async () => {} });
    expect(await d.list("trashed = false")).toHaveLength(1);
    expect(n).toBe(3);

    const always503 = async (url: string) => (url.includes('oauth2') ? json(200, { access_token: 'a' }) : json(503, {}));
    const d2 = createDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetchImpl: always503, sleep: async () => {} });
    await expect(d2.list('trashed = false')).rejects.toThrow(/busy/);
  });

  it('resumable upload: starts a session, then sends the bytes', async () => {
    const seen: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit = {}) => {
      seen.push(`${init.method ?? 'GET'} ${url.split('?')[0]}`);
      if (url.includes('oauth2')) return json(200, { access_token: 'a' });
      if (url.includes('uploadType=resumable')) return new Response(null, { status: 200, headers: { location: 'https://upload.example/session1' } });
      if (url === 'https://upload.example/session1') return json(200, { id: 'new-file' });
      return json(404, {});
    };
    const d = createDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetchImpl, sleep: async () => {} });
    expect(await d.upload({ name: 'a', parentId: 'p', data: Buffer.from('xyz') })).toBe('new-file');
    expect(seen).toEqual(['POST https://oauth2.googleapis.com/token', 'POST https://www.googleapis.com/upload/drive/v3/files', 'PUT https://upload.example/session1']);
  });
});

describe('log scrubbing', () => {
  it('removes connection strings and keys from any logged text', () => {
    expect(scrub('failed postgresql://u:p@h/db and AGE-SECRET-KEY-1QQQ')).toBe('failed [redacted] and [redacted]');
  });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(lockDir, { recursive: true, force: true });
});
