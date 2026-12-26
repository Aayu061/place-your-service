import { describe, it, expect, vi, beforeEach, afterEach, MockInstance } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { IDBObjectStore } from 'fake-indexeddb';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { technicianApi, TechFieldReportPayload, TechJob, TechUser } from '@/services/technicianApi';
import { healthApi } from '@/services/api/health';
import { ApiClient, ApiError, apiClient } from '@/services/api/client';
import {
  countUnsentDrafts, deleteDraft, hasSaveFailed, loadDraft, saveDraft, ReportDraft,
} from '@/utils/reportDraftStore';
import { listWaitingReports, queueReport, removeWaitingReport, sendReport } from '@/utils/reportOutbox';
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

/** The report as the server returns it: by default the same as what `payload()` sends. */
const onServer = (reportNumber: string, status = 'SUBMITTED', over: Record<string, unknown> = {}) => ({
  schedule: job,
  existingReport: {
    id: 'r1', report_number: reportNumber, status, primary_outcome: 'COMPLETED', customer_representative: 'Meera',
    created_at: new Date().toISOString(), assets: [], ...over,
  },
});
/** The same for what the form sends from the `complete` draft. */
const formReportOnServer = (reportNumber: string, over: Record<string, unknown> = {}) =>
  onServer(reportNumber, 'SUBMITTED', {
    assets: [{ asset_id: 'a', diagnosis_findings: 'Dirty coil', work_performed: 'Jet washed' }], ...over,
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

  it('ignores a lease that ends later than any lease can', async () => {
    await queue();
    localStorage.setItem('pys_send_tech-A|sched-101', JSON.stringify({ owner: 'x', until: Date.now() + 60 * 60 * 1000 }));
    expect((await send()).kind).toBe('sent');
  });

  it('a refused check leaves what is known about an unanswered post', async () => {
    await queue();
    post.mockRejectedValueOnce(timedOut());
    await send();
    await queue({ technicianRemarks: 'changed' });
    getJob.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'Job assignment not found.'));
    await send();
    expect(await waiting()).toMatchObject({ state: 'refused', unsure: true, edited: true });
  });

  it('shows the first thing the server found wrong', async () => {
    await queue();
    post.mockRejectedValueOnce(new ApiError(422, 'VALIDATION_ERROR', 'Request validation failed', [
      { field: 'customerRepresentative', message: 'Customer representative name is required' },
    ]));
    await send();
    expect((await waiting())!.reason).toBe('Customer representative name is required');
  });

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

describe('changed or given up while a try runs', () => {
  const newer = { technicianRemarks: 'Gas added later' };

  it('corrected during the check: the correction is kept when the check fails', async () => {
    await queue();
    getJob.mockImplementationOnce(async () => {
      await queue(newer);
      throw noNetwork();
    });
    await send();
    expect((await waiting())!.payload.technicianRemarks).toBe('Gas added later');
    expect((await waiting())!.state).toBe('waiting');

    await send();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0].technicianRemarks).toBe('Gas added later');
  });

  it('given up during the check: it does not come back', async () => {
    await queue();
    getJob.mockImplementationOnce(async () => {
      await removeWaitingReport('tech-A', 'sched-101');
      throw noNetwork();
    });
    expect((await send()).kind).toBe('none');
    expect(await waiting()).toBeNull();
    await send();
    expect(post).not.toHaveBeenCalled();
  });

  it('given up during the post: it does not come back', async () => {
    await queue();
    post.mockImplementationOnce(async () => {
      await removeWaitingReport('tech-A', 'sched-101');
      throw timedOut();
    });
    expect((await send()).kind).toBe('none');
    expect(await waiting()).toBeNull();
    await send();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('corrected during the post: the correction is kept and marked as changed', async () => {
    await queue();
    post.mockImplementationOnce(async () => {
      await queue(newer);
      throw timedOut();
    });
    await send();
    expect((await waiting())!.payload.technicianRemarks).toBe('Gas added later');
    expect(await waiting()).toMatchObject({ state: 'waiting', unsure: true, edited: true });
  });

  it('a refusal of the old copy leaves the correction waiting to be sent', async () => {
    await queue();
    post.mockImplementationOnce(async () => {
      await queue(newer);
      throw new ApiError(400, 'BAD_REQUEST', 'No.');
    });
    await send();
    expect((await waiting())!.payload.technicianRemarks).toBe('Gas added later');
    expect((await waiting())!.state).toBe('waiting');
  });
});

