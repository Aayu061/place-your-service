import { useCallback, useEffect, useRef, useState } from 'react';
import { technicianApi } from '@/services/technicianApi';
import {
  ReportDraft,
  deleteDraft,
  draftFailureReason,
  loadDraft,
  noteSaved,
  readLegacyDraft,
  registerOpenDraft,
  removeLegacyDraft,
  saveDraft,
  unmarkPhotos,
} from '@/utils/reportDraftStore';
import { markChanged } from '@/utils/reportOutbox';

const SAVE_DELAY_MS = 400;

export type DraftStatus = { savedAt: number } | { failed: string; unreadable?: boolean } | null;

export interface StoredReportDraft {
  draft: ReportDraft;
  /** null when it holds something of the earlier version's draft, which still has to be saved. */
  savedAt: number | null;
  /** The fields this technician's own record holds. */
  kept: string[];
}

type Field = keyof ReportDraft;

const same = (a: ReportDraft, b: ReportDraft) => (Object.keys(a) as Field[]).every((key) => a[key] === b[key]);

const pick = (draft: ReportDraft, keys: Iterable<string>): ReportDraft =>
  Object.fromEntries([...keys].map((key) => [key, draft[key as Field]]));

/** The values with the draft on top. An empty value never hides what is there. */
function withDraft(values: ReportDraft, draft: ReportDraft): ReportDraft {
  const filled = Object.entries(draft).filter(([, value]) => typeof value === 'boolean' || Boolean(value));
  return { ...values, ...Object.fromEntries(filled) };
}

/**
 * The earlier version's draft. It saved the service type whether or not it was chosen, and always put the job's
 * own back when it restored, so that one is not taken.
 */
function readOldDraft(scheduleId: string): ReportDraft | null {
  const old = readLegacyDraft(scheduleId);
  if (old) delete old.performedServiceType;
  return old;
}

/** This technician's draft of this job, with the earlier version's underneath once the server has opened the job. */
async function readStored(technicianId: string, scheduleId: string, serverOpened: boolean): Promise<StoredReportDraft | null> {
  const own = await loadDraft(technicianId, scheduleId);
  const old = serverOpened ? readOldDraft(scheduleId) : null;
  if (!own && !old) return null;
  return {
    // An old draft still here beside a record was never saved whole: it fills what the record lacks.
    draft: { ...old, ...own?.draft },
    savedAt: old ? null : own!.savedAt,
    kept: Object.keys(own?.draft ?? {}),
  };
}

/**
 * Keeps the report form's `fields` on the phone. The form calls `load`, then `begin` with the job's starting
 * values, and sets the fields `begin` returns. From then on every change is saved. Only what the technician
 * changed is kept, so that the job's own values are never frozen in a draft, and a job that was only opened is
 * not saved. `apply` sets the form's fields when a draft is read late.
 */
