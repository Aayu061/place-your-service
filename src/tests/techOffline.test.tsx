import { describe, it, expect, vi, beforeEach, afterEach, MockInstance } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { TechnicianDashboard } from '@/pages/technician/TechnicianDashboard';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechJob, TechUser } from '@/services/technicianApi';
import { ApiError } from '@/services/api/client';
import { techStore } from '@/utils/reportDraftStore';
import { listWaitingReports, queueReport, sendReport } from '@/utils/reportOutbox';
import {
  clearSavedJobs, readJobDetail, readJobList, saveJobDetail, saveJobList,
} from '@/utils/savedJobs';
import { addDaysIstIso, getIstTodayIso } from '@/utils/date';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const techA: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const techB: TechUser = { ...techA, id: 'tech-B', technicianCode: 'TECH-0002', name: 'Bina' };
const signIn = (tech: TechUser) => technicianApi.setSession(`secret-token-${tech.id}`, tech);

const today = () => getIstTodayIso();
const jobOn = (date: string, over: Partial<TechJob> = {}): TechJob => ({
  id: 'sched-101', schedule_number: 'SCH-1', status: 'SCHEDULED', scheduled_date: date,
  start_time: '10:00:00', end_time: '11:30:00',
  customers: { id: 'c', name: 'Apex Towers', phone: '9000000001' },
  sites: { id: 's', site_name: 'Tower A', address: 'Sector 15', city: 'Navi Mumbai' },
  ac_assets: { id: 'a', brand: 'Daikin', model_number: 'F', room_location: 'Room' },
  ...over,
});
const detailOf = (job: TechJob) => ({ schedule: job, existingReport: null, suggestedReportNumber: 'REP-9', siteAssets: [] });
const noNetwork = () => new ApiError(0, 'NETWORK_ERROR', 'Failed to fetch');

let getJobs: MockInstance<typeof technicianApi.getJobs>;
let getJob: MockInstance<typeof technicianApi.getJobDetail>;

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
  await flush();
};
const unmount = async () => {
  if (!root) return;
  act(() => root!.unmount());
  root = null;
  container.remove();
  await flush();
};
const text = () => container.textContent ?? '';
const REP_NO = 'input[placeholder*="Auto-generated"]';
const openForm = async (tech = techA) => {
  signIn(tech);
  await mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);
};
const dashboard = async (tech = techA) => {
  signIn(tech);
  await mount(<TechnicianDashboard onStartReport={vi.fn()} />);
};
const everything = async () =>
  JSON.stringify([...(await techStore('jobs').list('tech-A')), ...(await techStore('jobs').list('tech-B'))]);

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  signIn(techA);
  getJobs = vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([jobOn(today())]);
  getJob = vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue(detailOf(jobOn(today())));
  vi.spyOn(technicianApi, 'getProfile').mockReturnValue(new Promise(() => {}));
});
afterEach(async () => {
  await unmount();
  vi.useRealTimers();
});

