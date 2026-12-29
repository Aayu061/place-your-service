import { describe, it, expect, vi, beforeEach, afterEach, MockInstance } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { TechnicianDashboard } from '@/pages/technician/TechnicianDashboard';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechFieldReportPayload, TechJob, TechUser } from '@/services/technicianApi';
import { healthApi } from '@/services/api/health';
import { ApiError } from '@/services/api/client';
import { techStore } from '@/utils/reportDraftStore';
import { listWaitingReports, queueReport } from '@/utils/reportOutbox';
import { saveJobDetail, saveJobList } from '@/utils/savedJobs';
import { getIstTodayIso } from '@/utils/date';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tech: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const unit = { id: 'a', brand: 'Daikin', model_number: 'F', room_location: 'Room' };
const job = (over: Partial<TechJob> = {}): TechJob => ({
  id: 'sched-101', schedule_number: 'SCH-1', status: 'SCHEDULED', scheduled_date: getIstTodayIso(),
  start_time: '10:00', end_time: '11:30', customers: { id: 'c', name: 'Apex Towers', phone: '9000000001' },
  ac_assets: unit, ...over,
});
const noUnit = () => job({ ac_assets: null });
const detail = (over: Partial<Awaited<ReturnType<typeof technicianApi.getJobDetail>>> = {}) =>
  ({ schedule: job(), existingReport: null, suggestedReportNumber: 'REP-2026-0007', siteAssets: [], ...over });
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
const click = async (label: string) => {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().includes(label));
  expect(button, `button "${label}"`).toBeDefined();
  act(() => button!.click());
  await flush();
};
const type = (selector: string, value: string) => {
  const field = container.querySelector(selector) as HTMLInputElement;
  expect(field, selector).not.toBeNull();
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const value = (selector: string) => (container.querySelector(selector) as HTMLInputElement).value;
const openForm = () => mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);

const fillOutcome = () => {
  type('#rf-diagnosisFindings', 'Compressor hums, capacitor weak');
  type('#rf-workPerformed', 'Capacitor changed');
  type('#rf-technicianRemarks', 'Watch for one week');
};
const sendFilled = async () => {
  await click('Next: Customer Sign');
  await click('Send report');
  await flush(200);
  return (await listWaitingReports('tech-A'))[0]?.payload;
};
const waiting = (scheduleId: string, number: string) =>
  queueReport('tech-A', { scheduleId, manualReportNumber: number, assets: [], items: [] } as unknown as TechFieldReportPayload, 'Other');

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  technicianApi.setSession('token-A', tech);
  getJobs = vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job()]);
  getJob = vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue(detail());
  vi.spyOn(technicianApi, 'getProfile').mockReturnValue(new Promise(() => {}));
  vi.spyOn(healthApi, 'getHealth').mockReturnValue(new Promise(() => {}));
});
afterEach(async () => {
  await unmount();
});

