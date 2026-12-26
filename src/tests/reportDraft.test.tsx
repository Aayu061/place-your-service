import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, StrictMode, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { IDBObjectStore } from 'fake-indexeddb';
import { Blob as NodeBlob } from 'node:buffer';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { technicianApi, TechJob, TechUser } from '@/services/technicianApi';
import * as media from '@/utils/mediaUpload';
import {
  countUnsentDrafts,
  deleteDraft,
  deleteExpiredDrafts,
  loadDraft,
  saveDraft,
  techStore,
  ReportDraft,
} from '@/utils/reportDraftStore';
import { freshPhoneStorage } from './draftTestEnv';
import { ApiError } from '@/services/api/client';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 24 * 60 * 60 * 1000;
const LEGACY_KEY = 'pys_draft_report_sched-101';
// "Hi" as a JPEG-typed data URL: the store only cares about the bytes and the type.
const PHOTO = 'data:image/jpeg;base64,SGk=';
const LINK = 'https://storage.example/before.jpg?token=x';

const techA: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const techB: TechUser = { ...techA, id: 'tech-B', technicianCode: 'TECH-0002', name: 'Bina' };

const job: TechJob = {
  id: 'sched-101',
  schedule_number: 'SCH-1',
  status: 'SCHEDULED',
  scheduled_date: '2026-11-15',
  start_time: '10:00',
  end_time: '11:30',
  planned_service_type: 'WET_SERVICE',
  customers: { id: 'c', name: 'Apex Towers', phone: '1' },
  sites: { id: 's', site_name: 'Tower A', address: 'Sector 15', city: 'Navi Mumbai' },
  ac_assets: { id: 'a', brand: 'Daikin', model_number: 'F', room_location: 'Room', tonnage: 1 },
};

const draft = (over: Partial<ReportDraft> = {}): ReportDraft => ({
  reportNumber: 'REP-7', customerRep: 'Meera', diagnosisFindings: 'Dirty coil', ...over,
});

let container: HTMLDivElement;
let root: Root | null = null;

const flush = (ms = 30) => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
});
// Longer than the wait before a save.
const settle = () => flush(600);

const mount = async (ui: ReactNode) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(ui));
  await flush();
  // The form reads the phone before it shows: wait for it, however busy the PC is.
  for (let i = 0; i < 100 && container.textContent?.includes('Loading appointment'); i++) await flush();
};
const unmount = async () => {
  if (!root) return;
  act(() => root!.unmount());
  root = null;
  container.remove();
  await flush();
};

const signIn = (tech: TechUser) => technicianApi.setSession(`token-${tech.id}`, tech);
const onSuccess = vi.fn();
const openForm = async (tech: TechUser = techA) => {
  signIn(tech);
  await mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={onSuccess} />);
};

// Modals render inside the container, so one search covers them.
const buttonNamed = (text: string) =>
  Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().includes(text));
const click = async (text: string) => {
  const button = buttonNamed(text);
  expect(button, `button "${text}"`).toBeDefined();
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
const REP_NO = 'input[placeholder*="Auto-generated"]';
const valueOf = (selector: string) => (container.querySelector(selector) as HTMLInputElement).value;
const stored = async (tech = 'tech-A') => (await loadDraft(tech, 'sched-101'))?.draft ?? null;

const addPhoto = async () => {
  await click('2. Check');
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
};
const submitForm = async () => {
  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
};
const complete = draft({ workPerformed: 'Jet washed', technicianRemarks: 'Cooling OK' });

beforeEach(() => {
  vi.restoreAllMocks();
  onSuccess.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({
    schedule: job, existingReport: null, suggestedReportNumber: 'REP-1',
  });
});

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

describe('the draft store', () => {
  it('keeps one draft per technician and job, with photos as Blobs and links as links', async () => {
    await saveDraft('tech-A', 'sched-101', draft({ beforePhoto: PHOTO, afterPhoto: LINK }));

    const raw = await techStore<Record<string, unknown>>('drafts').get('tech-A', 'sched-101');
    expect(raw!.value.beforePhoto).toBeInstanceOf(Blob);
    expect(raw!.value.afterPhoto).toBe(LINK);
    expect(await stored()).toMatchObject({ beforePhoto: PHOTO, afterPhoto: LINK, customerRep: 'Meera' });
    expect(await loadDraft('tech-B', 'sched-101')).toBeNull();
  });

  it('a later save wins, and delete removes it', async () => {
    const first = saveDraft('tech-A', 'sched-101', draft({ customerRep: 'old', beforePhoto: PHOTO }));
    const second = saveDraft('tech-A', 'sched-101', draft({ customerRep: 'new' }));
    await Promise.all([first, second]);
    expect((await stored())!.customerRep).toBe('new');

    await deleteDraft('tech-A', 'sched-101');
    expect(await stored()).toBeNull();
  });

  it('expires 14 days after the last save', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 15 * DAY);
    await saveDraft('tech-A', 'sched-101', draft());
    await saveDraft('tech-A', 'sched-102', draft());
    clock.mockReturnValue(now - 13 * DAY);
    await saveDraft('tech-A', 'sched-102', draft()); // saved again: counts from here
    clock.mockReturnValue(now);

    expect(await countUnsentDrafts('tech-A')).toBe(1);
    await deleteExpiredDrafts();
    const left = await techStore('drafts').list('tech-A');
    expect(left.map((r) => r.id)).toEqual(['sched-102']);
  });

  it('rejects when the browser has no IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(saveDraft('tech-A', 'sched-101', draft())).rejects.toThrow();
  });
});

