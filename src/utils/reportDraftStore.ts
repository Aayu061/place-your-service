/*
 * What a technician has not sent yet, kept on the phone in IndexedDB. Records hold customer data: never log them.
 * Every record belongs to one technician; nothing here reads across technicians except the expiry sweep.
 */

const DB_NAME = 'pys_tech';
const DB_VERSION = 2;
/** A new kind of record (waiting to send, jobs offline) is added here, with DB_VERSION raised by one. */
const STORE_NAMES = ['drafts', 'outbox'] as const;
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

async function transact<R>(
  store: TechStoreName,
  mode: IDBTransactionMode,
  work: (objects: IDBObjectStore) => IDBRequest<R>,
): Promise<R> {
  const db = await openDb();
  return new Promise<R>((resolve, reject) => {
    const tx = db.transaction(store, mode);
    let request: IDBRequest<R> | undefined;
    // Only a completed transaction counts as saved.
    tx.oncomplete = () => resolve(request!.result);
    tx.onabort = () => reject(tx.error ?? new DOMException('Aborted', 'AbortError'));
    try {
      request = work(tx.objectStore(store));
    } catch (error) {
      reject(error);
      tx.abort();
    }
  });
}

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

async function toDataUrl(photo: string | Blob | null | undefined): Promise<string | null | undefined> {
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

let saveFailed = false;
const saveListeners = new Set<() => void>();
export function noteSaved(ok: boolean): void {
  if (saveFailed === !ok) return;
  saveFailed = !ok;
  saveListeners.forEach((listener) => listener());
}
export const hasSaveFailed = () => saveFailed;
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
export function saveDraft(technicianId: string, scheduleId: string, draft: ReportDraft): Promise<number> {
  return inOrder(async () => {
    const record = {
      technicianId,
      id: scheduleId,
      savedAt: Date.now(),
      value: toStored(draft),
    };
    try {
      await writeRecord('drafts', record);
      noteSaved(true);
      return record.savedAt;
    } catch (error) {
      noteSaved(false);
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
        await writeRecord('drafts', { ...record, value });
      } catch {
        /* The first failure is the one to report. */
      }
      throw error;
    }
  });
}

export async function loadDraft(
  technicianId: string,
  scheduleId: string,
): Promise<{ draft: ReportDraft; savedAt: number } | null> {
  const record = await techStore<StoredDraft>('drafts').get(technicianId, scheduleId);
  if (!record || isExpired(record)) return null;
  return { draft: await fromStored(record.value), savedAt: record.savedAt };
}

export const deleteDraft = (technicianId: string, scheduleId: string) =>
  techStore('drafts').delete(technicianId, scheduleId);

/** Jobs with a report that is not sent: a draft, or one waiting to send. Waiting reports never expire. */
export async function countUnsentDrafts(technicianId: string): Promise<number> {
  const drafts = await techStore('drafts').list(technicianId);
  const waiting = await techStore('outbox').list(technicianId);
  return new Set([...drafts.filter((r) => !isExpired(r)), ...waiting].map((r) => r.id)).size;
}

export function deleteExpiredDrafts(): Promise<void> {
  deleteExpiredLegacyDrafts();
  return inOrder(async () => {
    const all = await transact<TechRecord<unknown>[]>('drafts', 'readonly', (s) => s.getAll());
    for (const record of all.filter(isExpired)) {
      // The draft of a report still waiting to send stays, so that it can be opened and corrected.
      if (await readRecord('outbox', record.technicianId, record.id)) continue;
      await removeRecord('drafts', record.technicianId, record.id);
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
