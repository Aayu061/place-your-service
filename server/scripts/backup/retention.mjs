// 30-day retention (UTC). Runs only AFTER the new backup is verified. Rules:
//  * only files carrying this system's marker AND matching its name pattern are ever considered;
//  * a backup run = all files with the same run id (<label>_<YYYY-MM-DDTHHMMSSZ>);
//  * runs whose time is older than `days` are deleted, EXCEPT the newest verified run, which is always kept;
//  * idempotent: deleting an already-missing file is not an error.
import { APP_MARKER } from './drive.mjs';

export const RUN_ID_RE = /^([A-Za-z0-9-]{2,20})_(\d{4}-\d{2}-\d{2}T\d{6}Z)\.(app\.dump\.age|platform\.dump\.age|manifest\.json)$/;

export function runIdOf(name) {
  const m = RUN_ID_RE.exec(name);
  return m ? `${m[1]}_${m[2]}` : null;
}

/** "2026-11-25T020000Z" -> Date */
export function runTime(runId) {
  const m = /_(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(runId);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(t) ? null : new Date(t);
}

/**
 * @param {Array<{ id: string, name: string, appProperties?: Record<string,string> }>} files
 * @param {{ now: Date, days: number, label: string }} o
 * @returns {{ deleteIds: string[], deleteRuns: string[], keptNewestRun: string | null }}
 */
export function selectForDeletion(files, { now, days, label }) {
  const ours = files.filter(
    (f) => f.appProperties?.[APP_MARKER.key] === APP_MARKER.value && runIdOf(f.name)?.startsWith(`${label}_`),
  );
  const runs = new Map();
  for (const f of ours) {
    const id = runIdOf(f.name);
    if (!runs.has(id)) runs.set(id, []);
    runs.get(id).push(f);
  }
  // newest run whose manifest says verified
  const verified = [...runs.entries()]
    .filter(([, fs]) => fs.some((f) => f.name.endsWith('.manifest.json') && f.appProperties?.verified === 'true'))
    .map(([id]) => id)
    .sort();
  const keptNewestRun = verified.at(-1) ?? null;
  const cutoff = now.getTime() - days * 86_400_000;
  const deleteRuns = [...runs.keys()].filter((id) => {
    if (id === keptNewestRun) return false;
    const t = runTime(id);
    return t !== null && t.getTime() < cutoff;
  });
  const deleteIds = deleteRuns.flatMap((id) => runs.get(id).map((f) => f.id));
  return { deleteIds, deleteRuns: deleteRuns.sort(), keptNewestRun };
}