describe('the report form', () => {
  it('saves nothing for a job that was only opened', async () => {
    await openForm();
    await settle();

    expect(await stored()).toBeNull();
    expect(container.textContent).not.toContain('Saved on this phone');
  });

  it('says when it saved, only after the save', async () => {
    await openForm();
    type(REP_NO, 'REP-7');
    expect(container.textContent).not.toContain('Saved on this phone');
    await settle();

    expect((await stored())!.reportNumber).toBe('REP-7');
    expect(container.textContent).toMatch(/Saved on this phone \d{2}:\d{2}/);
  });

  it('brings everything back after the form is opened again, over the job defaults', async () => {
    vi.spyOn(media, 'compressImageFileToJpeg').mockResolvedValue(new Blob(['hi'], { type: 'image/jpeg' }));
    vi.spyOn(media, 'uploadFieldMediaFile').mockResolvedValue(LINK);
    await openForm();
    type(REP_NO, 'REP-7');
    await addPhoto();
    act(() => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
    await click('3. Outcome');
    await click('Pending Parts');
    const action = container.querySelector('select') as HTMLSelectElement;
    act(() => {
      action.value = 'DIAGNOSTIC_INSPECTION';
      action.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const chosen = action.value;
    // Leave at once: the save must not be lost because the technician was quick.
    await unmount();

    await openForm();
    expect(valueOf(REP_NO)).toBe('REP-7');
    expect(container.textContent).toContain('Resumed from auto-saved draft');
    await click('2. Check');
    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
    expect(container.querySelector('img[alt="Before Service"]')!.getAttribute('src')).toBe('data:image/jpeg;base64,aGk=');
    await click('3. Outcome');
    expect((container.querySelector('select') as HTMLSelectElement).value).toBe(chosen);
    expect(container.textContent).toContain('Required Spare Parts');
  });

  it('saves at once when the page is hidden', async () => {
    await openForm();
    type(REP_NO, 'REP-8');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await flush();

    expect((await stored())!.reportNumber).toBe('REP-8');
  });

  it('works under StrictMode', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    signIn(techA);
    await mount(
      <StrictMode>
        <TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />
      </StrictMode>,
    );
    await settle();

    expect(valueOf(REP_NO)).toBe('REP-7');
    expect((await stored())!.customerRep).toBe('Meera');
  });

  it('a save still on its way does not say "Saved" after the draft is discarded', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    await openForm();
    type(REP_NO, 'REP-8');
    await click('Discard Draft');
    // Start the save and discard before it can finish.
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
      buttonNamed('Yes, discard')!.click();
    });
    await settle();

    expect(container.textContent).not.toContain('Saved on this phone');
    expect(await stored()).toBeNull();
  });

  it('shows the draft when the job cannot be loaded, and keeps saving', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    vi.spyOn(technicianApi, 'getJobDetail').mockRejectedValue(new Error('offline'));
    await openForm();

    expect(valueOf(REP_NO)).toBe('REP-7');
    type(REP_NO, 'REP-9');
    await settle();
    expect((await stored())!.reportNumber).toBe('REP-9');
  });

  it('does not show or load another technician\'s draft', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    await openForm(techB);
    await settle();

    expect(valueOf(REP_NO)).toBe('REP-1');
    expect(container.textContent).not.toContain('Resumed from auto-saved draft');
    expect((await stored())!.reportNumber).toBe('REP-7');
    expect(await stored('tech-B')).toBeNull();
  });

  it('shows the red warning when the phone is full, keeps typing, and recovers', async () => {
    await openForm();
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    type(REP_NO, 'REP-7');
    await settle();

    const warning = container.querySelector('[role="alert"]') as HTMLElement;
    expect(warning.textContent).toContain('Not saved on this phone');
    expect(warning.textContent).toContain('storage is full');
    expect(warning.style.color).toBe('var(--color-error-text)');
    expect(container.textContent).not.toMatch(/Saved on this phone \d/);
    type(REP_NO, 'REP-77');
    expect(valueOf(REP_NO)).toBe('REP-77');

    full.mockRestore();
    await settle();
    type(REP_NO, 'REP-78');
    await settle();
    expect(container.textContent).not.toContain('Not saved on this phone');
    expect(container.textContent).toMatch(/Saved on this phone \d{2}:\d{2}/);
  });

  it('warns when the browser has no IndexedDB, and does not fall back to localStorage', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await openForm();
    type(REP_NO, 'REP-7');
    await settle();

    expect(container.textContent).toContain('Not saved on this phone');
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });

  it('carries an old draft over and removes the old copy', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft({ beforePhoto: PHOTO })));
    await openForm();
    await flush();

    expect(valueOf(REP_NO)).toBe('REP-7');
    expect(await stored()).toMatchObject({ reportNumber: 'REP-7', beforePhoto: PHOTO });
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });

  it('keeps the old copy when the new save fails', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft()));
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await openForm();
    await settle();

    expect(valueOf(REP_NO)).toBe('REP-7');
    expect(localStorage.getItem(LEGACY_KEY)).not.toBeNull();
    expect(container.textContent).toContain('Not saved on this phone');
  });

  it('does not take an old draft before the server has opened the job', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft()));
    vi.spyOn(technicianApi, 'getJobDetail').mockRejectedValue(new Error('not your job'));
    await openForm(techB);
    await settle();

    expect(valueOf(REP_NO)).toBe('');
    expect(localStorage.getItem(LEGACY_KEY)).not.toBeNull();
    expect(await stored('tech-B')).toBeNull();
  });

  it('keeps the draft when sending fails and deletes it once the server confirms', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const send = vi.spyOn(technicianApi, 'submitFieldReport').mockRejectedValue(new Error('no network'));
    await openForm();
    await submitForm();
    await act(() => vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1)));
    await flush(200);
    expect(await stored()).not.toBeNull();

    let confirm!: (value: { id: string; reportNumber: string }) => void;
    send.mockReturnValue(new Promise((resolve) => { confirm = resolve; }));
    await submitForm();
    await act(() => vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2)));
    expect(await stored()).not.toBeNull(); // sent, not yet confirmed

    await act(async () => confirm({ id: 'r', reportNumber: 'REP-7' }));
    await act(() => vi.waitFor(() => expect(onSuccess).toHaveBeenCalled()));
    expect(onSuccess).toHaveBeenCalled();
    await unmount();
    expect(await stored()).toBeNull();
  });

  it('removes the draft of a report that is already on the server', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    localStorage.setItem(LEGACY_KEY, JSON.stringify(complete));
    vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({
      schedule: job,
      existingReport: {
        id: 'r1', report_number: 'REP-7', primary_outcome: 'COMPLETED', customer_representative: 'Meera',
        assets: [{ asset_id: 'a', diagnosis_findings: 'Dirty coil', work_performed: 'Jet washed' }],
      },
    } as never);
    await openForm();
    await settle();

    expect(await stored()).toBeNull();
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });

  it('Discard Draft asks first, then clears the phone and the form', async () => {
    await saveDraft('tech-A', 'sched-101', { ...complete, beforePhoto: PHOTO, performedServiceType: 'DRY_SERVICE' });
    await openForm();
    await click('Discard Draft');
    await click('Keep draft');
    expect(await stored()).not.toBeNull();
    expect(valueOf(REP_NO)).toBe('REP-7');

    await click('Discard Draft');
    await click('Yes, discard');
    await settle();

    expect(await stored()).toBeNull();
    expect(valueOf(REP_NO)).toBe('REP-1');
    expect(container.textContent).not.toContain('Resumed from auto-saved draft');
    expect(container.textContent).not.toContain('Saved on this phone');
    await click('2. Check');
    expect(container.querySelector('img[alt="Before Service"]')).toBeNull();
    await click('3. Outcome');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
    await click('4. Sign');
    expect(valueOf('input[placeholder*="acknowledging"]')).toBe('Apex Towers');
  });
});

