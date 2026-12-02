// S04 nightly backup: export -> encrypt -> checksum -> upload -> download-back verify -> manifest -> retention.
// Usage (manual run): node server/scripts/backup/run-backup.mjs      (settings from BACKUP_* environment variables)
// Exit 0 = verified backup in Google Drive (and retention done). Any failure = exit 1 + optional email.
// Never imported by the API.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig } from './config.mjs';
import { makeLogger } from './log.mjs';
import { pgDumpVersion as realPgDumpVersion, runPgDump as realRunPgDump } from './dump.mjs';
import { encryptFile, sha256 } from './crypto.mjs';
import { APP_MARKER, createDrive, DriveError } from './drive.mjs';
import { selectForDeletion } from './retention.mjs';
import { acquireDriveLock, acquireProcessLock } from './lock.mjs';
import { notifyFailure as realNotify } from './notify.mjs';

export class VerifyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VerifyError';
  }
}

const pad = (n) => String(n).padStart(2, '0');
export function runIdFor(label, d) {
  return `${label}_${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/**
 * @param {object} cfg  loadConfig() result
 * @param {object} [deps] injectable for tests: drive, runPgDump, pgDumpVersion, now, tmpRoot, logger, notify, lockDir
 */
export async function runBackup(cfg, deps = {}) {
  const now = deps.now ?? (() => new Date());
  const { log, events } = deps.logger ?? makeLogger();
  const drive = deps.drive ?? createDrive(cfg.drive);
  const runPgDump = deps.runPgDump ?? realRunPgDump;
  const pgDumpVersion = deps.pgDumpVersion ?? realPgDumpVersion;
  const notify = deps.notify ?? realNotify;
  const encrypt = deps.encryptFile ?? encryptFile;
  const started = now();
  const runId = runIdFor(cfg.label, started);
  let stage = 'started';
  let work = null;
  const releases = [];
  log('backup_started', { runId, database: cfg.databaseLabel, retentionDays: cfg.retentionDays });

  try {
    stage = 'lock';
    releases.push(await acquireProcessLock(deps.lockDir));

    stage = 'drive_auth';
    await drive.token();
    stage = 'drive_folders';
    const root = cfg.drive.folderId;
    const projectFolder = await drive.findOrCreateFolder(cfg.label, root);
    const yearFolder = await drive.findOrCreateFolder(String(started.getUTCFullYear()), projectFolder);
    const monthFolder = await drive.findOrCreateFolder(pad(started.getUTCMonth() + 1), yearFolder);
    const logsFolder = await drive.findOrCreateFolder('backup-logs', root);
    stage = 'lock';
    releases.push(await acquireDriveLock(drive, logsFolder, { now }));

    stage = 'export';
    work = await mkdtemp(join(deps.tmpRoot ?? tmpdir(), 'ess-pys-backup-'));
    const version = (await pgDumpVersion({ pgDump: cfg.pgDump })) ?? 'unknown';
    const parts = {};
    for (const part of ['app', 'platform']) {
      const plain = join(work, `${part}.dump`);
      await runPgDump({ pgDump: cfg.pgDump, databaseUrl: cfg.databaseUrl, part, outFile: plain });
      parts[part] = { plain, plainBytes: (await stat(plain)).size };
    }
    log('export_completed', { runId, appBytes: parts.app.plainBytes, platformBytes: parts.platform.plainBytes, pgDump: version });

    stage = 'encrypt';
    for (const [part, p] of Object.entries(parts)) {
      p.name = `${runId}.${part}.dump.age`;
      p.cipher = await encrypt(p.plain, join(work, p.name), cfg.recipient); // deletes the plaintext
      p.sha256 = sha256(p.cipher);
    }
    log('encryption_completed', { runId, files: Object.values(parts).map((p) => ({ name: p.name, bytes: p.cipher.length, sha256: p.sha256 })) });

    stage = 'upload';
    const existing = await drive.list(`'${monthFolder}' in parents and trashed = false`, 'id,name,appProperties');
    for (const p of Object.values(parts)) {
      const same = existing.find((f) => f.name === p.name);
      if (same) {
        if (same.appProperties?.sha256 !== p.sha256) throw new VerifyError(`a different file named ${p.name} already exists in Drive`);
        p.fileId = same.id; // duplicate run: already uploaded, nothing to do
        log('upload_skipped_duplicate', { runId, name: p.name });
        continue;
      }
      p.fileId = await drive.upload({ name: p.name, parentId: monthFolder, data: p.cipher, appProperties: { sha256: p.sha256, runId } });
    }
    log('upload_completed', { runId, files: Object.values(parts).map((p) => p.name) });

    stage = 'verify';
    for (const p of Object.values(parts)) {
      const back = await drive.download(p.fileId);
      if (sha256(back) !== p.sha256) throw new VerifyError(`checksum mismatch after upload for ${p.name}`);
    }
    log('integrity_verified', { runId });

    stage = 'manifest';
    const manifest = {
      project: cfg.label,
      database: cfg.databaseLabel,
      backup_date: started.toISOString(),
      run_id: runId,
      database_type: 'PostgreSQL',
      pg_dump_version: version,
      format: 'custom',
      scope: {
        app: 'schemas public + supabase_migrations (structure, data, functions, triggers, RLS policies)',
        platform: 'data only: auth.users, auth.identities, storage.buckets, storage.objects (metadata; files are not in the database)',
      },
      encrypted: true,
      encryption: 'age (X25519 recipient)',
      checksum_algorithm: 'SHA-256',
      artifacts: Object.entries(parts).map(([part, p]) => ({ part, file_name: p.name, drive_file_id: p.fileId, bytes: p.cipher.length, sha256: p.sha256 })),
      upload_status: 'uploaded',
      backup_status: 'verified',
      retention_days: cfg.retentionDays,
      restore_test_status: 'pending',
    };
    const manifestName = `${runId}.manifest.json`;
    if (!existing.some((f) => f.name === manifestName)) {
      await drive.upload({
        name: manifestName,
        parentId: monthFolder,
        data: Buffer.from(JSON.stringify(manifest, null, 2)),
        mimeType: 'application/json',
        appProperties: { runId, verified: 'true' },
      });
    }
    log('manifest_uploaded', { runId, name: manifestName });

    stage = 'retention';
    const ours = await drive.list(`appProperties has { key='${APP_MARKER.key}' and value='${APP_MARKER.value}' } and trashed = false`, 'id,name,appProperties');
    const plan = selectForDeletion(ours, { now: now(), days: cfg.retentionDays, label: cfg.label });
    for (const id of plan.deleteIds) {
      try {
        await drive.remove(id);
      } catch (err) {
        if (!(err instanceof DriveError && err.status === 404)) throw err; // already gone = fine (idempotent)
      }
    }
    log('retention_completed', { runId, deletedRuns: plan.deleteRuns, keptNewestRun: plan.keptNewestRun });

    log('backup_completed', { runId, seconds: Math.round((now().getTime() - started.getTime()) / 1000) });
    return { ok: true, runId, manifest, events };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log('backup_failed', { runId, failedStage: stage, error: err instanceof Error ? err.name : 'Error', message });
    const n = await notify(cfg.notify ?? {}, { stage, message, label: cfg.label }).catch(() => ({ sent: false }));
    log('notification', { runId, sent: Boolean(n?.sent) });
    return { ok: false, runId, failedStage: stage, error: err, events };
  } finally {
    if (work) await rm(work, { recursive: true, force: true }); // no plaintext or ciphertext left on the runner
    for (const release of releases.reverse()) await release().catch(() => undefined);
  }
}

async function main() {
  const { log } = makeLogger();
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (err) {
    log('backup_not_started', { reason: err instanceof ConfigError ? err.message : 'invalid settings' });
    process.exit(err instanceof ConfigError && /BACKUP_ENABLED/.test(err.message) ? 0 : 1);
  }
  const res = await runBackup(cfg);
  process.exit(res.ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