export function useReportDraft(
  scheduleId: string,
  fields: ReportDraft,
  apply: (values: ReportDraft) => void,
  /** The job has no unit of its own: the one on screen is kept with what is written about it. */
  keepUnit = false,
) {
  const [technicianId] = useState(() => technicianApi.getStoredTech()?.id ?? null);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<DraftStatus>(null);
  const [recovered, setRecovered] = useState(false);

  const latest = useRef(fields);
  const start = useRef(fields);
  /** What is already saved, or need not be. null: the last save failed. */
  const handled = useRef<ReportDraft | null>(fields);
  const active = useRef(false);
  /** The fields that belong in the draft. */
  const touched = useRef(new Set<string>());
  /** The fields changed on screen since the form opened. */
  const typed = useRef(new Set<string>());
  /** The technician has changed something since the last Submit. */
  const unsubmitted = useRef(false);
  /** The stored draft could not be read: nothing may be written over it. */
  const readFailed = useRef(false);
  const opened = useRef(false);
  const retrying = useRef<Promise<void> | null>(null);
  const failed = useRef(false);
  const legacy = useRef(false);
  /** Raised when the draft is removed, so that a save still on its way reports nothing. */
  const removals = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const write = useCallback(
    (draft: ReportDraft): Promise<void> => {
      handled.current = draft;
      const asked = removals.current;
      const saved = technicianId
        ? saveDraft(technicianId, scheduleId, pick(draft, touched.current), { unsubmitted: unsubmitted.current })
        : Promise.reject(new DOMException('Signed out', 'NotSupportedError'));
      return saved.then(
        (savedAt) => {
          if (asked !== removals.current) return;
          failed.current = false;
          setStatus({ savedAt });
          if (legacy.current) removeLegacyDraft(scheduleId);
          legacy.current = false;
        },
        (error: unknown) => {
          if (asked !== removals.current) return;
          failed.current = true;
          handled.current = null;
          setStatus({ failed: draftFailureReason(error) });
        },
      );
    },
    [technicianId, scheduleId],
  );

  const remove = useCallback(() => {
    removals.current += 1;
    handled.current = start.current;
    failed.current = false;
    legacy.current = false;
    readFailed.current = false;
    touched.current.clear();
    typed.current.clear();
    unsubmitted.current = false;
    // An old draft that was never taken into the form (the job did not open) stays.
    if (opened.current) removeLegacyDraft(scheduleId);
    setStatus(null);
    if (!technicianId) return Promise.resolve();
    return deleteDraft(technicianId, scheduleId).catch((error: unknown) => {
      setStatus({ failed: draftFailureReason(error) });
    });
  }, [technicianId, scheduleId]);

  const reportUnreadable = useCallback((error: unknown) => {
    const unreadable = (error as { name?: string }).name !== 'NotSupportedError';
    // With no phone storage at all there is no record to protect.
    readFailed.current = unreadable;
    noteSaved(false, technicianId, scheduleId);
    failed.current = typed.current.size > 0;
    handled.current = null;
    setStatus({
      failed: unreadable ? 'the draft already saved here could not be read' : draftFailureReason(error),
      unreadable,
    });
  }, [technicianId, scheduleId]);

  /** Reads the draft again. What was typed meanwhile wins over it. */
  const retry = useCallback((): Promise<void> => {
    retrying.current ??= (async () => {
      const asked = removals.current;
      try {
        const stored = await readStored(technicianId!, scheduleId, opened.current);
        if (asked !== removals.current) return;
        readFailed.current = false;
        failed.current = false;
        noteSaved(true, technicianId, scheduleId);
        setStatus(null);
        const screen = latest.current;
        const values = stored ? { ...withDraft(screen, stored.draft), ...pick(screen, typed.current) } : screen;
        if (stored) {
          stored.kept.forEach((key) => touched.current.add(key));
          latest.current = values;
          apply(values);
          setRecovered(true);
        }
        if (stored?.savedAt && typed.current.size === 0) {
          handled.current = values;
          setStatus({ savedAt: stored.savedAt });
        } else if (!same(values, start.current)) {
          await write(values);
        }
      } catch (error) {
        if (asked === removals.current) reportUnreadable(error);
      }
    })().finally(() => {
      retrying.current = null;
    });
    return retrying.current;
  }, [technicianId, scheduleId, apply, write, reportUnreadable]);

  /** The technician gives up the stored draft that cannot be read: what is on screen takes its place. */
  const startOver = useCallback(async () => {
    removals.current += 1; // a read still running must not bring the old draft back
    try {
      await deleteDraft(technicianId!, scheduleId);
    } catch (error) {
      reportUnreadable(error);
      return;
    }
    readFailed.current = false;
    failed.current = false;
    setStatus(null);
    setRecovered(false);
    legacy.current = opened.current; // the old copy goes once the new one is saved
    if (!same(latest.current, start.current)) await write(latest.current);
  }, [technicianId, scheduleId, write, reportUnreadable]);

  /** Saves now what is waiting. */
  const flush = useCallback((): Promise<void> => {
    clearTimeout(timer.current);
    const draft = latest.current;
    if (!active.current || (handled.current && same(draft, handled.current))) return Promise.resolve();
    if (readFailed.current) return typed.current.size ? retry() : Promise.resolve();
    return same(draft, start.current) ? remove() : write(draft);
  }, [write, remove, retry]);

  useEffect(() => {
    // Values set by `begin`, `discard` or `apply` are already in `latest`: a difference is the technician's.
    if (active.current) {
      let changed = false;
      for (const key of Object.keys(fields) as Field[]) {
        if (fields[key] === latest.current[key]) continue;
        touched.current.add(key);
        typed.current.add(key);
        changed = true;
      }
      if (changed && keepUnit && fields.selectedAssetId) touched.current.add('selectedAssetId');
      // The first change since Submit is marked at once, not with the draft's delay: a try may be about to
      // post the report as it was submitted.
      if (changed && !unsubmitted.current) {
        unsubmitted.current = true;
        if (technicianId) void markChanged(technicianId, scheduleId).catch(() => {});
      }
    }
    // A photo is on the phone from the moment it is chosen: no delay for it.
    const photo = fields.beforePhoto !== latest.current.beforePhoto || fields.afterPhoto !== latest.current.afterPhoto;
    latest.current = fields;
    clearTimeout(timer.current);
    if (!ready || !active.current || (handled.current && same(fields, handled.current))) return;
    timer.current = setTimeout(() => void flush(), photo ? 0 : SAVE_DELAY_MS);
  }, [fields, ready, flush, technicianId, scheduleId, keepUnit]);

  // The phone may close the page or the technician may leave the form before the wait is over.
  useEffect(() => {
    const saveNow = () => void flush();
    const saveWhenHidden = () => {
      if (document.visibilityState === 'hidden') saveNow();
    };
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', saveWhenHidden);
    const unregister = registerOpenDraft(async () => {
      await flush();
      return failed.current;
    });
    return () => {
      window.removeEventListener('pagehide', saveNow);
      document.removeEventListener('visibilitychange', saveWhenHidden);
      unregister();
      saveNow();
    };
  }, [flush]);

  /** The stored draft. The earlier version's only once the server has opened the job. */
  const load = useCallback(
    async (serverOpened: boolean): Promise<StoredReportDraft | null> => {
      opened.current = serverOpened;
      readFailed.current = false;
      if (!technicianId) return null;
      try {
        return await readStored(technicianId, scheduleId, serverOpened);
      } catch (error) {
        reportUnreadable(error);
        const old = serverOpened ? readOldDraft(scheduleId) : null;
        return old ? { draft: old, savedAt: null, kept: [] } : null;
      }
    },
    [technicianId, scheduleId, reportUnreadable],
  );

  const begin = useCallback(
    (startValues: ReportDraft, stored: StoredReportDraft | null): ReportDraft => {
      const values = stored ? withDraft(startValues, stored.draft) : startValues;
      start.current = startValues;
      latest.current = values;
      handled.current = values;
      active.current = true;
      typed.current.clear();
      unsubmitted.current = false;
      touched.current = new Set(stored?.kept);
      if (stored?.savedAt) {
        setStatus({ savedAt: stored.savedAt });
        setRecovered(true);
      } else if (stored && !same(values, startValues)) {
        for (const key of Object.keys(values) as Field[]) {
          if (values[key] !== startValues[key]) touched.current.add(key);
        }
        legacy.current = true;
        setRecovered(true);
        if (!readFailed.current) void write(values);
      } else if (stored && !readFailed.current) {
        removeLegacyDraft(scheduleId); // it held nothing the job does not have
      }
      setReady(true);
      return values;
    },
    [scheduleId, write],
  );

  /** Removes the draft and returns the job's starting values for the form. */
  const discard = useCallback((): ReportDraft => {
    clearTimeout(timer.current);
    latest.current = start.current;
    setRecovered(false);
    if (technicianId) unmarkPhotos(technicianId, scheduleId);
    void remove();
    return start.current;
  }, [remove, technicianId, scheduleId]);

  /** The server has the report: nothing is kept, and nothing is saved again. */
  const finish = useCallback(() => {
    clearTimeout(timer.current);
    active.current = false;
    removeLegacyDraft(scheduleId);
    if (technicianId) unmarkPhotos(technicianId, scheduleId);
    return remove();
  }, [scheduleId, technicianId, remove]);

  /** What is on the screen is being submitted. */
  const submitted = useCallback(() => {
    unsubmitted.current = false;
  }, []);

  /** A change that reaches the fields only later, as a photo does once it is shrunk, counts from now. */
  const touch = useCallback(() => {
    if (!active.current || unsubmitted.current) return;
    unsubmitted.current = true;
    if (technicianId) void markChanged(technicianId, scheduleId).catch(() => {});
  }, [technicianId, scheduleId]);

  /** Something was typed that is in no submitted report. */
  const hasUnsubmitted = useCallback(() => unsubmitted.current, []);

  return { status, recovered, load, begin, discard, finish, retry, startOver, submitted, touch, hasUnsubmitted };
}
