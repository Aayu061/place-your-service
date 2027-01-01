import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WarrantyVisitList } from '@/components/customers/WarrantyVisitList';
import { apiClient } from '@/services/api/client';

async function show() {
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  await act(async () => root.render(<WarrantyVisitList assetId="ac-1" />));
  return { text: () => box.textContent ?? '', close: () => act(() => root.unmount()) };
}

describe('WarrantyVisitList', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the date, type, technician and state of every free visit', async () => {
    const get = vi.spyOn(apiClient, 'get').mockResolvedValue({
      visits: [
        { id: '1', scheduleNumber: 'S1', visitNumber: 1, scheduledDate: '2027-03-13', plannedServiceType: 'DRY_SERVICE', status: 'ASSIGNED', technicianName: 'Test Technician' },
        { id: '2', scheduleNumber: 'S2', visitNumber: 2, scheduledDate: '2027-07-13', plannedServiceType: null, status: 'SCHEDULED', technicianName: null },
      ],
    } as never);
    const view = await show();
    expect(get).toHaveBeenCalledWith('/assets/ac-1/warranty-visits');
    expect(view.text()).toContain('Visit 1: 13 Mar 2027 (Dry), Test Technician');
    expect(view.text()).toContain('Visit 2: 13 Jul 2027');
    view.close();
  });

  it('says so when there are none or they cannot be loaded', async () => {
    vi.spyOn(apiClient, 'get').mockResolvedValueOnce({ visits: [] } as never);
    const none = await show();
    expect(none.text()).toContain('No warranty visits are planned');
    none.close();
    vi.spyOn(apiClient, 'get').mockRejectedValueOnce(new Error('offline'));
    const failed = await show();
    expect(failed.text()).toContain('could not be loaded');
    failed.close();
  });
});