describe('only what the technician changed is restored over the job', () => {
  const select = () => container.querySelector('select') as HTMLSelectElement;
  const choose = async (value: string) => {
    await click('3. Outcome');
    act(() => {
      select().value = value;
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const jobNow = (over: Partial<TechJob>, suggestedReportNumber = 'REP-1') =>
    vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({
      schedule: { ...job, ...over }, existingReport: null, suggestedReportNumber,
    });
  const moved = { scheduled_date: '2026-12-01', start_time: '15:00', end_time: '16:00' };
  const expectServerValues = async () => {
    expect(valueOf(REP_NO)).toBe('REP-2');
    expect(valueOf('input[type="date"]')).toBe('2026-12-01');
    expect(valueOf('input[type="time"]')).toBe('15:00');
    await click('3. Outcome');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Dirty coil');
  };

  it('a job opened offline does not put blank or default values over the job later', async () => {
    vi.spyOn(technicianApi, 'getJobDetail').mockRejectedValue(new Error('offline'));
    await openForm();
    await click('3. Outcome');
    type('textarea', 'Dirty coil');
    await settle();
    await unmount();

    jobNow({ ...moved, planned_service_type: 'DIAGNOSTIC_INSPECTION' }, 'REP-2');
    const send = vi.spyOn(technicianApi, 'submitFieldReport').mockResolvedValue({ id: 'r', reportNumber: 'REP-2' });
    await openForm();
    await expectServerValues();
    await unmount();
    expect(await stored()).toEqual({ diagnosisFindings: 'Dirty coil' });

    await saveDraft('tech-A', 'sched-101', { ...(await stored())!, workPerformed: 'Washed', technicianRemarks: 'Fine' });
    await openForm();
    await submitForm();
    await act(() => vi.waitFor(() => expect(send).toHaveBeenCalled()));
    expect(send.mock.calls[0][0].serviceExecutionType).toBe('DIAGNOSTIC_INSPECTION');
  });

  it('a rescheduled date and a new report number show over an untouched draft', async () => {
    await openForm();
    await click('3. Outcome');
    type('textarea', 'Dirty coil');
    await settle();
    await unmount();

    jobNow(moved, 'REP-2');
    await openForm();
    await expectServerValues();
  });

  it('a service type the technician chose wins, also when it is the blank default', async () => {
    jobNow({ amc_id: 'amc-1', planned_service_type: 'WET_SERVICE' });
    await openForm();
    await choose('DRY_SERVICE');
    await settle();
    await unmount();

    await openForm();
    await click('3. Outcome');
    expect(select().value).toBe('DRY_SERVICE');
    // It stays chosen through later saves.
    type('textarea', 'Dirty coil');
    await settle();
    expect((await stored())!.performedServiceType).toBe('DRY_SERVICE');
  });

  it('does not take the service type from an old draft, which held the default whether or not it was chosen', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft({ performedServiceType: 'DRY_SERVICE' })));
    await openForm();
    await settle();

    expect((await stored())!.performedServiceType).toBeUndefined();
  });
});

