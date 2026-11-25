// Single-run protection, two layers:
//  1. process-level: an exclusive lock file in the temp folder (same machine);
//  2. Drive-level: a lock file in backup-logs/ with an expiry (any machine; a crashed run's lock expires).
// GitHub Actions also has a `concurrency` group in the workflow.
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export class LockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockError';
  }
}

export const LOCK_NAME = 'ess-pys-backup.lock';

export async function acquireProcessLock(dir = tmpdir()) {
  const path = join(dir, LOCK_NAME);
  let handle;
  try {
    handle = await open(path, 'wx');
  } catch (err) {
    if (err?.code === 'EEXIST') throw new LockError('another backup run is in progress on this machine');
    throw err;
  }
  await handle.writeFile(String(process.pid));
  await handle.close();
  return async () => rm(path, { force: true });
}

/** @param {{ list: Function, upload: Function, remove: Function }} drive */
export async function acquireDriveLock(drive, logsFolderId, { now = () => new Date(), ttlMs = 2 * 60 * 60_000 } = {}) {
  const existing = await drive.list(`name = '${LOCK_NAME}' and '${logsFolderId}' in parents and trashed = false`, 'id,name,appProperties');
  for (const f of existing) {
    const until = Date.parse(f.appProperties?.lockedUntil ?? '');
    if (Number.isFinite(until) && until > now().getTime()) throw new LockError('another backup run holds the Drive lock');
    await drive.remove(f.id); // expired lock from a crashed run
  }
  const id = await drive.upload({
    name: LOCK_NAME,
    parentId: logsFolderId,
    data: Buffer.from('lock'),
    mimeType: 'text/plain',
    appProperties: { lockedUntil: new Date(now().getTime() + ttlMs).toISOString() },
  });
  return async () => {
    try {
      await drive.remove(id);
    } catch {
      /* the lock expires on its own */
    }
  };
}
