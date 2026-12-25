import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, StrictMode, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { IDBObjectStore } from 'fake-indexeddb';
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
    expect(container.querySelector('img[alt="Before Service"]')!.getAttribute('src')).toBe(LINK);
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
    expect(await stored()).not.toBeNull();

    let confirm!: (value: { id: string; reportNumber: string }) => void;
    send.mockReturnValue(new Promise((resolve) => { confirm = resolve; }));
    await submitForm();
    expect(await stored()).not.toBeNull(); // sent, not yet confirmed

    await act(async () => confirm({ id: 'r', reportNumber: 'REP-7' }));
    await flush();
    expect(onSuccess).toHaveBeenCalled();
    await unmount();
    expect(await stored()).toBeNull();
  });

  it('removes the draft of a report that is already on the server', async () => {
    await saveDraft('tech-A', 'sched-101', draft());
    localStorage.setItem(LEGACY_KEY, JSON.stringify(draft()));
    vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({
      schedule: job, existingReport: { id: 'r1', report_number: 'REP-1' },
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
    vi.spyOn(technicianApi, 'getProfile').mockRejectedValue(new Error('401'));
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
