/*
 * Reports the technician has submitted and the server has not confirmed. A report must never be sent twice and
 * never be lost: before every send the server is asked whether it already has the report, and a record is removed
 * only when the server has confirmed it. Records hold customer data: never log them.
 */
import { technicianApi, TechExistingReportRef, TechFieldReportPayload } from '@/services/technicianApi';
import { ApiError } from '@/services/api/client';
import { asChanged, deleteDraft, removeLegacyDraft, removeSent, techStore } from './reportDraftStore';
import { Photo, PhotoError, isLocalPhoto, isUploaded, uploadPhoto, uploadedLink } from './photoUploads';
import { markJobFiled } from './savedJobs';

export interface WaitingReport {
  technicianId: string;
  scheduleId: string;
  payload: TechFieldReportPayload;
  customerName: string;
  /** Only 'waiting' is sent without the technician asking. 'changed': edited after Submit. */
  state: 'waiting' | 'changed' | 'signedOut' | 'refused' | 'conflict';
  /** Shown to the technician. */
  reason: string;
  /** It was posted and the answer is not known. */
  unsure: boolean;
  /** Changed after such a post, so the server may hold an earlier copy. */
  edited: boolean;
  /** The draft holds edits that were not submitted: it is not deleted until Submit or the technician says so. */
  draftAhead?: boolean;
  /** The last try got as far as posting it, and failed. */
  postFailed?: boolean;
  /** The phone could not store it: it lives only as long as the open page. */
  onlyInMemory?: boolean;
}

export type SendResult =
  /** `givenUp`: the technician had removed it from the phone while it was on its way. */
  | { kind: 'sent'; givenUp?: boolean }
  /** Another tab, or an earlier call, is sending it now. */
  | { kind: 'busy' }
  /** Nothing left to send. */
  | { kind: 'none' }
  | { kind: 'kept'; report: WaitingReport };

export type OutboxEvent =
  | { type: 'changed' }
  | { type: 'sending'; scheduleId: string; active: boolean }
  | { type: 'sent'; scheduleId: string; reportNumber: string; givenUp?: boolean };

