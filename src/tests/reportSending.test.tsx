import { describe, it, expect, vi, beforeEach, afterEach, MockInstance } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { IDBObjectStore } from 'fake-indexeddb';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { technicianApi, TechFieldReportPayload, TechJob, TechUser } from '@/services/technicianApi';
import { healthApi } from '@/services/api/health';
import { ApiClient, ApiError, apiClient } from '@/services/api/client';
import { countUnsentDrafts, loadDraft, saveDraft, ReportDraft } from '@/utils/reportDraftStore';
import { listWaitingReports, queueReport, sendReport } from '@/utils/reportOutbox';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const techA: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const techB: TechUser = { ...techA, id: 'tech-B', technicianCode: 'TECH-0002', name: 'Bina' };
const signIn = (tech: TechUser) => technicianApi.setSession(`token-${tech.id}`, tech);

const job: TechJob = {
  id: 'sched-101',
  schedule_number: 'SCH-1',
  status: 'SCHEDULED',
  scheduled_date: '2026-11-15',
  start_time: '10:00',
  end_time: '11:30',
  customers: { id: 'c', name: 'Apex Towers', phone: '1' },
  ac_assets: { id: 'a', brand: 'Daikin', model_number: 'F', room_location: 'Room' },
};

const payload = (over: Partial<TechFieldReportPayload> = {}): TechFieldReportPayload => ({
  scheduleId: 'sched-101', manualReportNumber: 'REP-7', reportedVisitDate: '2026-11-15', startTime: '10:00',
  endTime: '11:30', serviceExecutionType: 'DRY_SERVICE', primaryOutcome: 'COMPLETED', technicianRemarks: 'Fine',
  customerRepresentative: 'Meera', customerAcknowledgement: 'ok', assets: [], items: [], ...over,
});

const onServer = (reportNumber: string, status = 'SUBMITTED') => ({
  schedule: job, existingReport: { id: 'r1', report_number: reportNumber, status },
});
const notOnServer = { schedule: job, existingReport: null, suggestedReportNumber: 'REP-1' };

const noNetwork = () => new ApiError(0, 'NETWORK_ERROR', 'Failed to fetch');
const timedOut = () => new ApiError(0, 'NETWORK_ERROR', 'Request timed out after 60000ms');

let getJob: MockInstance<typeof technicianApi.getJobDetail>;
let post: MockInstance<typeof technicianApi.submitFieldReport>;

const queue = (over: Partial<TechFieldReportPayload> = {}) =>
  queueReport('tech-A', payload(over), 'Apex Towers');
const send = (manual = false) => sendReport('tech-A', 'sched-101', { manual });
const waiting = async (tech = 'tech-A') => (await listWaitingReports(tech))[0] ?? null;

beforeEach(async () => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  signIn(techA);
  getJob = vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue(notOnServer);
  post = vi.spyOn(technicianApi, 'submitFieldReport').mockResolvedValue({ id: 'r1', reportNumber: 'REP-7' });
});