describe('I2: a job opened from the list only', () => {
  it('says the unit list was not loaded, and sends everything typed', async () => {
    await saveJobList('tech-A', getIstTodayIso(), [noUnit()]);
    getJob.mockRejectedValue(noNetwork());
    await openForm();
    await click('2. Check');
    expect(text()).toContain('The AC unit list was not loaded');
    expect(text()).not.toContain('no individual AC unit linked');

    await click('1. Serial');
    type('#rf-reportNumber', 'SLIP-1');
    await click('2. Check');
    await click('Gas Leak Check');
    const boxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    act(() => boxes[0].click());
    type('input[placeholder="Qty in kg"]', '1.2');
    await click('3. Outcome');
    fillOutcome();

    const sent = await sendFilled();
    expect(sent!.assets).toEqual([]);
    for (const words of ['Capacitor changed', 'Compressor hums, capacitor weak', 'R32', '1.2 kg', 'Electrical']) {
      expect(sent!.workDescription).toContain(words);
    }
  });

  it('with a linked unit, says nothing about other units: the server offers none', async () => {
    await saveJobList('tech-A', getIstTodayIso(), [job()]);
    getJob.mockRejectedValue(noNetwork());
    await openForm();
    await click('2. Check');
    expect(text()).toContain('Daikin');
    expect(text()).not.toContain('not loaded');
  });

  const unitB = { id: 'b', brand: 'Voltas', model_number: 'V', room_location: 'Hall' };
  const choose = (id: string) => {
    const select = container.querySelector('#rf-asset') as HTMLSelectElement;
    expect(select, 'unit list').not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, id);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  it.each([['one unit', [unit]], ['two units', [unit, unitB]]])(
    'a late answer (%s) never picks the unit itself, and leaves what was typed',
    async (_name, siteAssets) => {
      await saveJobList('tech-A', getIstTodayIso(), [noUnit()]);
      let answer!: (value: ReturnType<typeof detail>) => void;
      getJob.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      await openForm();
      await flush(4500);
      type('#rf-reportNumber', 'SLIP-1');
      await click('3. Outcome');
      fillOutcome();

      await act(async () => answer(detail({ schedule: noUnit(), siteAssets })));
      await flush(100);
      expect(value('#rf-workPerformed')).toBe('Capacitor changed');
      expect(await sendFilled()).toBeUndefined();
      // Back on the check step, where the unit is chosen.
      expect(text()).toContain('Choose the AC unit you worked on');
      expect(value('#rf-asset')).toBe('');
      const id = siteAssets[siteAssets.length - 1].id;
      choose(id);
      await click('3. Outcome');
      const sent = await sendFilled();
      expect(sent!.assets).toHaveLength(1);
      expect(sent!.assets[0]).toMatchObject({ assetId: id, diagnosisFindings: 'Compressor hums, capacitor weak' });
      expect(sent!.manualReportNumber).toBe('SLIP-1');
    },
    20000,
  );

  it.each([['one unit', [unit]], ['two units', [unit, unitB]]])('a report started without the unit list asks for the unit when it is opened again (%s)', async (_name, siteAssets) => {
    await saveJobList('tech-A', getIstTodayIso(), [noUnit()]);
    getJob.mockRejectedValue(noNetwork());
    await openForm();
    type('#rf-reportNumber', 'SLIP-1');
    await click('3. Outcome');
    fillOutcome();
    await flush(1200);
    await unmount();

    getJob.mockResolvedValue(detail({ schedule: noUnit(), siteAssets }));
    await openForm();
    await click('3. Outcome');
    expect(value('#rf-workPerformed')).toBe('Capacitor changed');
    expect(await sendFilled()).toBeUndefined();
    const id = siteAssets[siteAssets.length - 1].id;
    choose(id);
    await click('3. Outcome');
    expect((await sendFilled())!.assets[0].assetId).toBe(id);
  }, 20000);

  it('the unit that was on screen while typing is still there when the report is opened again', async () => {
    getJob.mockResolvedValue(detail({ schedule: noUnit(), siteAssets: [unit, unitB] }));
    await openForm();
    await click('3. Outcome');
    fillOutcome();
    await flush(1200);
    await unmount();
    await openForm();
    await click('2. Check');
    expect(value('#rf-asset')).toBe('a');
  });

  it('a job opened with its unit list starts at the first unit, as before', async () => {
    getJob.mockResolvedValue(detail({ schedule: noUnit(), siteAssets: [unit, unitB] }));
    await openForm();
    await click('2. Check');
    expect(value('#rf-asset')).toBe('a');
  });
});

describe('M1: a number another waiting report uses', () => {
  it('suggests the next free number', async () => {
    await waiting('sched-1', 'REP-2026-0007');
    await waiting('sched-2', 'REP-2026-0008');
    await openForm();
    expect(value('#rf-reportNumber')).toBe('REP-2026-0009');
  });

  it('says so beside the field and does not send', async () => {
    await waiting('sched-1', 'SLIP-1');
    await openForm();
    type('#rf-reportNumber', 'slip-1 ');
    await flush();
    expect(container.querySelector('#rf-reportNumber-error')?.textContent).toContain('already uses this number');
    await click('3. Outcome');
    fillOutcome();
    await click('Next: Customer Sign');
    await click('Send report');
    expect((await listWaitingReports('tech-A')).length).toBe(1);
    expect(container.querySelector('#rf-reportNumber')).not.toBeNull();
  });
});