describe('a stored draft that cannot be read', () => {
  const cannotRead = () =>
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new DOMException('broken', 'UnknownError');
    });
  const warning = () => container.querySelector('[role="alert"]')?.textContent ?? '';
  const openUnreadable = async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const read = cannotRead();
    const write = vi.spyOn(IDBObjectStore.prototype, 'put');
    await openForm();
    return { read, write };
  };

  it('is never written over, and comes back with what was typed meanwhile', async () => {
    const { read, write } = await openUnreadable();
    expect(warning()).toContain('could not be read');

    type('input[placeholder="Helper / Assistant Full Name"]', 'Ravi');
    await settle();
    type(REP_NO, 'REP-50');
    await settle();
    expect(write).not.toHaveBeenCalled();
    expect(warning()).toContain('Not saved on this phone');

    read.mockRestore();
    type(REP_NO, 'REP-51');
    await settle();
    expect(warning()).toBe('');
    expect(valueOf(REP_NO)).toBe('REP-51');
    expect(await stored()).toMatchObject({
      reportNumber: 'REP-51', assistantName: 'Ravi', customerRep: 'Meera', workPerformed: 'Jet washed',
    });
    await click('4. Sign');
    expect(valueOf('input[placeholder*="acknowledging"]')).toBe('Meera');
  });

  it('can be read again with "Try again"', async () => {
    const { read } = await openUnreadable();
    read.mockRestore();
    await click('Try again');
    await settle();

    expect(warning()).toBe('');
    expect(valueOf(REP_NO)).toBe('REP-7');
  });

  it('is replaced only when the technician chooses to start over', async () => {
    const { write } = await openUnreadable();
    type(REP_NO, 'REP-50');
    await settle();

    await click('Start over');
    await click('Keep it');
    expect(write).not.toHaveBeenCalled();

    await click('Start over');
    vi.mocked(IDBObjectStore.prototype.get).mockRestore();
    await click('Yes, start over');
    await settle();
    expect(warning()).toBe('');
    expect(await stored()).toEqual({ reportNumber: 'REP-50' });
  });

  it('leaves an old draft in place, and does not copy it into the phone', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft({ reportNumber: 'OLD-1' })));
    const { write } = await openUnreadable();
    type(REP_NO, 'REP-50');
    await settle();

    expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem(LEGACY_KEY)).toContain('OLD-1');
  });
});