describe('the same number is not enough', () => {
  const NOT_SAME = 'The office already has a report with this number, but it is not the same as yours. Call the office.';
  const asset = { assetId: 'a', diagnosisFindings: 'Dirty coil', workPerformed: 'Jet washed' };
  const theirAsset = { asset_id: 'a', diagnosis_findings: 'Dirty coil', work_performed: 'Jet washed' };

  it.each([
    ['outcome', { primary_outcome: 'PENDING_PARTS', assets: [theirAsset] }],
    ['customer', { customer_representative: 'Someone else', assets: [theirAsset] }],
    ['findings', { assets: [{ ...theirAsset, diagnosis_findings: 'Gas leak' }] }],
    ['work', { assets: [{ ...theirAsset, work_performed: 'Office entry' }] }],
    ['asset rows', { assets: [] }],
  ])('another %s is a conflict, and the draft stays', async (_what, over) => {
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-7' });
    await queue({ assets: [asset] });
    getJob.mockResolvedValue(onServer('REP-7', 'SUBMITTED', over));

    await send();
    expect(await waiting()).toMatchObject({ state: 'conflict', reason: NOT_SAME });
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('what the server stores for the same report counts as sent', async () => {
    await queue({ assets: [asset] });
    getJob.mockResolvedValue(onServer('REP-7', 'SUBMITTED', { assets: [theirAsset] }));
    expect((await send()).kind).toBe('sent');
  });

  it('a report half saved for over 10 minutes says to call the office', async () => {
    await queue();
    getJob.mockResolvedValue(
      onServer('REP-7', 'DRAFT', { created_at: new Date(Date.now() - 11 * 60 * 1000).toISOString() }),
    );
    await send();
    expect((await waiting())!.reason).toContain('Call the office');
    expect((await waiting())!.state).toBe('waiting');
  });

  it('the form keeps a draft with the same number and other findings', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    getJob.mockResolvedValue(formReportOnServer('REP-7', {
      assets: [{ asset_id: 'a', diagnosis_findings: 'Office entry', work_performed: 'Jet washed' }],
    }));
    await openForm();

    expect(container.textContent).toContain(NOT_SAME);
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();
  });
});

describe('who is signed in', () => {
  it('another sign-in while the form is open: nothing is stored or sent under it', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    signIn(techB);
    await submitForm();

    expect(post).not.toHaveBeenCalled();
    expect(await listWaitingReports('tech-B')).toEqual([]);
    expect(await listWaitingReports('tech-A')).toEqual([]);
    expect(container.textContent).toContain('Someone else is signed in');
  });
});