describe('M2, M3, M4: the saved copy', () => {
  const dashboard = () => mount(<TechnicianDashboard onStartReport={vi.fn()} />);
  const copies = async () => (await techStore('jobs').list('tech-A')).length;

  it('M2: a refusal takes the "Saved on this phone" line away, and M3: a 401 removes the copy', async () => {
    await saveJobList('tech-A', getIstTodayIso(), [job()]);
    let refuse!: (error: unknown) => void;
    getJobs.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    await dashboard();
    expect(text()).toContain('Last updated');
    await act(async () => refuse(new ApiError(401, 'UNAUTHORIZED', 'Sign in again.')));
    await flush(100);
    expect(text()).not.toContain('Last updated');
    expect(await copies()).toBe(0);
  });

  it('M3: a 401 for one job removes the copy', async () => {
    await saveJobDetail('tech-A', detail());
    getJob.mockRejectedValue(new ApiError(401, 'UNAUTHORIZED', 'Sign in again.'));
    await openForm();
    await flush(100);
    expect(await copies()).toBe(0);
  });

  it('M3: opening the portal signed out removes the copy', async () => {
    await saveJobList('tech-A', getIstTodayIso(), [job()]);
    localStorage.clear();
    sessionStorage.clear();
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await flush(100);
    expect(await copies()).toBe(0);
  });

  it('M4: loads again when the connection returns', async () => {
    await saveJobList('tech-A', getIstTodayIso(), [job()]);
    getJobs.mockRejectedValue(noNetwork());
    await dashboard();
    expect(text()).toContain('Last updated');
    getJobs.mockResolvedValue([job({ customers: { id: 'c', name: 'Fresh Name', phone: '1' } })]);
    await act(async () => void window.dispatchEvent(new Event('online')));
    await flush(100);
    expect(text()).toContain('Fresh Name');
    expect(text()).not.toContain('Last updated');
  });
});

describe('I3: 44px wide as well as high', () => {
  it('the job buttons and Refresh', async () => {
    await mount(<TechnicianDashboard onStartReport={vi.fn()} />);
    const targets = [
      'a[title="Call Customer"]', 'a[href^="https://wa.me"]', 'a[title="Open in Google Maps"]',
      'button[title="Refresh Queue"]',
    ].map((selector) => container.querySelector(selector)!);
    for (const target of targets) expect(parseInt((target as HTMLElement).style.minWidth, 10)).toBeGreaterThanOrEqual(44);
  });
});

describe('M8: a phone that has the version 3 store', () => {
  it('keeps the draft and the waiting report when the app raises it to 4', async () => {
    const records = {
      drafts: { technicianId: 'tech-A', id: 'sched-101', savedAt: Date.now(), value: { reportNumber: 'OLD-1' } },
      outbox: {
        technicianId: 'tech-A', id: 'sched-9', savedAt: Date.now(),
        value: { technicianId: 'tech-A', scheduleId: 'sched-9', payload: { manualReportNumber: 'OLD-9' } },
      },
    };
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('pys_tech', 3);
      open.onupgradeneeded = () => {
        for (const name of ['drafts', 'outbox', 'uploads']) {
          open.result.createObjectStore(name, { keyPath: ['technicianId', 'id'] });
        }
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(['drafts', 'outbox'], 'readwrite');
        tx.objectStore('drafts').put(records.drafts);
        tx.objectStore('outbox').put(records.outbox);
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
      };
    });
    await saveJobList('tech-A', getIstTodayIso(), [job()]);
    expect((await techStore('drafts').list('tech-A'))[0].value).toEqual({ reportNumber: 'OLD-1' });
    expect((await listWaitingReports('tech-A'))[0].payload.manualReportNumber).toBe('OLD-9');
    expect((await techStore('jobs').list('tech-A')).length).toBe(1);
  });
});