describe('fix round 1', () => {
  it('ignores a photo whose upload ends after the draft was discarded', async () => {
    let finish!: (link: string) => void;
    vi.spyOn(media, 'compressImageFileToJpeg').mockResolvedValue(new Blob(['hi'], { type: 'image/jpeg' }));
    vi.spyOn(media, 'uploadFieldMediaFile').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await saveDraft('tech-A', 'sched-101', draft());
    await openForm();
    await addPhoto();
    await click('Discard Draft');
    await click('Yes, discard');
    await act(async () => finish(LINK));
    await settle();

    await click('2. Check');
    expect(container.querySelector('img[alt="Before Service"]')).toBeNull();
    expect(await stored()).toBeNull();
  });

  it('keeps the photo and signature of an old draft when only its text fits on the phone', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft({ beforePhoto: PHOTO, signature: 'data:image/png;base64,c2ln' })));
    const realPut = IDBObjectStore.prototype.put;
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, record: unknown) {
      const value = (record as { value: ReportDraft }).value;
      if (value.signature || value.beforePhoto) throw new DOMException('full', 'QuotaExceededError');
      return realPut.call(this, record);
    });
    await openForm();
    await settle();
    await unmount();

    full.mockRestore();
    await openForm();
    await settle();
    expect(await stored()).toMatchObject({ beforePhoto: PHOTO, signature: 'data:image/png;base64,c2ln', reportNumber: 'REP-7' });
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });

  it('removes an old draft of a job never reopened 14 days after it was first seen', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const key = 'pys_draft_report_sched-999';
    localStorage.setItem(key, JSON.stringify(draft()));

    await deleteExpiredDrafts(); // first sight: kept, however old it is
    clock.mockReturnValue(now + 13 * DAY);
    await deleteExpiredDrafts();
    expect(localStorage.getItem(key)).not.toBeNull();

    clock.mockReturnValue(now + 15 * DAY);
    await deleteExpiredDrafts();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('pys_draft'))).toEqual([]);
  });

  it('keeps an old draft that was never shown when what was typed offline is erased again', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft()));
    vi.spyOn(technicianApi, 'getJobDetail').mockRejectedValue(new Error('offline'));
    await openForm();
    type(REP_NO, 'x');
    await settle();
    type(REP_NO, '');
    await settle();

    expect(await stored()).toBeNull();
    expect(localStorage.getItem(LEGACY_KEY)).not.toBeNull();
  });

  it('closes a connection that answers too late and keeps the newer one', async () => {
    const real = indexedDB;
    const late = {} as { result?: unknown; onsuccess?: () => void };
    let opens = 0;
    vi.stubGlobal('indexedDB', {
      open: (name: string, version: number) => (++opens === 1 ? late : real.open(name, version)),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = expect(loadDraft('tech-A', 'sched-101')).rejects.toThrow('No answer');
    await vi.advanceTimersByTimeAsync(5000);
    await first;
    vi.useRealTimers();

    await loadDraft('tech-A', 'sched-101');
    const close = vi.fn();
    late.result = { close };
    late.onsuccess!();
    await loadDraft('tech-A', 'sched-101');

    expect(close).toHaveBeenCalled();
    expect(opens).toBe(2);
  });
});

