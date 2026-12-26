import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, ReactNode } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { TechnicianPortal } from '@/pages/technician/TechnicianPortal';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechJob, TechUser } from '@/services/technicianApi';
import { ApiError } from '@/services/api/client';
import { queueReport } from '@/utils/reportOutbox';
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

describe('D12: steps and the sent tick', () => {
  const step = () => container.querySelector('[data-step]') as HTMLElement;

  it('a step slides in from the side the technician is going to', async () => {
    await mount(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);
    expect(step().className).toBe('');
    await click('3. Outcome');
    expect(step().className).toBe('tech-step-forward');
    await click('← Back');
    expect(step().className).toBe('tech-step-back');
  });

  it('nothing moves for someone who asked for less motion', async () => {
    // The styles themselves are not loaded in tests: read the file.
    const { readFileSync } = await import('node:fs');
    const css = readFileSync('src/pages/technician/tech.css', 'utf8');
    const reduced = css.slice(css.indexOf('prefers-reduced-motion'));
    for (const name of ['.tech-step-forward', '.tech-step-back', '.tech-sent-tick']) expect(reduced).toContain(name);
  });

  const report = () => queueReport('tech-A', {
    scheduleId: 'sched-101', manualReportNumber: 'REP-7', reportedVisitDate: getIstTodayIso(), startTime: '10:00',
    endTime: '11:30', serviceExecutionType: 'DRY_SERVICE', primaryOutcome: 'COMPLETED', technicianRemarks: 'Fine',
    customerRepresentative: 'Meera', customerAcknowledgement: 'ok', assets: [], items: [],
  }, 'Apex Towers');
  const tick = () => container.querySelector('[data-sent-tick]');

  it('"Waiting to send" has its own icon and words, and the tick comes only with the server’s answer', async () => {
    let answer!: (v: { id: string }) => void;
    const post = vi.spyOn(technicianApi, 'submitFieldReport')
      .mockRejectedValueOnce(new ApiError(0, 'NETWORK_ERROR', 'Failed to fetch'))
      .mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await report();
    await mount(<TechnicianPortal onSwitchToAdmin={vi.fn()} />);
    await flush(200);
    expect(container.textContent).toContain('Waiting to send');
    expect(container.querySelector('[data-state-icon="waiting"]')).not.toBeNull();
    expect(tick()).toBeNull();

    await click('Send now');
    await flush(200);
    expect(post).toHaveBeenCalledTimes(2);
    expect(tick()).toBeNull();
    await act(async () => answer({ id: 'r1' }));
    await flush(100);
    expect(container.textContent).toContain('Report REP-7 was sent.');
    expect(tick()).not.toBeNull();
    expect(container.querySelector('[data-state-icon="waiting"]')).toBeNull();
  });
});