describe('sending a queued report', () => {
  it('network failure, then success: it is sent once and only then removed', async () => {
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-7' });
    await queue();
    getJob.mockRejectedValueOnce(noNetwork());

    expect((await send()).kind).toBe('kept');
    expect(post).not.toHaveBeenCalled();
    expect((await waiting())!.state).toBe('waiting');
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();

    expect((await send()).kind).toBe('sent');
    expect(post).toHaveBeenCalledTimes(1);
    expect(await waiting()).toBeNull();
    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
  });

  it('timeout, and the server has the report: counted as sent, not sent again', async () => {
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-7' });
    await queue();
    post.mockRejectedValueOnce(timedOut());
    expect((await send()).kind).toBe('kept');
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();

    getJob.mockResolvedValue(onServer('REP-7'));
    expect((await send()).kind).toBe('sent');
    expect(post).toHaveBeenCalledTimes(1);
    expect(await waiting()).toBeNull();
    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
  });

  it('timeout, and the server has another number: stops and says to call the office', async () => {
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-7' });
    await queue();
    post.mockRejectedValueOnce(timedOut());
    await send();
    getJob.mockResolvedValue(onServer('REP-9'));

    await send();
    await send();
    expect(post).toHaveBeenCalledTimes(1);
    const report = (await waiting())!;
    expect(report.state).toBe('conflict');
    expect(report.reason).toContain('REP-9');
    expect(report.reason).toContain('Call the office');
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();
  });

  it('a report the server is still saving is waited for', async () => {
    await queue();
    getJob.mockResolvedValue(onServer('REP-7', 'DRAFT'));
    await send();
    expect((await waiting())!.state).toBe('waiting');
    expect(post).not.toHaveBeenCalled();
  });

  it('changed after a timeout, and the server has the earlier copy: not counted as sent', async () => {
    await queue();
    post.mockRejectedValueOnce(timedOut());
    await send();
    await queue({ technicianRemarks: 'Gas added later' });
    getJob.mockResolvedValue(onServer('REP-7'));

    await send(true);
    expect((await waiting())!.state).toBe('conflict');
    expect((await waiting())!.reason).toContain('later changes were not sent');
  });

  it('replaced while it was being sent: the newer one is not thrown away', async () => {
    await queue();
    post.mockImplementationOnce(async () => {
      await queue({ technicianRemarks: 'newer' });
      return { id: 'r1', reportNumber: 'REP-7' };
    });

    await send();
    expect((await waiting())!.state).toBe('conflict');
    expect((await waiting())!.payload.technicianRemarks).toBe('newer');
  });

  it('a refusal keeps its reason and is not retried by itself', async () => {
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-7' });
    await queue();
    post.mockRejectedValue(new ApiError(400, 'BAD_REQUEST', 'Service date cannot be in the future.'));

    await send();
    await send();
    expect(post).toHaveBeenCalledTimes(1);
    expect(await waiting()).toMatchObject({ state: 'refused', reason: 'Service date cannot be in the future.' });
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();

    await send(true); // "Send now" is the technician's own choice
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('a report too large for the server is refused in plain words', async () => {
    await queue();
    post.mockRejectedValueOnce(new ApiError(413, 'X', 'request entity too large'));
    await send();
    expect(await waiting()).toMatchObject({ state: 'refused' });
    expect((await waiting())!.reason).toContain('too large');
    expect((await waiting())!.reason).toContain('photo');
  });

  it('"already recorded" for our own earlier attempt counts as sent', async () => {
    await queue();
    getJob.mockResolvedValueOnce(notOnServer).mockResolvedValue(onServer('REP-7'));
    post.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'already been recorded'));

    expect((await send()).kind).toBe('sent');
    expect(await waiting()).toBeNull();
  });

  it.each([408, 429, 500, 503])('%i is tried again later, after checking the server first', async (status) => {
    await queue();
    post.mockRejectedValueOnce(new ApiError(status, 'X', 'x'));
    await send();
    expect((await waiting())!.state).toBe('waiting');

    expect((await send()).kind).toBe('sent');
    expect(getJob).toHaveBeenCalledTimes(2);
  });

  it('401 stops the automatic tries until the technician signs in again', async () => {
    await queue();
    getJob.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'Invalid or expired technician session.'));
    await send();
    await send();
    expect(getJob).toHaveBeenCalledTimes(1);
    expect((await waiting())!.state).toBe('signedOut');
  });

  it('is never sent under another technician\'s sign-in', async () => {
    await queue();
    signIn(techB);
    await send(true);
    expect(getJob).not.toHaveBeenCalled();
    expect(await listWaitingReports('tech-B')).toEqual([]);

    // The sign-in changes while the server is being asked.
    signIn(techA);
    getJob.mockImplementationOnce(async () => {
      signIn(techB);
      return notOnServer;
    });
    await send();
    expect(post).not.toHaveBeenCalled();
    expect((await waiting())!.state).toBe('waiting');
  });

  const twoTabs = async () => {
    await queue();
    let answer!: () => void;
    post.mockImplementation(
      () => new Promise((resolve) => { answer = () => resolve({ id: 'r1', reportNumber: 'REP-7' }); }),
    );
    const first = send(true);
    const second = send(true);
    for (let i = 0; i < 100 && post.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 150));
    answer();
    const kinds = (await Promise.all([first, second])).map((r) => r.kind).sort();
    expect(post).toHaveBeenCalledTimes(1);
    expect(kinds).toEqual(['busy', 'sent']);
  };

  it('two open tabs send once (no Web Locks)', async () => {
    await twoTabs();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('pys_send_'))).toEqual([]);
  });

  it('two open tabs send once (Web Locks)', async () => {
    const held = new Set<string>();
    const request = vi.fn(async (name: string, _o: unknown, run: (lock: unknown) => Promise<unknown>) => {
      if (held.has(name)) return run(null);
      held.add(name);
      try {
        return await run({ name });
      } finally {
        held.delete(name);
      }
    });
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    try {
      await twoTabs();
      expect(request).toHaveBeenCalled();
    } finally {
      delete (navigator as { locks?: unknown }).locks;
    }
  });

  it('is kept in the open page when the phone cannot store it, and says so', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await queue();
    expect((await waiting())!.onlyInMemory).toBe(true);
    expect((await send()).kind).toBe('sent');
    expect(await waiting()).toBeNull();
  });

  it('a waiting store that cannot be read is never taken as "nothing left to send"', async () => {
    await queue();
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new DOMException('broken', 'UnknownError');
    });
    await expect(send()).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('if the app dies while cleaning up, the next run finishes the job', async () => {
    await saveDraft('tech-A', 'sched-101', { diagnosisFindings: 'Dirty coil' });
    await queue();
    const real = IDBObjectStore.prototype.delete;
    const broken = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name === 'drafts') throw new DOMException('broken', 'UnknownError');
      return real.call(this, key);
    });
    await send();
    broken.mockRestore();
    // The draft could not be removed, so the record that names its number stays.
    expect(await waiting()).not.toBeNull();

    getJob.mockResolvedValue(onServer('REP-7'));
    expect((await send()).kind).toBe('sent');
    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('counts as unsent when signing out, also after its draft has expired', async () => {
    await queue();
    expect(await countUnsentDrafts('tech-A')).toBe(1);
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-7' });
    expect(await countUnsentDrafts('tech-A')).toBe(1);
  });
});

