import { useCallback, useEffect, useRef, useState } from 'react';
import {
  WaitingReport,
  listWaitingReports,
  onOutboxChange,
  removeWaitingReport,
  resumeAfterSignIn,
  sendReport,
} from '@/utils/reportOutbox';
import { deleteDraft, removeLegacyDraft } from '@/utils/reportDraftStore';

/** Waits between tries while the app is open. The last one repeats. */
const RETRY_MS = [15000, 30000, 60000, 120000, 300000];

/**
 * Sends this technician's waiting reports: when the technician area opens, when the app is shown again, when the
 * connection returns, and after a growing wait. Nothing is sent while the app is closed.
 */
export function useReportSender(technicianId: string | null, connected: boolean) {
  const [reports, setReports] = useState<WaitingReport[]>([]);
  const [sent, setSent] = useState<string[]>([]);
  const [sending, setSending] = useState<string | null>(null);
  const running = useRef(false);
  const tries = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const run = useRef<() => Promise<void>>(async () => {});
  const wasConnected = useRef(connected);

  useEffect(() => {
    setReports([]);
    setSent([]);
    if (!technicianId) return;
    let stopped = false;

    const schedule = (all: WaitingReport[]) => {
      if (stopped || timer.current || !all.some((r) => r.state === 'waiting')) return;
      const wait = RETRY_MS[Math.min(tries.current, RETRY_MS.length - 1)];
      timer.current = setTimeout(() => {
        timer.current = undefined;
        tries.current += 1;
        void run.current();
      }, wait);
    };
    const refresh = async () => {
      const all = await listWaitingReports(technicianId);
      if (!stopped) setReports(all);
      return all;
    };
    run.current = async () => {
      if (stopped || running.current) return;
      running.current = true;
      clearTimeout(timer.current);
      timer.current = undefined;
      try {
        for (const report of await listWaitingReports(technicianId)) {
          if (stopped || report.state !== 'waiting') continue;
          const result = await sendReport(technicianId, report.scheduleId);
          if (result.kind === 'kept' && result.report.state === 'signedOut') break;
        }
      } catch {
        /* The phone could not be read. The next try reads it again. */
      } finally {
        running.current = false;
        schedule(await refresh());
      }
    };
    const now = () => {
      tries.current = 0;
      void run.current();
    };
    const shown = () => {
      if (document.visibilityState === 'visible') now();
    };
    const unsubscribe = onOutboxChange((event) => {
      if (event.type === 'sent') setSent((before) => [...before, event.reportNumber]);
      void refresh().then((all) => {
        if (!running.current) schedule(all);
      });
    });
    window.addEventListener('online', now);
    document.addEventListener('visibilitychange', shown);
    void resumeAfterSignIn(technicianId).then(now);

    return () => {
      stopped = true;
      running.current = false;
      clearTimeout(timer.current);
      timer.current = undefined;
      unsubscribe();
      window.removeEventListener('online', now);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [technicianId]);

  useEffect(() => {
    if (connected && !wasConnected.current) void run.current();
    wasConnected.current = connected;
  }, [connected]);

  const sendNow = useCallback(
    async (scheduleId: string) => {
      if (!technicianId) return;
      setSending(scheduleId);
      try {
        await sendReport(technicianId, scheduleId, { manual: true });
      } finally {
        setSending(null);
      }
    },
    [technicianId],
  );

  /** The technician gives the report up. */
  const remove = useCallback(
    async (scheduleId: string) => {
      if (!technicianId) return;
      await removeWaitingReport(technicianId, scheduleId);
      await deleteDraft(technicianId, scheduleId).catch(() => {});
      removeLegacyDraft(scheduleId);
    },
    [technicianId],
  );

  const dismissSent = useCallback(() => setSent([]), []);

  return { reports, sent, sending, sendNow, remove, dismissSent };
}
