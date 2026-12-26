/*
 * What a technician has not sent yet, kept on the phone in IndexedDB. Records hold customer data: never log them.
 * Every record belongs to one technician; nothing here reads across technicians except the sweeps.
 */
import type { WaitingReport } from './reportOutbox';

const DB_NAME = 'pys_tech';
const DB_VERSION = 4;
/** A new kind of record is added here, with DB_VERSION raised by one. */
const STORE_NAMES = ['drafts', 'outbox', 'uploads', 'jobs'] as const;
export type TechStoreName = (typeof STORE_NAMES)[number];

const OPEN_TIMEOUT_MS = 4000;
export const DRAFT_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

export interface TechRecord<T> {
  technicianId: string;
  id: string;
  /** When it was last saved (ms since 1970). */
  savedAt: number;
  value: T;
}

let connection: { factory: IDBFactory; db: Promise<IDBDatabase> } | null = null;

function openDb(): Promise<IDBDatabase> {
  const factory = globalThis.indexedDB;
  if (!factory) return Promise.reject(new DOMException('No IndexedDB', 'NotSupportedError'));
  if (connection?.factory === factory) return connection.db;

  // Only a newer connection than this one may stay cached.
  const forget = () => {
    if (connection?.db === db) connection = null;
  };
  const db: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
    let late = false;
    // Some phones never answer. Say so instead of waiting for ever.
    const timer = setTimeout(() => {
      late = true;
      reject(new DOMException('No answer', 'TimeoutError'));
    }, OPEN_TIMEOUT_MS);
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      for (const name of STORE_NAMES) {
        if (!request.result.objectStoreNames.contains(name)) {
          request.result.createObjectStore(name, { keyPath: ['technicianId', 'id'] });
        }
      }
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const opened = request.result;
      if (late) {
        opened.close();
        return;
      }
      // A newer version of the app in another tab must be able to upgrade.
      opened.onversionchange = () => {
        opened.close();
        forget();
      };
      opened.onclose = forget;
      resolve(opened);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
  connection = { factory, db };
  db.catch(forget);
  return db;
}

async function transactOver<R>(
  stores: TechStoreName[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction, guard: (step: () => void) => void) => IDBRequest<R>,
): Promise<R> {
  const db = await openDb();
  return new Promise<R>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let request: IDBRequest<R> | undefined;
    let thrown: unknown;
    // Only a completed transaction counts as saved.
    tx.oncomplete = () => resolve(request!.result);
    tx.onabort = () => reject(thrown ?? tx.error ?? new DOMException('Aborted', 'AbortError'));
    try {
      // What is written after a read must not lose the reason it failed ("storage is full").
      request = work(tx, (step) => {
        try {
          step();
        } catch (error) {
          thrown = error;
          tx.abort();
        }
      });
    } catch (error) {
      reject(error);
      tx.abort();
    }
  });
}

const transact = <R>(
  store: TechStoreName,
  mode: IDBTransactionMode,
  work: (objects: IDBObjectStore) => IDBRequest<R>,
) => transactOver([store], mode, (tx) => work(tx.objectStore(store)));

