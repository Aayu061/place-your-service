import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { IDBObjectStore } from 'fake-indexeddb';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechJob, TechUser } from '@/services/technicianApi';
import { getIstTodayIso } from '@/utils/date';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sources = import.meta.glob(['../pages/technician/*.tsx', '../layouts/TechnicianLayout.tsx'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

const tech: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const job: TechJob = {
  id: 'sched-101', schedule_number: 'SCH-1', status: 'SCHEDULED', scheduled_date: getIstTodayIso(),
  start_time: '10:00', end_time: '11:30', customers: { id: 'c', name: 'Apex Towers', phone: '1' },
  ac_assets: { id: 'a', brand: 'Daikin', model_number: 'F', room_location: 'Room' },
};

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
const bar = () => container.querySelector('[data-action-bar]') as HTMLElement;
/** The text shown beside one field. */
const beside = (field: string) => {
  const input = container.querySelector(`#rf-${field}`);
  expect(input, field).not.toBeNull();
  const id = input!.getAttribute('aria-describedby');
  return id ? container.querySelector(`#${id}`)?.textContent : null;
};
const openForm = () => mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  technicianApi.setSession('token-A', tech);
  vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
  vi.spyOn(technicianApi, 'getProfile').mockReturnValue(new Promise(() => {}));
  vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({ schedule: job, existingReport: null, suggestedReportNumber: 'REP-1' });
});
afterEach(async () => {
  if (!root) return;
  act(() => root!.unmount());
  root = null;
  container.remove();
  await flush();
});

describe('A6: the bar at the bottom', () => {
  it('holds "Next" on each step and "Send report" on the last, 48px high', async () => {
    await openForm();
    for (const [step, label] of [['1. Serial', 'Continue to Inspection'], ['2. Check', 'Next: Outcome'], ['3. Outcome', 'Next: Customer Sign'], ['4. Sign', 'Send report']]) {
      await click(step);
      const main = buttonNamed(label)!;
      expect(bar().contains(main), label).toBe(true);
      expect(main.style.minHeight).toBe('48px');
    }
  });

  it('"Next" to the last step does not send the report', async () => {
    const send = vi.spyOn(technicianApi, 'submitFieldReport');
    await openForm();
    await click('3. Outcome');
    type('#rf-diagnosisFindings', 'Dirty coil');
    type('#rf-workPerformed', 'Jet washed');
    type('#rf-technicianRemarks', 'Fine now');
    await click('Next: Customer Sign');
    await flush(100);
    expect(container.textContent).toContain('Customer Representative Name');
    expect(send).not.toHaveBeenCalled();
  });

  it('says "Not saved on this phone" in the bar', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await openForm();
    await click('3. Outcome');
    type('#rf-workPerformed', 'Jet washed');
    await flush(600);
    expect(bar().textContent).toContain('Not saved on this phone');
  });
});

describe('A6: each error beside its field', () => {
  it('marks every field that is wrong, and clears the mark once it is right', async () => {
    await openForm();
    await click('3. Outcome');
    await click('Next: Customer Sign');
    expect(beside('diagnosisFindings')).toContain('findings');
    expect(beside('workPerformed')).toContain('Work performed');
    expect(beside('technicianRemarks')).toContain('observations');
    expect(container.querySelector('#rf-workPerformed')!.getAttribute('aria-invalid')).toBe('true');
    type('#rf-workPerformed', 'Jet washed');
    expect(beside('workPerformed')).toBeNull();
    expect(beside('technicianRemarks')).not.toBeNull();
  });

  it('on the first step: the number and the times', async () => {
    await openForm();
    type('#rf-reportNumber', '');
    type('#rf-startTime', '');
    await click('Continue to Inspection');
    expect(beside('reportNumber')).toContain('Report number');
    expect(beside('startTime')).toContain('start time');
    expect(beside('endTime')).toBeNull();
  });
});

describe('A6: leaving while the saved draft cannot be read', () => {
  const unreadable = () => {
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new DOMException('broken', 'UnknownError');
    });
  };
  const openJob = async () => {
    window.history.replaceState({}, '', '/?techTab=report&techJobId=sched-101');
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
  };

  it('asks before typed text is dropped', async () => {
    unreadable();
    await openJob();
    await click('3. Outcome');
    type('#rf-workPerformed', 'Jet washed');
    await click('Back to Jobs');
    expect(container.textContent).toContain('Leave without saving?');
    await click('Stay here');
    expect((container.querySelector('#rf-workPerformed') as HTMLTextAreaElement).value).toBe('Jet washed');
    await click('Back to Jobs');
    await click('Leave anyway');
    expect(container.querySelector('#rf-workPerformed')).toBeNull();
  });

  it('does not ask when nothing was typed', async () => {
    unreadable();
    await openJob();
    await click('Back to Jobs');
    expect(container.textContent).not.toContain('Leave without saving?');
    expect(container.querySelector('form')).toBeNull();
  });
});

describe('A6: readable outdoors', () => {
  it('has no text smaller than 12px in the technician area', () => {
    const small = Object.entries(sources).flatMap(([file, source]) =>
      (source.match(/fontSize[:=] ?["'{]*(?:[0-9]|1[01])(?:px)?["'}]*[,\s]/g) ?? []).map((m) => `${file} ${m}`),
    );
    expect(Object.keys(sources).length).toBeGreaterThan(10);
    expect(small).toEqual([]);
  });

  it('puts the technician screens under the larger sizes', async () => {
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    expect(container.querySelector('.tech-area')).not.toBeNull();
    act(() => root!.unmount());
    root = null;
    container.remove();
    technicianApi.clearSession();
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    expect(container.querySelector('.tech-area input')).not.toBeNull();
  });
});