describe('the connection', () => {
  it('counts an answer whose body never ends as no answer', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (_url, init: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init.signal!.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const client = new ApiClient('http://localhost:5000');
      await expect(client.post('/x', {}, { timeoutMs: 50 })).rejects.toMatchObject({ statusCode: 0 });
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 2000);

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
    getJob.mockResolvedValue(formReportOnServer('REP-7'));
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

  it('"Send now" works also when the job could not be loaded', async () => {
    await queue();
    getJob.mockRejectedValueOnce(noNetwork());
    await openForm();
    await click('Send now');
    await flush(200);

    expect(post).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalled();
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

  it('removes a draft that the server has, number and content', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    getJob.mockResolvedValue(formReportOnServer('REP-7'));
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
    // The card comes after the first try, which takes a lock with a random wait: longer on a busy PC.
    for (let i = 0; i < 100 && !container.textContent?.includes('Waiting to send'); i++) await flush();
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

  it('the server answering again does not post at once what failed at the post', async () => {
    let report: (ok: boolean) => void = () => {};
    vi.spyOn(apiClient, 'onReachabilityChange').mockImplementation((listener) => {
      report = listener;
      return () => {};
    });
    post.mockRejectedValue(timedOut());
    await openPortal();
    await queue();
    // The clock is ours before the first wait is started.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const turn = async (ms: number) => act(async () => {
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(ms / 20);
    });
    const back = async () => {
      act(() => report(false));
      act(() => report(true));
      await turn(1000);
    };
    try {
      await act(async () => { window.dispatchEvent(new Event('online')); });
      await turn(1000);
      expect(post).toHaveBeenCalledTimes(1);
      await back();
      expect(post).toHaveBeenCalledTimes(1);
      // The wait grows: 15, then 30 seconds, whatever the health check says.
      await turn(16000);
      await back();
      expect(post).toHaveBeenCalledTimes(2);
      await turn(15000);
      await back();
      expect(post).toHaveBeenCalledTimes(2);
      await turn(20000);
      expect(post).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an answer cut off half-way does not sign the technician out', async () => {
    vi.spyOn(technicianApi, 'getProfile').mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));
    vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await flush();

    expect(technicianApi.getToken()).not.toBeNull();
  });

  const alerts = () => container.querySelectorAll('[role="alert"]');
  const times = (text: string) => container.textContent!.split(text).length - 1;

  it('shows the open job\'s problem once, in the form, with its buttons', async () => {
    await queue();
    post.mockRejectedValue(new ApiError(400, 'BAD_REQUEST', 'Service date cannot be in the future.'));
    await openPortal();
    expect(times('Service date cannot be in the future.')).toBe(1);

    await click('Open job');
    await flush(200);
    expect(times('Service date cannot be in the future.')).toBe(1);
    expect(alerts()).toHaveLength(1);
    expect(buttonNamed('Send now')).toBeDefined();
    expect(buttonNamed('Remove from this phone')).toBeDefined();
  });

  it('has the "was sent" announcement in place before it has anything to say', async () => {
    await openPortal();
    const region = Array.from(container.querySelectorAll('[role="status"]')).find(
      (e) => e.getAttribute('data-live') === 'sent',
    );
    expect(region).toBeDefined();
    expect(region!.textContent).toBe('');

    await act(async () => { await queue(); await send(); });
    await flush(200);
    expect(region!.textContent).toContain('Report REP-7 was sent');
  });

  it('does not say the work is saved when it is not', async () => {
    let report: (ok: boolean) => void = () => {};
    vi.spyOn(apiClient, 'onReachabilityChange').mockImplementation((listener) => {
      report = listener;
      return () => {};
    });
    await openPortal();
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await act(async () => { await saveDraft('tech-A', 'sched-101', { reportNumber: 'x' }).catch(() => {}); });
    act(() => report(false));

    expect(container.textContent).toContain('No internet.');
    expect(container.textContent).not.toContain('Your work is saved on this phone');
    full.mockRestore();
    await act(async () => { await saveDraft('tech-A', 'sched-101', { reportNumber: 'x' }); });
    expect(container.textContent).toContain('Your work is saved on this phone');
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

const openArea = async () => {
  vi.spyOn(technicianApi, 'getProfile').mockResolvedValue({
    ...techA, metrics: { assignedToday: 0, completedToday: 0, pendingToday: 0 },
  });
  vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
  await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
  await flush(200);
};
/** The technician types another report number. */
const edit = async (value = 'REP-8', from = 'REP-7') => {
  const input = Array.from(container.querySelectorAll('input')).find((i) => i.value === from)!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
};
/** The form is open with a report that was submitted and got no answer. */
const openWaitingForm = async () => {
  await saveDraft('tech-A', 'sched-101', complete);
  await openForm();
  post.mockRejectedValueOnce(noNetwork());
  await submitForm();
  expect((await waiting())!.state).toBe('waiting');
};
const CHANGED = 'You changed this report.';
const draftNumber = async () => (await loadDraft('tech-A', 'sched-101'))?.draft.reportNumber;

describe('edited after Submit: nothing is sent or deleted by itself', () => {
  it('change with the form open', async () => {
    await openWaitingForm();
    await edit();

    expect((await waiting())!.state).toBe('changed');
    expect(container.textContent).toContain(CHANGED);
    expect(buttonNamed('Send now')).toBeUndefined();
    expect((await send()).kind).toBe('kept');
    await flush(500);
    expect(post).toHaveBeenCalledTimes(1);
    await flush(500);
    expect(await draftNumber()).toBe('REP-8');
  });

  it('change, then the app is closed and opened again', async () => {
    await openWaitingForm();
    await edit();
    await unmount();
    await openArea();

    expect(post).toHaveBeenCalledTimes(1);
    await flush(500);
    expect(await draftNumber()).toBe('REP-8');
    expect(container.textContent).toContain(CHANGED + ' Open the job and press Send report to send it.');
    expect(buttonNamed('Open job')).toBeDefined();
    expect(buttonNamed('Send now')).toBeUndefined();
    expect(buttonNamed('Remove from this phone')).toBeUndefined();
  });

  it('change while the server is being asked: no post', async () => {
    await openWaitingForm();
    let answer!: () => void;
    getJob.mockReturnValueOnce(new Promise((resolve) => { answer = () => resolve(notOnServer); }));
    const trying = send();
    await flush(200);
    await edit();
    await act(async () => { answer(); await trying; });

    expect(post).toHaveBeenCalledTimes(1);
    expect((await waiting())!.state).toBe('changed');
    await flush(500);
    expect(await draftNumber()).toBe('REP-8');
  });

  it('change while the post is on its way: the draft stays, with "earlier copy"', async () => {
    await openWaitingForm();
    let answer!: () => void;
    post.mockReturnValueOnce(new Promise((resolve) => { answer = () => resolve({ id: 'r1', reportNumber: 'REP-7' }); }));
    let trying!: ReturnType<typeof send>;
    await act(async () => { trying = send(); });
    await flush(200);
    expect(post).toHaveBeenCalledTimes(2);
    await edit();
    await act(async () => { answer(); await trying; });
    await flush(500);

    expect((await waiting())!.state).toBe('conflict');
    expect((await waiting())!.reason).toContain('earlier copy');
    await flush(500);
    expect(await draftNumber()).toBe('REP-8');
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('change, and the old copy did reach the server: the draft stays, also the next time', async () => {
    await openWaitingForm();
    await edit();
    getJob.mockResolvedValue(formReportOnServer('REP-7'));
    for (let i = 0; i < 2; i++) await act(async () => { await send(true); });

    expect((await waiting())!.state).toBe('conflict');
    expect((await waiting())!.reason).toContain('earlier copy');
    await flush(500);
    expect(await draftNumber()).toBe('REP-8');
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('a half-saved copy on the server does not turn it back to "waiting"', async () => {
    await openWaitingForm();
    await edit();
    getJob.mockResolvedValue(onServer('REP-7', 'DRAFT'));
    await act(async () => { await send(true); });
    expect((await waiting())!.state).toBe('changed');
  });

  it('refused, then edited: the reason stays and the draft outlives a matching server report', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    post.mockRejectedValueOnce(new ApiError(400, 'BAD_REQUEST', 'Service date cannot be in the future.'));
    await submitForm();
    await edit();
    expect((await waiting())!.state).toBe('changed');
    expect(container.textContent).toContain('Service date cannot be in the future.');

    getJob.mockResolvedValue(formReportOnServer('REP-7'));
    await act(async () => { await send(true); });
    await flush(500);
    expect(await draftNumber()).toBe('REP-8');
  });

  it('signed out, then edited: a new sign-in does not send it', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    post.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', 'x'));
    await submitForm();
    await edit();
    expect((await waiting())!.state).toBe('changed');
  });

  it('the draft that holds an edit is written together with the mark', async () => {
    await queue();
    await saveDraft('tech-A', 'sched-101', { reportNumber: 'REP-8' }, { unsubmitted: true });
    expect((await waiting())!.state).toBe('changed');
  });

  it('Submit sends what was changed', async () => {
    await openWaitingForm();
    await edit();
    await submitForm();

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][0].manualReportNumber).toBe('REP-8');
    expect(await waiting()).toBeNull();
    expect(await loadDraft('tech-A', 'sched-101')).toBeNull();
  });

  it('opening without changing anything still sends by itself', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await queue();
    await openForm();
    await flush(500);
    expect((await waiting())!.state).toBe('waiting');
    await act(async () => { await send(); });
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalled();
  });
});

describe('smaller points', () => {
  it('the open job offers "Sign in again" after a 401', async () => {
    await queue();
    post.mockRejectedValue(new ApiError(401, 'UNAUTHORIZED', 'x'));
    await openArea();
    await click('Open job');
    await flush(200);
    await click('Sign in again');
    expect(technicianApi.getToken()).toBeNull();
  });

  const fail = async (id: string) => {
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await saveDraft('tech-A', id, { reportNumber: 'x' }).catch(() => {});
    full.mockRestore();
  };

  it('a removed draft no longer counts as not saved, others still do', async () => {
    await fail('sched-101');
    await fail('sched-102');
    await deleteDraft('tech-A', 'sched-101');
    expect(hasSaveFailed()).toBe(true);
    await deleteDraft('tech-A', 'sched-102');
    expect(hasSaveFailed()).toBe(false);
  });

  it('a sent report no longer counts as not saved', async () => {
    await queue();
    await fail('sched-101');
    await send();
    expect(hasSaveFailed()).toBe(false);
  });

  it('only says the office may have an earlier copy', async () => {
    await queue();
    post.mockRejectedValueOnce(timedOut());
    await send();
    await queue({ technicianRemarks: 'changed' });
    getJob.mockResolvedValue(onServer('REP-7'));
    await send(true);
    expect((await waiting())!.reason).toContain('The office may have an earlier copy of report REP-7.');
  });

  it.each([
    ['another number', onServer('REP-9'), 'REP-9'],
    ['other content', formReportOnServer('REP-7', { customer_representative: 'Someone' }), 'not the same as yours'],
  ])('removed in another window, and the server has %s: the form stays', async (_name, theirs, words) => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    getJob
      .mockImplementationOnce(async () => {
        await removeWaitingReport('tech-A', 'sched-101');
        return notOnServer;
      })
      .mockResolvedValue(theirs);
    await submitForm();

    expect(onSuccess).not.toHaveBeenCalled();
    expect(container.textContent).toContain(words);
    expect(await loadDraft('tech-A', 'sched-101')).not.toBeNull();
  });

  it('reads out only the status text, and "waiting" without interrupting', async () => {
    await openWaitingForm();
    const live = Array.from(container.querySelectorAll('[role="status"]')).find((e) =>
      e.textContent?.includes('Waiting to send'),
    )!;
    expect(live).toBeDefined();
    expect(live.querySelector('button')).toBeNull();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});

describe('after the report was sent or could not be', () => {
  it('discarded and typed again while the old one was posted: the new draft stays', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    let answer!: () => void;
    post.mockReturnValueOnce(new Promise((resolve) => { answer = () => resolve({ id: 'r1', reportNumber: 'REP-7' }); }));
    await submitForm();
    expect(post).toHaveBeenCalledTimes(1);
    await click('Discard Draft');
    await click('Yes, discard');
    await edit('REP-8', 'REP-1');
    await act(async () => answer());
    await flush(600);

    expect(onSuccess).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'The office already received the report you sent before. What you typed since was not sent. Call the office.',
    );
    expect(await draftNumber()).toBe('REP-8');
  });

  it.each([
    ['typed again', true],
    ['only discarded', false],
  ])('discarded, then the job is opened again while the old one is posted: %s', async (_name, typedAgain) => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    let answer!: () => void;
    post.mockReturnValueOnce(new Promise((resolve) => { answer = () => resolve({ id: 'r1', reportNumber: 'REP-7' }); }));
    await submitForm();
    await click('Discard Draft');
    await click('Yes, discard');
    if (typedAgain) await edit('REP-8', 'REP-1');
    await flush(600);
    await unmount();
    await openForm();
    await act(async () => answer());
    await flush(600);

    if (!typedAgain) {
      expect(onSuccess).toHaveBeenCalledTimes(1);
      return;
    }
    expect(onSuccess).not.toHaveBeenCalled();
    expect(container.textContent).toContain('The office already received the report you sent before.');
    expect(await draftNumber()).toBe('REP-8');
  });

  it('Submit on a job that did not load says why nothing is sent', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    getJob.mockRejectedValueOnce(noNetwork());
    await openForm();
    await submitForm();

    expect(container.textContent).toContain(
      'The job is not loaded, so this report cannot be sent yet. Go back and open the job again when there is internet.',
    );
    expect(post).not.toHaveBeenCalled();
    expect(await draftNumber()).toBe('REP-7');
  });

  it('a draft read again no longer counts as not saved', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const broken = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new DOMException('broken', 'UnknownError');
    });
    await openForm();
    expect(hasSaveFailed()).toBe(true);
    broken.mockRestore();
    await click('Try again');
    await flush(600);

    expect(hasSaveFailed()).toBe(false);
  });
});