describe('carried from the A2 review', () => {
  const OLD_SIGN = 'data:image/png;base64,c2ln';
  const NEW_SIGN = 'data:image/png;base64,bmV3';

  it('a replaced photo or signature does not come back from the old draft when saving fails twice', async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft({ beforePhoto: PHOTO, signature: OLD_SIGN })));
    const realPut = IDBObjectStore.prototype.put;
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, record: unknown) {
      const value = (record as { value: ReportDraft }).value;
      if (value.signature || value.beforePhoto) throw new DOMException('full', 'QuotaExceededError');
      return realPut.call(this, record);
    });
    // The carry-over fails, then the save with the replaced pictures fails too.
    await expect(saveDraft('tech-A', 'sched-101', draft({ beforePhoto: PHOTO, signature: OLD_SIGN }))).rejects.toThrow();
    await expect(saveDraft('tech-A', 'sched-101', draft({ beforePhoto: LINK, signature: NEW_SIGN }))).rejects.toThrow();
    full.mockRestore();

    expect(await stored()).toMatchObject({ beforePhoto: null, signature: null });
  });

  it('"Start over" cancels a read that is still running', async () => {
    await saveDraft('tech-A', 'sched-101', { ...complete, beforePhoto: PHOTO });
    const read = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new DOMException('broken', 'UnknownError');
    });
    await openForm();
    read.mockRestore();
    // The photo of the stored draft takes long to read.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const real = NodeBlob.prototype.arrayBuffer;
    vi.spyOn(NodeBlob.prototype, 'arrayBuffer').mockImplementationOnce(async function (this: InstanceType<typeof NodeBlob>) {
      await slow;
      return real.call(this);
    });
    await click('Try again');
    await click('Start over');
    await click('Yes, start over');
    await act(async () => release());
    await settle();

    expect(valueOf(REP_NO)).toBe('REP-1');
    expect(container.textContent).not.toContain('Resumed from auto-saved draft');
    expect(await stored()).toBeNull();
  });
});

describe('signing out', () => {
  const openPortal = async () => {
    signIn(techA);
    vi.spyOn(technicianApi, 'getProfile').mockResolvedValue({
      ...techA, metrics: { assignedToday: 0, completedToday: 0, pendingToday: 0 },
    });
    vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
  };
  const signOutButton = async () => {
    act(() => (container.querySelector('button[title="Sign Out"]') as HTMLButtonElement).click());
    await flush();
  };

  it('signs out at once when nothing is waiting', async () => {
    await openPortal();
    await signOutButton();

    expect(technicianApi.getToken()).toBeNull();
  });

  it('warns with the number of unsent reports; staying keeps the session, signing out keeps the drafts', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    await saveDraft('tech-A', 'sched-102', draft());
    await saveDraft('tech-B', 'sched-103', draft());
    await openPortal();
    await signOutButton();

    expect(container.textContent).toContain('2 reports are not sent');
    expect(document.activeElement?.textContent).toContain('Stay signed in');
    await click('Stay signed in');
    expect(technicianApi.getToken()).not.toBeNull();

    await signOutButton();
    await click('Sign out anyway');
    expect(technicianApi.getToken()).toBeNull();
    expect(await countUnsentDrafts('tech-A')).toBe(2);
  });

  it('warns from the Profile page too, without ending the session first', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    await openPortal();
    await click('Profile');
    await click('Sign Out of Field Portal');

    expect(container.textContent).toContain('1 report is not sent');
    expect(technicianApi.getToken()).not.toBeNull();
  });

  it('counts what was typed a moment before', async () => {
    await openPortal();
    await click('Start & Fill Report');
    type(REP_NO, 'REP-7');
    await signOutButton();

    expect(container.textContent).toContain('1 report is not sent');
  });

  it('says the open report will be lost when it cannot be saved', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await openPortal();
    await click('Start & Fill Report');
    type(REP_NO, 'REP-7');
    await signOutButton();

    expect(container.textContent).toContain('will be lost');
  });

  it('an expired session deletes no draft', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    signIn(techA);
    vi.spyOn(technicianApi, 'getProfile').mockRejectedValue(new ApiError(401, 'UNAUTHORIZED', 'expired'));
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await flush();

    expect(technicianApi.getToken()).toBeNull();
    expect(await stored()).not.toBeNull();
  });

  it('removes expired drafts when the technician area opens', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 15 * DAY);
    await saveDraft('tech-B', 'sched-101', draft());
    clock.mockReturnValue(now);
    await openPortal();
    await flush();

    expect(await techStore('drafts').list('tech-B')).toEqual([]);
  });
});