describe('A5: what is kept on the phone', () => {
  it('keeps only jobs dated today or tomorrow, and checks again when reading', async () => {
    const tomorrow = addDaysIstIso(today(), 1);
    await saveJobList('tech-A', today(), [jobOn(today())]);
    await saveJobList('tech-A', tomorrow, [jobOn(tomorrow, { id: 'sched-102' })]);
    await saveJobList('tech-A', addDaysIstIso(today(), -1), [jobOn(addDaysIstIso(today(), -1))]);
    await saveJobList('tech-A', addDaysIstIso(today(), 2), [jobOn(addDaysIstIso(today(), 2))]);
    expect((await techStore('jobs').list('tech-A')).length).toBe(2);
    await saveJobDetail('tech-A', detailOf(jobOn(today())));

    // The next day: yesterday's copy is never given out, tomorrow's is today's now.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    expect(await readJobDetail('tech-A', 'sched-101')).toBeNull();
    expect(await readJobList('tech-A', addDaysIstIso(today(), -1))).toBeNull();
    expect((await readJobList('tech-A', today()))?.jobs[0].id).toBe('sched-102');
  });

  it('keeps no token and no price', async () => {
    const priced = {
      ...jobOn(today()),
      price: 4999,
      amc_contracts: { total_amount: 12000 },
      customers: { id: 'c', name: 'Apex Towers', phone: '1', outstanding_amount: 800 },
    } as unknown as TechJob;
    await saveJobList('tech-A', today(), [priced]);
    await saveJobDetail('tech-A', {
      schedule: priced,
      existingReport: { id: 'r', report_number: 'REP-2', payment_amount: 1500, payment_reference: 'UTR1' },
      suggestedReportNumber: 'REP-9',
    });
    const all = await everything();
    for (const word of ['4999', '12000', '800', '1500', 'UTR1', 'secret-token', 'amount', 'price']) {
      expect(all).not.toContain(word);
    }
    expect(all).toContain('Apex Towers');
  });

  it('keeps nothing for someone who is not signed in any more', async () => {
    technicianApi.clearSession();
    await saveJobList('tech-A', today(), [jobOn(today())]);
    expect(await techStore('jobs').list('tech-A')).toEqual([]);
  });

  it('shows the saved jobs with the time when there is no internet', async () => {
    await dashboard();
    expect(text()).toContain('Apex Towers');
    expect(text()).not.toContain('Last updated');
    await unmount();

    getJobs.mockRejectedValue(noNetwork());
    await dashboard();
    expect(text()).toContain('Apex Towers');
    expect(text()).toContain('Sector 15');
    expect(text()).toMatch(/Last updated \d{1,2}:\d{2}/);
    expect(text()).not.toContain('Failed to');
  });

  it('a second technician sees nothing of the first one’s jobs', async () => {
    await dashboard();
    await saveJobDetail('tech-A', detailOf(jobOn(today())));
    await unmount();

    getJobs.mockRejectedValue(noNetwork());
    getJob.mockRejectedValue(noNetwork());
    await dashboard(techB);
    expect(text()).not.toContain('Apex Towers');
    await unmount();
    await openForm(techB);
    expect(text()).not.toContain('Apex Towers');
    expect(await readJobDetail('tech-B', 'sched-101')).toBeNull();
  });

  it('a refusal from the server does not show the saved copy', async () => {
    await dashboard();
    await unmount();
    getJobs.mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No access.'));
    await dashboard();
    expect(text()).not.toContain('Apex Towers');

    await unmount();
    await saveJobDetail('tech-A', detailOf(jobOn(today())));
    getJob.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'Job assignment not found.'));
    await openForm();
    expect(text()).toContain('Job assignment not found.');
    expect(await readJobDetail('tech-A', 'sched-101')).toBeNull();
  });

  it('sign-out clears the saved jobs', async () => {
    await saveJobList('tech-A', today(), [jobOn(today())]);
    await saveJobDetail('tech-A', detailOf(jobOn(today())));
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    const out = container.querySelector('button[title="Sign Out"]') as HTMLButtonElement;
    act(() => out.click());
    await flush(100);
    expect(await everything()).toBe('[]');
  });

  it('can be cleared for everyone but the one signing in', async () => {
    await saveJobList('tech-A', today(), [jobOn(today())]);
    signIn(techB);
    await saveJobList('tech-B', today(), [jobOn(today())]);
    await clearSavedJobs('tech-B');
    expect(await techStore('jobs').list('tech-A')).toEqual([]);
    expect((await techStore('jobs').list('tech-B')).length).toBe(1);
  });
});

describe('A5: the report form opens from the copy', () => {
  it('opens a job that was opened before, and keeps the report to send later', async () => {
    await openForm();
    await unmount();

    getJob.mockRejectedValue(noNetwork());
    await openForm();
    expect(text()).toContain('Apex Towers');
    expect(text()).toContain('Sector 15');
    expect(text()).toMatch(/Last updated \d{1,2}:\d{2}/);
    expect((container.querySelector(REP_NO) as HTMLInputElement).value).toBe('REP-9');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('opens a job that is only in the saved list', async () => {
    await saveJobList('tech-A', today(), [jobOn(today())]);
    getJob.mockRejectedValue(noNetwork());
    await openForm();
    expect(text()).toContain('Apex Towers');
    expect((container.querySelector(REP_NO) as HTMLInputElement).value).toBe('');
    expect(text()).toContain('Type the number from your paper slip');
  });

  it('does not wait a minute for a weak line', async () => {
    await saveJobDetail('tech-A', detailOf(jobOn(today())));
    getJob.mockReturnValue(new Promise(() => {}));
    signIn(techA);
    await mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);
    await flush(4500);
    expect(text()).toContain('Apex Towers');
  }, 15000);

  it('a job with a report already filed gives no empty form', async () => {
    getJob.mockResolvedValue({
      ...detailOf(jobOn(today())),
      existingReport: { id: 'r', report_number: 'REP-2', status: 'SUBMITTED' },
    });
    await openForm();
    await unmount();
    getJob.mockRejectedValue(noNetwork());
    await openForm();
    expect(text()).toContain('already has report REP-2');
    expect(container.querySelector('form')).toBeNull();
  });

  it('after the report is sent, the saved job counts as filed', async () => {
    await saveJobList('tech-A', today(), [jobOn(today())]);
    await saveJobDetail('tech-A', detailOf(jobOn(today())));
    getJob.mockResolvedValue(detailOf(jobOn(today())));
    const post = vi.spyOn(technicianApi, 'submitFieldReport').mockResolvedValue({ id: 'r1' });
    await queueReport('tech-A', {
      scheduleId: 'sched-101', manualReportNumber: 'REP-9', reportedVisitDate: today(), startTime: '10:00',
      endTime: '11:30', serviceExecutionType: 'DRY_SERVICE', primaryOutcome: 'COMPLETED', technicianRemarks: 'Fine',
      customerRepresentative: 'Meera', customerAcknowledgement: 'ok', assets: [], items: [],
    }, 'Apex Towers');
    expect((await sendReport('tech-A', 'sched-101')).kind).toBe('sent');
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
    expect(await listWaitingReports('tech-A')).toEqual([]);
    expect((await readJobDetail('tech-A', 'sched-101'))?.filedNumber).toBe('REP-9');
    expect((await readJobList('tech-A', today()))?.jobs[0].service_reports?.[0].report_number).toBe('REP-9');
  });
});
