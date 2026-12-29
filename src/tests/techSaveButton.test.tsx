import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { TechnicianProfile } from '@/pages/technician/TechnicianProfile';
import { technicianApi, TechJob, TechUser } from '@/services/technicianApi';
import { ApiError } from '@/services/api/client';
import { getIstTodayIso } from '@/utils/date';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tech: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const job: TechJob = {
  id: 'sched-101', schedule_number: 'SCH-1', status: 'SCHEDULED', scheduled_date: getIstTodayIso(),
  start_time: '10:00', end_time: '11:30', customers: { id: 'c', name: 'Apex Towers', phone: '1' },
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
  for (let i = 0; i < 100 && container.textContent?.includes('Loading'); i++) await flush();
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
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  technicianApi.setSession('token-A', tech);
  vi.spyOn(technicianApi, 'getJobs').mockResolvedValue([job]);
  vi.spyOn(technicianApi, 'getProfile').mockResolvedValue({ ...tech, metrics: { assignedToday: 0, completedToday: 0, pendingToday: 0 } });
  vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({ schedule: job, existingReport: null, suggestedReportNumber: 'REP-1' });
});
afterEach(async () => {
  if (!root) return;
  act(() => root!.unmount());
  root = null;
  container.remove();
  await flush();
});

/** The words of the button that can be seen; the others only hold its width. */
const shown = (button: Element) =>
  Array.from(button.querySelectorAll('[data-label]'))
    .filter((s) => (s as HTMLElement).style.visibility !== 'hidden')
    .map((s) => s.textContent)
    .join('');

describe('D11: the save button', () => {
  const fillPins = () => {
    type('input[aria-label="Current PIN"]', '582941');
    type('input[aria-label="New 6-digit PIN"]', '739264');
  };
  const save = () => container.querySelector('button[data-save]') as HTMLButtonElement;

  it('goes "Saving", then "Saved" with a tick, without changing its width', async () => {
    let answer!: (v: { updated: boolean }) => void;
    vi.spyOn(technicianApi, 'updatePin').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mount(<TechnicianProfile onLogout={vi.fn()} onBackToJobs={vi.fn()} />);
    expect(shown(save())).toBe('Update Field PIN');
    // All three are always there, so the widest sets the width.
    expect(save().querySelectorAll('[data-label]')).toHaveLength(3);

    fillPins();
    await click('Update Field PIN');
    expect(shown(save())).toBe('Saving');
    expect(save().disabled).toBe(true);
    await act(async () => answer({ updated: true }));
    await flush();
    expect(shown(save())).toBe('Saved');
    expect(save().querySelector('[data-label="saved"] svg')).not.toBeNull();
  });

  it('does not say "Saved" when the server refused', async () => {
    vi.spyOn(technicianApi, 'updatePin').mockRejectedValue(new ApiError(400, 'X', 'Current PIN is wrong.'));
    await mount(<TechnicianProfile onLogout={vi.fn()} onBackToJobs={vi.fn()} />);
    fillPins();
    await click('Update Field PIN');
    expect(shown(save())).toBe('Update Field PIN');
    expect(container.textContent).toContain('Current PIN is wrong.');
  });
});
