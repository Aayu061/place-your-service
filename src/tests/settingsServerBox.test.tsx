import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsWorkspace } from '@/pages/operations/SettingsWorkspacePanel';
import { AuthContext, AuthContextType } from '@/context/authContextDef';
import { ToastProvider } from '@/components/ui/Toast';
import { apiClient } from '@/services/api/client';

// @ts-expect-error React flag for act
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const show = async (answer: (url: string) => unknown) => {
  vi.spyOn(apiClient, 'get').mockImplementation(async (url: string) => answer(url) as never);
  const box = document.body.appendChild(document.createElement('div'));
  const auth = { user: { id: 'a', email: 'a@example.com', fullName: 'A', role: 'ADMIN', isActive: true } } as unknown as AuthContextType;
  await act(async () =>
    createRoot(box).render(
      <AuthContext.Provider value={auth}>
        <ToastProvider>
          <SettingsWorkspace />
        </ToastProvider>
      </AuthContext.Provider>
    )
  );
  return box;
};
const rest = (url: string) => {
  if (url.includes('gst-settings')) return new Promise(() => undefined);
  if (url.includes('health/ready')) return { service: 'x', status: 'healthy', environment: 'test', timestamp: '2027-01-01T00:00:00Z' };
  return {};
};

it('shows the real server figures and the saved errors', async () => {
  const box = await show((url) => {
    if (url.includes('telemetry/health'))
      return {
        cpu: { processCpuPercent: 7.5, cores: 2 },
        memory: { heapUsedMb: 91, heapTotalMb: 140, heapUsagePercent: 65 },
        database: { status: 'SLOW', latencyMs: 812, details: 'High latency' },
      };
    if (url.includes('telemetry/crashes')) return [{ id: '1', service_name: 'API', error_level: 'ERROR', message: 'Broken thing', created_at: '', resolved: false }];
    return rest(url);
  });
  for (const text of ['7.5%', '91 MB', '812 ms', 'Slow', '1 Incidents', 'Broken thing']) expect(box.textContent).toContain(text);
});

it('invents nothing when the server gives no figures', async () => {
  const box = await show((url) => {
    if (url.includes('telemetry')) throw new Error('no answer');
    return rest(url);
  });
  for (const text of ['1.2%', '48 MB', '18 ms', 'Healthy']) expect(box.textContent).not.toContain(text);
  expect(box.textContent).toContain('Not known');
});