describe('the connection', () => {
  it('reports when the server does not answer, and when it does again', async () => {
    const realFetch = globalThis.fetch;
    const client = new ApiClient('http://localhost:5000');
    const seen: boolean[] = [];
    client.onReachabilityChange((ok) => seen.push(ok));
    try {
      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      await client.post('/x').catch(() => {});
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 400 }));
      await client.post('/x').catch(() => {});
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen).toEqual([false, true]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

let container: HTMLDivElement;
let root: Root | null = null;
const flush = (ms = 30) => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
});
const mount = async (ui: ReactNode) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(ui));
  await flush();
  for (let i = 0; i < 100 && container.textContent?.includes('Loading appointment'); i++) await flush();
};
const unmount = async () => {
  if (!root) return;
  act(() => root!.unmount());
  root = null;
  container.remove();
  await flush();
};
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

const buttonNamed = (text: string) =>
  Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().includes(text));
const click = async (text: string) => {
  const button = buttonNamed(text);
  expect(button, `button "${text}"`).toBeDefined();
  act(() => button!.click());
  await flush();
  await flush();
};
const submitForm = async () => {
  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  // Sending waits a moment for other tabs before it asks the server.
  await flush(200);
};
const complete: ReportDraft = {
  reportNumber: 'REP-7', customerRep: 'Meera', diagnosisFindings: 'Dirty coil', workPerformed: 'Jet washed',
  technicianRemarks: 'Cooling OK',
};
const onSuccess = vi.fn();
const openForm = async () => {
  onSuccess.mockReset();
  await mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={onSuccess} />);
};

describe('the report form', () => {
  it('keeps a report that could not be sent as "Waiting to send"', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    post.mockRejectedValue(noNetwork());
    await submitForm();

    expect(container.textContent).toContain('Waiting to send');
    expect(container.textContent).not.toContain('closed');
    expect(onSuccess).not.toHaveBeenCalled();
    expect((await waiting())!.payload.manualReportNumber).toBe('REP-7');
  });

  it('closes after a timeout once the server is seen to have the report', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    post.mockRejectedValueOnce(timedOut());
    await submitForm();
    getJob.mockResolvedValue(onServer('REP-7'));
    await submitForm();

    expect(post).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalled();
    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
  });

  it('keeps what was typed when the office has another report for this job, until the technician removes it', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    getJob.mockResolvedValue(onServer('REP-9'));
    await openForm();

    expect(container.textContent).toContain('Call the office');
    expect(container.textContent).toContain('REP-9');
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();

    await click('Remove my copy from this phone');
    await click('Yes, remove');
    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
    expect(container.textContent).not.toContain('Call the office');
  });

  it('"Discard Draft" also gives up the report waiting to send', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    post.mockRejectedValue(noNetwork());
    await submitForm();
    await click('Discard Draft');
    await click('Yes, discard');

    expect(await waiting()).toBeNull();
    expect(container.textContent).not.toContain('Waiting to send');
  });

  it('removes a draft whose number the server has', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    getJob.mockResolvedValue(onServer('REP-7'));
    await openForm();
    await flush();

    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
    expect(container.textContent).not.toContain('Call the office');
  });
});

