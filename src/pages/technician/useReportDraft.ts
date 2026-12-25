import { useCallback, useEffect, useRef, useState } from 'react';
import { technicianApi } from '@/services/technicianApi';
import {
  ReportDraft,
  deleteDraft,
  draftFailureReason,
  loadDraft,
  readLegacyDraft,
  registerOpenDraft,
  removeLegacyDraft,
  saveDraft,
} from '@/utils/reportDraftStore';

const SAVE_DELAY_MS = 400;

export type DraftStatus = { savedAt: number } | { failed: string } | null;

export interface StoredReportDraft {
  draft: ReportDraft;
  /** null for a draft of the earlier version, which still has to be saved. */
  savedAt: number | null;
}

const same = (a: ReportDraft, b: ReportDraft) =>
  (Object.keys(a) as (keyof ReportDraft)[]).every((key) => a[key] === b[key]);

/** The job's starting values with the draft on top. An empty value never hides a starting value. */
function withDraft(start: ReportDraft, draft: ReportDraft): ReportDraft {
  const filled = Object.entries(draft).filter(([, value]) => typeof value === 'boolean' || Boolean(value));
  return { ...start, ...Object.fromEntries(filled) };
}

/**
 * Keeps the report form's `fields` on the phone. The form calls `load`, then `begin` with the job's starting
 * values, and sets the fields `begin` returns. From then on every change is saved. A job that was only opened
 * is not saved.
 */
export function useReportDraft(scheduleId: string, fields: ReportDraft) {
  const [technicianId] = useState(() => technicianApi.getStoredTech()?.id ?? null);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<DraftStatus>(null);
  const [recovered, setRecovered] = useState(false);

  const latest = useRef(fields);
  const start = useRef(fields);
  /** What is already saved, or need not be. null: the last save failed. */
  const handled = useRef<ReportDraft | null>(fields);
  const active = useRef(false);
  const readFailed = useRef(false);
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
        ? saveDraft(technicianId, scheduleId, draft)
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
    removeLegacyDraft(scheduleId);
    setStatus(null);
    if (!technicianId) return Promise.resolve();
    return deleteDraft(technicianId, scheduleId).catch((error: unknown) => {
      setStatus({ failed: draftFailureReason(error) });
    });
  }, [technicianId, scheduleId]);

  /** Saves now what is waiting. */
  const flush = useCallback((): Promise<void> => {
    clearTimeout(timer.current);
    const draft = latest.current;
    if (!active.current || (handled.current && same(draft, handled.current))) return Promise.resolve();
    if (!same(draft, start.current)) return write(draft);
    // Back to the starting values. A draft that could not be read is left alone.
    return readFailed.current ? Promise.resolve() : remove();
  }, [write, remove]);

  useEffect(() => {
    latest.current = fields;
    clearTimeout(timer.current);
    if (!ready || !active.current || (handled.current && same(fields, handled.current))) return;
    timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
  }, [fields, ready, flush]);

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

  /** This technician's draft of this job. The earlier version's draft only once the server has opened the job. */
  const load = useCallback(
    async (serverOpened: boolean): Promise<StoredReportDraft | null> => {
      if (!technicianId) return null;
      readFailed.current = false;
      try {
        const own = await loadDraft(technicianId, scheduleId);
        if (own) return own;
      } catch (error) {
        readFailed.current = true;
        setStatus({ failed: draftFailureReason(error) });
      }
      const old = serverOpened ? readLegacyDraft(scheduleId) : null;
      return old ? { draft: old, savedAt: null } : null;
    },
    [technicianId, scheduleId],
  );

  const begin = useCallback(
    (startValues: ReportDraft, stored: StoredReportDraft | null): ReportDraft => {
      const values = stored ? withDraft(startValues, stored.draft) : startValues;
      start.current = startValues;
      latest.current = values;
      handled.current = values;
      active.current = true;
      if (stored?.savedAt) {
        setStatus({ savedAt: stored.savedAt });
        setRecovered(true);
      } else if (stored && !same(values, startValues)) {
        legacy.current = true;
        setRecovered(true);
        void write(values);
      } else if (stored) {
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
    void remove();
    return start.current;
  }, [remove]);

  /** The server has the report: nothing is kept, and nothing is saved again. */
  const finish = useCallback(() => {
    clearTimeout(timer.current);
    active.current = false;
    return remove();
  }, [remove]);

  return { status, recovered, load, begin, discard, finish };
}