// One operation at a time, in the order asked, so an older save never lands after a newer one.
let queue: Promise<unknown> = Promise.resolve();
function inOrder<R>(work: () => Promise<R>): Promise<R> {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

const readRecord = <T>(store: TechStoreName, technicianId: string, id: string) =>
  transact<TechRecord<T> | undefined>(store, 'readonly', (s) => s.get([technicianId, id]));
const writeRecord = <T>(store: TechStoreName, record: TechRecord<T>) =>
  transact(store, 'readwrite', (s) => s.put(record));
const removeRecord = (store: TechStoreName, technicianId: string, id: string) =>
  transact(store, 'readwrite', (s) => s.delete([technicianId, id]));

export function techStore<T>(store: TechStoreName) {
  return {
    put: (technicianId: string, id: string, value: T): Promise<number> =>
      inOrder(async () => {
        const savedAt = Date.now();
        await writeRecord(store, { technicianId, id, savedAt, value });
        return savedAt;
      }),
    get: (technicianId: string, id: string): Promise<TechRecord<T> | null> =>
      inOrder(async () => (await readRecord<T>(store, technicianId, id)) ?? null),
    delete: (technicianId: string, id: string): Promise<void> =>
      inOrder(async () => {
        await removeRecord(store, technicianId, id);
      }),
    /**
     * Reads and writes in one transaction, so that nothing gets in between, from this tab or another. `next`
     * gets the value or null and returns the new one; undefined leaves it, null removes it. Resolves with what
     * is there afterwards.
     */
    update: (technicianId: string, id: string, next: (value: T | null) => T | null | undefined): Promise<T | null> =>
      inOrder(async () => {
        let after: T | null = null;
        await transact<TechRecord<T> | undefined>(store, 'readwrite', (s) => {
          const request = s.get([technicianId, id]);
          request.onsuccess = () => {
            const before = (request.result as TechRecord<T> | undefined)?.value ?? null;
            const value = next(before);
            after = value === undefined ? before : value;
            if (value) s.put({ technicianId, id, savedAt: Date.now(), value });
            else if (value === null) s.delete([technicianId, id]);
          };
          return request;
        });
        return after;
      }),
    list: (technicianId: string): Promise<TechRecord<T>[]> =>
      inOrder(() =>
        transact<TechRecord<T>[]>(store, 'readonly', (s) =>
          s.getAll(IDBKeyRange.bound([technicianId, ''], [technicianId, '\uffff'])),
        ),
      ),
  };
}

/** Deletes across technicians: the sweeps only. */
export function deleteRecords<T>(store: TechStoreName, goes: (record: TechRecord<T>) => boolean): Promise<void> {
  return inOrder(async () => {
    const all = await transact<TechRecord<T>[]>(store, 'readonly', (s) => s.getAll());
    for (const record of all.filter(goes)) await removeRecord(store, record.technicianId, record.id);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The report draft

export interface ReportDraft {
  reportNumber?: string;
  reportedDate?: string;
  startTime?: string;
  endTime?: string;
  selectedAssetId?: string;
  assistantName?: string;
  performedServiceType?: string;
  filterCleaned?: boolean;
  coilJetWashed?: boolean;
  drainCleared?: boolean;
  electricalTightened?: boolean;
  gasAdded?: boolean;
  gasType?: string;
  gasQty?: string;
  primaryOutcome?: 'COMPLETED' | 'PENDING_PARTS' | 'PENDING_REPAIRS';
  diagnosisFindings?: string;
  workPerformed?: string;
  technicianRemarks?: string;
  pendingItemDesc?: string;
  customerRep?: string;
  paymentCollected?: boolean;
  paymentAmount?: string;
  paymentMethod?: 'UPI' | 'CASH' | 'CHEQUE' | 'NEFT';
  paymentReference?: string;
  /** A link to an uploaded photo, or a data URL of one that is not uploaded. */
  beforePhoto?: string | null;
  afterPhoto?: string | null;
  signature?: string | null;
}

/** As kept on the phone: a photo that is only on the phone is a Blob. */
type StoredDraft = Omit<ReportDraft, 'beforePhoto' | 'afterPhoto'> & {
  beforePhoto?: string | Blob | null;
  afterPhoto?: string | Blob | null;
};

const PICTURES = ['beforePhoto', 'afterPhoto', 'signature'] as const;

function toBlob(photo: string | null | undefined): string | Blob | null | undefined {
  const match = photo?.match(/^data:([^;,]*);base64,(.*)$/);
  if (!match) return photo;
  const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: match[1] });
}

export async function toDataUrl(photo: string | Blob | null | undefined): Promise<string | null | undefined> {
  if (photo === null || photo === undefined || typeof photo === 'string') return photo;
  const bytes = new Uint8Array(await photo.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${photo.type};base64,${btoa(binary)}`;
}

/** Converts the photos the draft has. A draft holds only what was changed, so none is added. */
async function fromStored(value: StoredDraft): Promise<ReportDraft> {
  const draft = { ...value } as ReportDraft;
  if ('beforePhoto' in value) draft.beforePhoto = await toDataUrl(value.beforePhoto);
  if ('afterPhoto' in value) draft.afterPhoto = await toDataUrl(value.afterPhoto);
  return draft;
}

function toStored(draft: ReportDraft): StoredDraft {
  const value: StoredDraft = { ...draft };
  if ('beforePhoto' in draft) value.beforePhoto = toBlob(draft.beforePhoto);
  if ('afterPhoto' in draft) value.afterPhoto = toBlob(draft.afterPhoto);
  return value;
}

const isExpired = (record: TechRecord<unknown>) => Date.now() - record.savedAt > DRAFT_LIFETIME_MS;

/** The drafts whose last save or read failed. */
const failing = new Set<string>();
const saveListeners = new Set<() => void>();
export function noteSaved(ok: boolean, technicianId: string | null, scheduleId: string): void {
  const before = failing.size > 0;
  const key = `${technicianId}|${scheduleId}`;
  if (ok) failing.delete(key);
  else failing.add(key);
  if (before !== failing.size > 0) saveListeners.forEach((listener) => listener());
}
export const hasSaveFailed = () => failing.size > 0;
export function onSaveHealth(listener: () => void): () => void {
  saveListeners.add(listener);
  return () => {
    saveListeners.delete(listener);
  };
}

/**
 * Resolves with the time of the save, only once it is really on the phone. When it cannot be saved, it rejects,
 * after trying to keep the typed text: a picture that changed is left out (not recorded as removed), and one that
 * was removed or replaced does not stay behind.
 */
export function saveDraft(
  technicianId: string,
  scheduleId: string,
  draft: ReportDraft,
  { unsubmitted = false } = {},
): Promise<number> {
  return inOrder(async () => {
    const record = {
      technicianId,
      id: scheduleId,
      savedAt: Date.now(),
      value: toStored(draft),
    };
    const write = (next: TechRecord<StoredDraft>) =>
      unsubmitted ? writeAhead(next) : writeRecord('drafts', next);
    try {
      await write(record);
      noteSaved(true, technicianId, scheduleId);
      unmarkSaved(technicianId, scheduleId, record.value);
      return record.savedAt;
    } catch (error) {
      noteSaved(false, technicianId, scheduleId);
      try {
        const old = await readRecord<StoredDraft>('drafts', technicianId, scheduleId);
        const before = old && (await fromStored(old.value));
        const value = { ...record.value };
        const legacy = readLegacyDraft(scheduleId);
        for (const key of PICTURES) {
          if (!draft[key] || before?.[key] === draft[key]) continue;
          // Left out, the replaced picture of an old draft would come back. Stored as removed, it does not.
          if (legacy?.[key] && legacy[key] !== draft[key]) value[key] = null;
          else delete value[key];
        }
        await write({ ...record, value });
      } catch {
        /* The first failure is the one to report. */
      }
      throw error;
    }
  });
}

/**
 * What becomes of a waiting report once the draft holds something that was not submitted: it is not sent by
 * itself, and the server having it does not delete the draft. A conflict already says so.
 */
export function asChanged(report: WaitingReport): WaitingReport {
  if (report.state === 'changed' || report.state === 'conflict') return { ...report, draftAhead: true };
  const reason = report.state === 'refused' ? `The earlier try was not accepted: ${report.reason}` : '';
  return { ...report, state: 'changed', reason, draftAhead: true };
}

/** The draft and that mark in one step: there is no moment with the edit saved and the report still to be sent. */
const writeAhead = (record: TechRecord<StoredDraft>) =>
  transactOver(['drafts', 'outbox'], 'readwrite', (tx, guard) => putAhead(tx, guard, record));

function putAhead(tx: IDBTransaction, guard: (step: () => void) => void, record: TechRecord<StoredDraft>) {
  const outbox = tx.objectStore('outbox');
  const request = outbox.get([record.technicianId, record.id]);
  request.onsuccess = () =>
    guard(() => {
      const waiting = request.result as TechRecord<WaitingReport> | undefined;
      if (waiting && !waiting.value.draftAhead) outbox.put({ ...waiting, value: asChanged(waiting.value) });
      tx.objectStore('drafts').put(record);
    });
  return request;
}

/**
 * The server has the report: its draft and its waiting record go in one step. Resolves with the record when it
 * has to stay, because `isSent` says it is not (only) what the server has; then the draft stays too. 'gone':
 * there is no record any more, it had been given up.
 */
export function removeSent(
  technicianId: string,
  scheduleId: string,
  isSent: (report: WaitingReport) => boolean,
): Promise<WaitingReport | 'gone' | null> {
  return inOrder(async () => {
    let kept: WaitingReport | 'gone' | null = null;
    await transactOver(['drafts', 'outbox', 'uploads'], 'readwrite', (tx, guard) => {
      const outbox = tx.objectStore('outbox');
      const request = outbox.get([technicianId, scheduleId]);
      request.onsuccess = () =>
        guard(() => {
          const waiting = (request.result as TechRecord<WaitingReport> | undefined)?.value;
          // Given up while it was on its way: whatever is on the phone now was written afterwards.
          if (!waiting) {
            kept = 'gone';
            return;
          }
          if (!isSent(waiting)) {
            kept = waiting;
            return;
          }
          tx.objectStore('drafts').delete([technicianId, scheduleId]);
          tx.objectStore('uploads').delete(uploadsOf(technicianId, scheduleId));
          outbox.delete([technicianId, scheduleId]);
        });
      return request;
    });
    if (!kept || kept === 'gone') noteSaved(true, technicianId, scheduleId);
    if (!kept) unmarkPhotos(technicianId, scheduleId);
    return kept;
  });
}

/**
 * For what arrives after its form has closed. It counts as a change that was not submitted. Read and written in one
 * transaction: a draft that cannot be read is never written over.
 */
export function addToDraft(technicianId: string, scheduleId: string, fields: ReportDraft): Promise<void> {
  const added = toStored(fields);
  return inOrder(() =>
    transactOver(['drafts', 'outbox'], 'readwrite', (tx, guard) => {
      const request = tx.objectStore('drafts').get([technicianId, scheduleId]);
      request.onsuccess = () =>
        guard(() => {
          const stored = request.result as TechRecord<StoredDraft> | undefined;
          const value = { ...(stored && !isExpired(stored) ? stored.value : {}), ...added };
          putAhead(tx, guard, { technicianId, id: scheduleId, savedAt: Date.now(), value });
        });
      return request;
    }),
  ).then(
    () => {
      noteSaved(true, technicianId, scheduleId);
      unmarkSaved(technicianId, scheduleId, added);
    },
    () => noteSaved(false, technicianId, scheduleId),
  );
}

export async function loadDraft(
  technicianId: string,
  scheduleId: string,
): Promise<{ draft: ReportDraft; savedAt: number } | null> {
  const record = await techStore<StoredDraft>('drafts').get(technicianId, scheduleId);
  if (!record || isExpired(record)) return null;
  return { draft: await fromStored(record.value), savedAt: record.savedAt };
}

/** What is known about the uploaded photos of one job: records `<job>|...`. */
const uploadsOf = (technicianId: string, scheduleId: string) =>
  IDBKeyRange.bound([technicianId, `${scheduleId}|`], [technicianId, `${scheduleId}|\uffff`]);

export async function deleteDraft(technicianId: string, scheduleId: string): Promise<void> {
  await inOrder(async () => {
    await removeRecord('drafts', technicianId, scheduleId);
    await transact('uploads', 'readwrite', (s) => s.delete(uploadsOf(technicianId, scheduleId)));
  });
  noteSaved(true, technicianId, scheduleId);
}

/** Jobs with a report that is not sent: a draft, or one waiting to send. Waiting reports never expire. */
export async function countUnsentDrafts(technicianId: string): Promise<number> {
  const drafts = await techStore('drafts').list(technicianId);
  const waiting = await techStore('outbox').list(technicianId);
  return new Set([...drafts.filter((r) => !isExpired(r)), ...waiting].map((r) => r.id)).size;
}

export function deleteExpiredDrafts(): Promise<void> {
  deleteExpiredLegacyDrafts();
  deleteExpiredPhotoMarks();
  return inOrder(async () => {
    const all = await transact<TechRecord<unknown>[]>('drafts', 'readonly', (s) => s.getAll());
    for (const record of all.filter(isExpired)) {
      // The draft of a report still waiting to send stays, so that it can be opened and corrected.
      if (await readRecord('outbox', record.technicianId, record.id)) continue;
      await removeRecord('drafts', record.technicianId, record.id);
      noteSaved(true, record.technicianId, record.id);
    }
    const uploads = await transact<TechRecord<unknown>[]>('uploads', 'readonly', (s) => s.getAll());
    for (const record of uploads.filter(isExpired)) {
      await removeRecord('uploads', record.technicianId, record.id);
    }
  });
}

export function draftFailureReason(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'QuotaExceededError') return 'the phone’s storage is full';
  if (name === 'NotSupportedError') return 'this browser has no phone storage';
  return 'phone storage is blocked';
}

// An open form registers here, so that signing out can first save what was typed a moment ago.
const openForms = new Set<() => Promise<boolean>>();

/** `save` resolves true when the form holds changes that could not be saved. */
export function registerOpenDraft(save: () => Promise<boolean>): () => void {
  openForms.add(save);
  return () => {
    openForms.delete(save);
  };
}

export async function saveOpenDrafts(): Promise<{ unsaved: boolean }> {
  const results = await Promise.all([...openForms].map((save) => save()));
  return { unsaved: results.some(Boolean) };
}

// ---------------------------------------------------------------------------------------------------------------
// A photo chosen and not yet in the draft. A mark in localStorage, written at once, outlives an app that is closed
// meanwhile. It holds ids only, and the time of the choice.

type Slot = 'before' | 'after';
const MARK_PREFIX = 'pys_photo_';
const markKey = (technicianId: string, scheduleId: string, slot: Slot) =>
  `${MARK_PREFIX}${technicianId}|${scheduleId}|${slot}`;

export function markPhoto(technicianId: string, scheduleId: string, slot: Slot): void {
  try {
    localStorage.setItem(markKey(technicianId, scheduleId, slot), String(Date.now()));
  } catch {
    /* Storage is full or blocked: there is only no reminder. */
  }
}

export function unmarkPhoto(technicianId: string, scheduleId: string, slot: Slot): void {
  try {
    localStorage.removeItem(markKey(technicianId, scheduleId, slot));
  } catch {
    /* Storage is not reachable. */
  }
}

export function isPhotoMarked(technicianId: string, scheduleId: string, slot: Slot): boolean {
  try {
    return localStorage.getItem(markKey(technicianId, scheduleId, slot)) !== null;
  } catch {
    return false;
  }
}

export function unmarkPhotos(technicianId: string, scheduleId: string): void {
  unmarkPhoto(technicianId, scheduleId, 'before');
  unmarkPhoto(technicianId, scheduleId, 'after');
}

function unmarkSaved(technicianId: string, scheduleId: string, saved: StoredDraft): void {
  if (saved.beforePhoto) unmarkPhoto(technicianId, scheduleId, 'before');
  if (saved.afterPhoto) unmarkPhoto(technicianId, scheduleId, 'after');
}

function deleteExpiredPhotoMarks(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(MARK_PREFIX) && Date.now() - Number(localStorage.getItem(key)) > DRAFT_LIFETIME_MS) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    /* Storage is not reachable. */
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The draft of the earlier version: one per job in localStorage, with no technician on it.

const LEGACY_PREFIX = 'pys_draft_report_';
const legacyKey = (scheduleId: string) => `${LEGACY_PREFIX}${scheduleId}`;
/** When the sweep first saw an old draft: the draft itself carries no date. */
const firstSeenKey = (scheduleId: string) => `pys_draft_seen_${scheduleId}`;

/** An old draft goes 14 days after it was first seen, never on first sight. */
function deleteExpiredLegacyDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(LEGACY_PREFIX)) continue;
      const scheduleId = key.slice(LEGACY_PREFIX.length);
      const seen = Number(localStorage.getItem(firstSeenKey(scheduleId)));
      if (!seen) localStorage.setItem(firstSeenKey(scheduleId), String(Date.now()));
      else if (Date.now() - seen > DRAFT_LIFETIME_MS) removeLegacyDraft(scheduleId);
    }
  } catch {
    /* Storage is full or not reachable: nothing is removed. */
  }
}

export function readLegacyDraft(scheduleId: string): ReportDraft | null {
  try {
    return JSON.parse(localStorage.getItem(legacyKey(scheduleId)) || 'null');
  } catch {
    return null;
  }
}

export function removeLegacyDraft(scheduleId: string): void {
  try {
    localStorage.removeItem(legacyKey(scheduleId));
    localStorage.removeItem(firstSeenKey(scheduleId));
  } catch {
    /* Storage is not reachable: nothing to remove. */
  }
}