describe('the technician area', () => {
  const openPortal = async () => {
    vi.spyOn(technicianApi, 'getProfile').mockResolvedValue({
      ...techA, metrics: { assignedToday: 0, completedToday: 0, pendingToday: 0 },
    });
    vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await flush();
    await flush();
  };

  it('sends what is waiting when the app is opened, and says so', async () => {
    await queue();
    await openPortal();

    expect(post).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Report REP-7 was sent');
  });

  it('shows a waiting report with "Send now", and tries again when the connection returns', async () => {
    await queue();
    getJob.mockRejectedValue(noNetwork());
    await openPortal();
    expect(container.textContent).toContain('Report REP-7');
    expect(container.textContent).toContain('Waiting to send');
    expect(buttonNamed('Send now')!.style.minHeight).toBe('44px');

    getJob.mockResolvedValue(notOnServer);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await flush(200);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('"Send now" sends', async () => {
    await queue();
    getJob.mockRejectedValueOnce(noNetwork());
    await openPortal();
    await click('Send now');
    await flush(200);
    expect(post).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('was sent');
  });

  it('shows a refusal with its reason and lets the technician remove it, after asking', async () => {
    await queue();
    post.mockRejectedValue(new ApiError(400, 'BAD_REQUEST', 'Service date cannot be in the future.'));
    await openPortal();
    expect(container.textContent).toContain('Service date cannot be in the future.');

    await click('Remove from this phone');
    expect(await waiting()).not.toBeNull();
    await click('Yes, remove');
    expect(await waiting()).toBeNull();
  });

  it('keeps the sign-in when the app is opened with no internet', async () => {
    vi.spyOn(technicianApi, 'getProfile').mockRejectedValue(noNetwork());
    vi.spyOn(technicianApi, 'getJobs').mockRejectedValue(noNetwork());
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await flush();

    expect(technicianApi.getToken()).not.toBeNull();
  });

  it('says "Sending" while the report is on its way, not "Waiting to send"', async () => {
    await queue();
    let answer!: (value: { id: string; reportNumber: string }) => void;
    post.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await openPortal();
    await flush(200);

    expect(container.textContent).toContain('Sending now');
    expect(container.textContent).not.toContain('Waiting to send');
    expect(buttonNamed('Sending…')!.disabled).toBe(true);
    await act(async () => answer({ id: 'r1', reportNumber: 'REP-7' }));
    await flush(200);
    expect(container.textContent).toContain('Report REP-7 was sent');
  });

  it('tries again 15 seconds after a send that got no answer, however long that send took', async () => {
    vi.spyOn(technicianApi, 'getProfile').mockResolvedValue({
      ...techA, metrics: { assignedToday: 0, completedToday: 0, pendingToday: 0 },
    });
    vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await queue();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const turn = async (ms: number) => act(async () => {
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(ms / 20);
    });
    let fail!: () => void;
    post.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = () => reject(timedOut()); }));
    try {
      // As the form does it: a send that hangs for a long time and then gives up.
      const first = sendReport('tech-A', 'sched-101', { manual: true });
      await turn(60000);
      await act(async () => {
        fail();
        await vi.advanceTimersByTimeAsync(50);
        await first;
      });
      await turn(14000);
      expect(post).toHaveBeenCalledTimes(1);
      await turn(3000);
      await turn(1000);
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the no-internet notice until the server answers', async () => {
    let report: (ok: boolean) => void = () => {};
    vi.spyOn(apiClient, 'onReachabilityChange').mockImplementation((listener) => {
      report = listener;
      return () => {};
    });
    vi.spyOn(healthApi, 'getHealth').mockRejectedValue(noNetwork());
    await openPortal();
    const NOTICE = 'No internet. Your work is saved on this phone.';
    expect(container.textContent).not.toContain(NOTICE);

    act(() => report(false));
    expect(container.textContent).toContain(NOTICE);
    // The browser saying "online" is not enough.
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await flush();
    expect(container.textContent).toContain(NOTICE);

    act(() => report(true));
    expect(container.textContent).not.toContain(NOTICE);
  });
});