const listeners = new Set<(event: OutboxEvent) => void>();
export function onOutboxChange(listener: (event: OutboxEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const tell = (event: OutboxEvent) => listeners.forEach((listener) => listener(event));

const store = () => techStore<WaitingReport>('outbox');
/** Reports the phone could not store. */
const memory = new Map<string, WaitingReport>();
const keyOf = (technicianId: string, scheduleId: string) => `${technicianId}|${scheduleId}`;

/** Rejects when the phone cannot be read: "nothing there" would be taken as "already sent". */
async function read(technicianId: string, scheduleId: string): Promise<WaitingReport | null> {
  const held = memory.get(keyOf(technicianId, scheduleId));
  if (held) return held;
  // Without any phone storage, what is in the page is all there is.
  if (!globalThis.indexedDB) return null;
  const record = await store().get(technicianId, scheduleId);
  return record?.value ?? null;
}

async function write(report: WaitingReport): Promise<void> {
  const key = keyOf(report.technicianId, report.scheduleId);
  const value = { ...report };
  delete value.onlyInMemory;
  try {
    await store().put(report.technicianId, report.scheduleId, value);
    memory.delete(key);
  } catch {
    memory.set(key, { ...value, onlyInMemory: true });
  }
  tell({ type: 'changed' });
}

/**
 * Changes a report as it is now, not as it was read before a wait: it may have been corrected or given up since.
 * `next` returns undefined to leave it as it is.
 */
async function change(
  technicianId: string,
  scheduleId: string,
  next: (now: WaitingReport | null) => WaitingReport | null | undefined,
): Promise<WaitingReport | null> {
  const key = keyOf(technicianId, scheduleId);
  if (!memory.has(key)) {
    try {
      let written = false;
      const after = await store().update(technicianId, scheduleId, (now) => {
        const value = next(now);
        written = value !== undefined;
        return value;
      });
      if (written) tell({ type: 'changed' });
      return after;
    } catch {
      /* The phone cannot store it: it is changed in the page. */
    }
  }
  const before = await read(technicianId, scheduleId);
  const value = next(before);
  if (value === undefined) return before;
  if (value) await write(value);
  else await removeWaitingReport(technicianId, scheduleId);
  return value;
}

export async function listWaitingReports(technicianId: string): Promise<WaitingReport[]> {
  const stored = await store().list(technicianId).catch(() => []);
  const all = new Map(stored.map((r) => [keyOf(technicianId, r.id), r.value]));
  for (const [key, report] of memory) if (report.technicianId === technicianId) all.set(key, report);
  return [...all.values()];
}

/** For showing only: null when there is none, or it cannot be read. */
export const getWaitingReport = (technicianId: string, scheduleId: string) =>
  read(technicianId, scheduleId).catch(() => null);

export async function removeWaitingReport(technicianId: string, scheduleId: string): Promise<void> {
  memory.delete(keyOf(technicianId, scheduleId));
  await store().delete(technicianId, scheduleId).catch(() => {});
  tell({ type: 'changed' });
}

const samePayload = (a: TechFieldReportPayload, b: TechFieldReportPayload) => JSON.stringify(a) === JSON.stringify(b);

/** Keeps the report before anything is sent. It replaces one already waiting for the same job. */
export async function queueReport(
  technicianId: string,
  payload: TechFieldReportPayload,
  customerName: string,
): Promise<void> {
  const next = (before: WaitingReport | null): WaitingReport => {
    const unsure = before?.unsure ?? false;
    return {
      technicianId,
      scheduleId: payload.scheduleId,
      payload,
      customerName,
      state: 'waiting',
      reason: '',
      unsure,
      edited: unsure && (before!.edited || !samePayload(before!.payload, payload)),
    };
  };
  try {
    await change(technicianId, payload.scheduleId, next);
  } catch {
    // The phone cannot even be read: the report must be kept all the same.
    await write(next(null));
  }
}

/** The technician changed the form. */
export async function markChanged(technicianId: string, scheduleId: string): Promise<void> {
  await change(technicianId, scheduleId, (now) => (now && !now.draftAhead ? asChanged(now) : undefined));
}

/** After a new sign-in, what stopped for the lack of one is tried again. */
export async function resumeAfterSignIn(technicianId: string): Promise<void> {
  for (const report of await listWaitingReports(technicianId)) {
    if (report.state !== 'signedOut') continue;
    await change(technicianId, report.scheduleId, (now) =>
      now?.state === 'signedOut' ? { ...now, state: 'waiting', reason: '' } : undefined,
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------
// One sender at a time for each report, also across tabs.

/**
 * So that a closed tab cannot block for ever. It is renewed while the send runs; a tab the phone has frozen can
 * still lose it, and the server refuses a second report of a job.
 */
const LEASE_MS = 5 * 60 * 1000;
const leases = new Set<string>();

function releaseLeases(): void {
  try {
    for (const key of leases) localStorage.removeItem(key);
  } catch {
    /* Storage is not reachable. */
  }
  leases.clear();
}
if (typeof window !== 'undefined') window.addEventListener('pagehide', releaseLeases);

/** For browsers without Web Locks. The server refuses a second report of a job should this ever be passed. */
async function withLease<R>(name: string, work: () => Promise<R>, busy: R): Promise<R> {
  const key = `pys_send_${name}`;
  const owner = `${Date.now()}-${Math.random()}`;
  const held = (): { owner: string; until: number } | null => JSON.parse(localStorage.getItem(key) || 'null');
  try {
    const until = held()?.until ?? 0;
    // A lease that ends later than a new one would has been written with a wrong clock: it is ignored.
    if (until > Date.now() && until <= Date.now() + LEASE_MS) return busy;
    localStorage.setItem(key, JSON.stringify({ owner, until: Date.now() + LEASE_MS }));
    // Another tab may have written at the same moment: the later write wins.
    await new Promise((resolve) => setTimeout(resolve, 30 + Math.random() * 50));
    if (held()?.owner !== owner) return busy;
    leases.add(key);
  } catch {
    return work();
  }
  // Photos on a weak line can take longer than one lease.
  const renew = setInterval(() => {
    try {
      if (held()?.owner === owner) localStorage.setItem(key, JSON.stringify({ owner, until: Date.now() + LEASE_MS }));
    } catch {
      /* It runs out by itself. */
    }
  }, LEASE_MS / 5);
  try {
    return await work();
  } finally {
    clearInterval(renew);
    try {
      if (held()?.owner === owner) localStorage.removeItem(key);
    } catch {
      /* It runs out by itself. */
    }
    leases.delete(key);
  }
}

function withSendLock<R>(name: string, work: () => Promise<R>, busy: R): Promise<R> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request) return withLease(name, work, busy);
  return locks.request(name, { ifAvailable: true }, (lock) => (lock ? work() : Promise.resolve(busy))) as Promise<R>;
}

// ---------------------------------------------------------------------------------------------------------------
// Sending

const signedIn = (technicianId: string) => technicianApi.getStoredTech()?.id === technicianId;

/** The server has confirmed the report: nothing of it is kept. */
async function confirmed(sent: WaitingReport): Promise<SendResult> {
  const { technicianId, scheduleId } = sent;
  const isSent = (now: WaitingReport) => !now.draftAhead && samePayload(now.payload, sent.payload);
  const done = (givenUp = false): SendResult => {
    void markJobFiled(technicianId, scheduleId, sent.payload.manualReportNumber);
    tell({ type: 'sent', scheduleId, reportNumber: sent.payload.manualReportNumber, givenUp });
    return { kind: 'sent', givenUp };
  };
  // Edited or submitted again while this one was on its way: that is not on the server.
  const stays = (now: WaitingReport) => keep(now, 'conflict', earlierCopy(sent));
  const held = memory.get(keyOf(technicianId, scheduleId));
  if (held || !globalThis.indexedDB) {
    if (held && !isSent(held)) return stays(held);
    await deleteDraft(technicianId, scheduleId).catch(() => {});
    await removeWaitingReport(technicianId, scheduleId);
  } else {
    try {
      const left = await removeSent(technicianId, scheduleId, isSent);
      if (left === 'gone') {
        tell({ type: 'changed' });
        return done(true);
      }
      if (left) return stays(left);
    } catch {
      // Nothing was removed: the record left behind finishes the job next time.
      const now = await read(technicianId, scheduleId);
      if (now && !isSent(now)) return stays(now);
      removeLegacyDraft(scheduleId);
      return done();
    }
    tell({ type: 'changed' });
  }
  removeLegacyDraft(scheduleId);
  return done();
}

/**
 * Notes how a try on `tried` ended, on the report as it is now. Given up meanwhile: nothing is written.
 * Corrected meanwhile: the correction is kept, and a refusal of the old copy says nothing about it.
 */
async function keep(
  tried: WaitingReport,
  state: WaitingReport['state'],
  reason: string,
  { postFailed = false, ...changes }: Partial<WaitingReport> = {},
): Promise<SendResult> {
  const kept = await change(tried.technicianId, tried.scheduleId, (now) => {
    if (!now) return null;
    const stale = state === 'refused' && !samePayload(now.payload, tried.payload);
    const next: WaitingReport = samePayload(now.payload, tried.payload)
      ? { ...now, ...changes, state, reason, postFailed }
      : { ...now, state: stale ? 'waiting' : state, reason: stale ? '' : reason, postFailed };
    return next.draftAhead ? asChanged(next) : next;
  });
  return kept ? { kind: 'kept', report: kept } : { kind: 'none' };
}

const earlierCopy = (report: WaitingReport) =>
  `The office may have an earlier copy of report ${report.payload.manualReportNumber}. ` +
  'Your later changes were not sent. Call the office. They are still on this phone.';

export const serverNumber = (report: TechExistingReportRef) =>
  (report.reportNumber || report.report_number || '').trim();

export const otherNumberReason = (theirs: string, mine?: string) =>
  `The office already has report ${theirs} for this job${mine ? `, not your report ${mine}` : ''}. ` +
  'Call the office. What you wrote is still on this phone.';

export const NOT_THE_SAME_REPORT =
  'The office already has a report with this number, but it is not the same as yours. Call the office.';

const HALF_SAVED_MS = 10 * 60 * 1000;
/** A report the server has not finished saving. It may still take it back. */
export function halfSavedReason(report: TechExistingReportRef): string {
  const since = Date.parse(report.created_at ?? '');
  return Date.now() - since > HALF_SAVED_MS
    ? 'The office has had this report only half saved for a long time. Call the office.'
    : 'The server is still saving this report.';
}

export interface ReportContent {
  primaryOutcome: string;
  customerRepresentative: string;
  assetId?: string;
  findings: string;
  work: string;
}

const clean = (value: unknown) => String(value ?? '').replace(/\r\n/g, '\n').trim();

/**
 * The number is not enough: the office form suggests the same one. The server stores these as they were sent
 * (empty as null).
 */
export function sameContent(theirs: TechExistingReportRef, mine: ReportContent): boolean {
  const assets = theirs.assets ?? [];
  const asset = assets.find((a) => (a.asset_id || a.assetId) === mine.assetId) ?? assets[0];
  return (
    clean(theirs.primary_outcome || theirs.primaryOutcome) === clean(mine.primaryOutcome) &&
    clean(theirs.customer_representative || theirs.customerRepresentative) === clean(mine.customerRepresentative) &&
    clean(asset?.diagnosis_findings || asset?.diagnosisFindings) === clean(mine.findings) &&
    clean(asset?.work_performed || asset?.workPerformed) === clean(mine.work)
  );
}

export function contentOf(payload: TechFieldReportPayload): ReportContent {
  const asset = payload.assets[0] as
    | { assetId?: string; diagnosisFindings?: string; workPerformed?: string }
    | undefined;
  return {
    primaryOutcome: payload.primaryOutcome,
    customerRepresentative: payload.customerRepresentative,
    assetId: asset?.assetId,
    findings: asset?.diagnosisFindings ?? '',
    work: asset?.workPerformed ?? '',
  };
}

/** What to do when the server says it has a report for this job. */
function settle(report: WaitingReport, existing: TechExistingReportRef): Promise<SendResult> {
  const theirs = serverNumber(existing);
  const mine = report.payload.manualReportNumber.trim();
  if (theirs !== mine) return keep(report, 'conflict', otherNumberReason(theirs, mine));
  // The server may still take such a report back, so it does not count yet.
  if (existing.status === 'DRAFT') return keep(report, 'waiting', halfSavedReason(existing));
  if (report.edited || report.draftAhead) return keep(report, 'conflict', earlierCopy(report));
  if (!sameContent(existing, contentOf(report.payload))) return keep(report, 'conflict', NOT_THE_SAME_REPORT);
  return confirmed(report);
}

/** The open job turned out to have a report on the server: what becomes of the one waiting here. */
export async function settleWaitingReport(
  technicianId: string,
  scheduleId: string,
  existing: TechExistingReportRef,
): Promise<SendResult> {
  const report = await read(technicianId, scheduleId);
  return report ? settle(report, existing) : { kind: 'none' };
}

// ---------------------------------------------------------------------------------------------------------------
// Photos: a report carries the picture until it is uploaded, and never to the server.

const PHOTO_FIELDS = [
  ['before', 'beforePhotoUrl'],
  ['after', 'afterPhotoUrl'],
] as const;

/** The photos of this report that are still pictures, not links. */
export function localPhotos({ technicianId, scheduleId, payload }: WaitingReport): Photo[] {
  return PHOTO_FIELDS.flatMap(([slot, field]) => {
    const data = payload[field];
    return isLocalPhoto(data) ? [{ technicianId, scheduleId, slot, data }] : [];
  });
}

export async function photosToUpload(report: WaitingReport): Promise<Photo[]> {
  const missing: Photo[] = [];
  for (const photo of localPhotos(report)) if (!(await isUploaded(photo))) missing.push(photo);
  return missing;
}

/** Picture -> link, for those that are uploaded. */
async function linksFor(report: WaitingReport): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  for (const photo of localPhotos(report)) {
    const link = await uploadedLink(photo);
    if (link) links.set(photo.data, link);
  }
  return links;
}

/** The report as it is posted, or null while one of its pictures has no link. */
function withLinks(payload: TechFieldReportPayload, links: Map<string, string>): TechFieldReportPayload | null {
  const body = { ...payload };
  for (const [, field] of PHOTO_FIELDS) {
    const value = body[field];
    if (!isLocalPhoto(value)) continue;
    const link = links.get(value);
    if (!link) return null;
    body[field] = link;
  }
  return body;
}

const statusOf = (error: unknown) => (error instanceof ApiError ? error.statusCode : 0);
/** The server's own answer that this request will not work as it is. 408 and 429 only mean "not now". */
const isRefusal = (status: number) => status >= 400 && status < 500 && ![401, 408, 429].includes(status);

/** The server's "Request validation failed" says nothing by itself: the first thing it found wrong does. */
function refusalReason(error: ApiError): string {
  const details = error.details as { message?: string }[] | undefined;
  return (Array.isArray(details) && details[0]?.message) || error.message;
}

const SIGNED_OUT = 'You are signed out. Sign in again, then this report can be sent.';

async function photoFailed(report: WaitingReport, { slot, error }: PhotoError): Promise<SendResult> {
  const status = error.statusCode;
  if (status === 401) return keep(report, 'signedOut', SIGNED_OUT);
  // Removed or replaced while it was on its way: the failure says nothing about the report as it is now.
  const now = await getWaitingReport(report.technicianId, report.scheduleId);
  const field = slot === 'before' ? 'beforePhotoUrl' : 'afterPhotoUrl';
  if (now && now.payload[field] !== report.payload[field]) return keep(report, 'waiting', '');
  if (isRefusal(status)) {
    const why = error.message.replace(/\.?$/, '.');
    const reason = `The ${slot} photo could not be uploaded: ${why} Open the job, then try again or remove the photo, and send again.`;
    return keep(report, 'refused', reason);
  }
  const why =
    navigator.onLine === false
      ? 'there is no internet'
      : status === 429
        ? 'the server is busy'
        : status >= 500
          ? 'the server had a problem'
          : 'no answer';
  return keep(report, 'waiting', `The ${slot} photo could not be uploaded yet: ${why}.`);
}

/** `posted`: the error is the answer to the post itself. Only that says the server did not take the report. */
async function failed(report: WaitingReport, error: unknown, posted: boolean): Promise<SendResult> {
  if (error instanceof PhotoError) return photoFailed(report, error);
  const status = statusOf(error);
  const notTaken = posted ? { unsure: false, edited: false } : {};
  const tried = { postFailed: posted };
  if (status === 401) {
    return keep(report, 'signedOut', SIGNED_OUT, tried);
  }
  if (status === 413) {
    const reason = 'The report is too large to send. Shorten the notes, or remove a photo, then send again.';
    return keep(report, 'refused', reason, { ...tried, ...notTaken });
  }
  if (isRefusal(status)) {
    return keep(report, 'refused', refusalReason(error as ApiError), { ...tried, ...notTaken });
  }
  if (status === 429) return keep(report, 'waiting', 'The server is busy.', tried);
  if (status >= 500) return keep(report, 'waiting', 'The server had a problem.', tried);
  return keep(report, 'waiting', 'No answer from the server.', tried);
}

async function attempt(technicianId: string, scheduleId: string, manual: boolean): Promise<SendResult> {
  let report = await read(technicianId, scheduleId);
  if (!report) return { kind: 'none' };
  if (!manual && report.state !== 'waiting') return { kind: 'kept', report };
  let posted = false;
  try {
    let body: TechFieldReportPayload;
    for (;;) {
      // Always ask first: an earlier try, another tab or the office may have filed it.
      const { existingReport } = await technicianApi.getJobDetail(scheduleId);
      if (existingReport) {
        const latest = await read(technicianId, scheduleId);
        return latest ? await settle(latest, existingReport) : { kind: 'none' };
      }
      if (localPhotos(report).length) {
        const latest: WaitingReport | null = await read(technicianId, scheduleId);
        if (!latest) return { kind: 'none' };
        report = latest;
      }
      // Missing photos first. After an upload, which can take long, everything is looked at again.
      const missing: Photo[] = report.draftAhead ? [] : await photosToUpload(report);
      if (missing.length) {
        for (const photo of missing) {
          if (!signedIn(technicianId)) return { kind: 'kept', report };
          // Changed meanwhile: look again, so that a photo no longer wanted is not uploaded.
          const now: WaitingReport | null = await read(technicianId, scheduleId);
          if (!now || now.draftAhead || !samePayload(now.payload, report.payload)) break;
          await uploadPhoto(photo);
        }
        if (!signedIn(technicianId)) return { kind: 'kept', report };
        continue;
      }
      // Asking for a link is done under the sign-in of the moment too.
      if (!signedIn(technicianId)) return { kind: 'kept', report };
      const links = await linksFor(report);
      // The wait was long: what is posted is the report as it is now, if it is still wanted.
      let otherPhoto = false;
      const marked = await change(technicianId, scheduleId, (now) => {
        if (!now) return null;
        if (now.draftAhead) return undefined;
        otherPhoto = !withLinks(now.payload, links);
        // Submitted again with another photo while we looked: that one has to be uploaded first.
        if (otherPhoto) {
          report = now;
          return undefined;
        }
        return { ...now, state: 'waiting', reason: '', unsure: true, postFailed: false };
      });
      if (!marked) return { kind: 'none' };
      if (otherPhoto) continue;
      report = marked;
      if (marked.draftAhead) return { kind: 'kept', report };
      body = withLinks(marked.payload, links)!;
      break;
    }
    // Nothing may come between this check and the post: the post takes whoever is signed in now.
    if (!signedIn(technicianId)) return { kind: 'kept', report };
    posted = true;
    await technicianApi.submitFieldReport(body);
    return await confirmed(report);
  } catch (error) {
    // Under another technician's sign-in the answer says nothing about this report.
    if (!signedIn(technicianId)) return { kind: 'kept', report: report! };
    if (posted && isRefusal(statusOf(error))) {
      // "Already recorded" may be our own earlier try.
      try {
        const { existingReport } = await technicianApi.getJobDetail(scheduleId);
        const latest = existingReport && (await read(technicianId, scheduleId));
        if (latest) return await settle(latest, existingReport!);
      } catch (checkError) {
        return failed(report!, checkError, false);
      }
    }
    return failed(report!, error, posted);
  }
}

/** `manual` is the technician's "Send now" or Submit: it also tries a report that was refused. */
export async function sendReport(
  technicianId: string,
  scheduleId: string,
  { manual = false } = {},
): Promise<SendResult> {
  if (!signedIn(technicianId)) {
    const report = await read(technicianId, scheduleId);
    return report ? { kind: 'kept', report } : { kind: 'none' };
  }
  return withSendLock<SendResult>(
    keyOf(technicianId, scheduleId),
    async () => {
      tell({ type: 'sending', scheduleId, active: true });
      try {
        return await attempt(technicianId, scheduleId, manual);
      } finally {
        tell({ type: 'sending', scheduleId, active: false });
      }
    },
    { kind: 'busy' },
  );
}
