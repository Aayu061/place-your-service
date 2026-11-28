import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';

// @ts-expect-error React 19 act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

import { billGstPayload, parseRates, previewBillGst, type BillGstValue, type GstSettings } from '@/utils/billGst';
import { BillGstFields } from '@/components/payments/BillGstFields';
import { GstSettingsCard } from '@/components/payments/GstSettingsCard';
import { ToastProvider } from '@/components/ui/Toast';
import { ThemeProvider } from '@/context/ThemeContext';
import { operationsApi } from '@/services/operationsApi';

const SETTINGS: GstSettings = {
  homeStateCode: '27',
  allowedRates: [5, 12, 18, 28],
  defaults: {
    SERVICE: { treatment: 'INCLUSIVE', ratePercent: 18 },
    AMC: { treatment: 'INCLUSIVE', ratePercent: 18 },
    OTHER: { treatment: 'INCLUSIVE', ratePercent: 18 },
  },
};

describe('previewBillGst: the same arithmetic as the server (server/tests/gstDomain.test.ts)', () => {
  it('18% included, within the state', () => {
    expect(previewBillGst(1180, 'INCLUSIVE', 18, 'INTRA')).toEqual({ taxable: 1000, cgst: 90, sgst: 90, igst: 0, total: 1180 });
  });
  it('18% added on 1000', () => {
    expect(previewBillGst(1000, 'EXCLUSIVE', 18, 'INTRA')).toEqual({ taxable: 1000, cgst: 90, sgst: 90, igst: 0, total: 1180 });
  });
  it('28% added, another state: IGST', () => {
    expect(previewBillGst(4499.5, 'EXCLUSIVE', 28, 'INTER')).toEqual({ taxable: 4499.5, cgst: 0, sgst: 0, igst: 1259.86, total: 5759.36 });
  });
  it('no GST and an empty amount', () => {
    expect(previewBillGst(750, 'NONE', 18, 'INTRA')).toEqual({ taxable: 750, cgst: 0, sgst: 0, igst: 0, total: 750 });
    expect(previewBillGst(NaN, 'INCLUSIVE', 18, 'INTRA')).toBeNull();
    expect(previewBillGst(0, 'INCLUSIVE', 18, 'INTRA')).toBeNull();
  });
});

describe('billGstPayload and parseRates', () => {
  it('leaves the supply out when it comes from the customer state, and sends only NONE for no GST', () => {
    expect(billGstPayload({ treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'AUTO' })).toEqual({ treatment: 'INCLUSIVE', ratePercent: 18 });
    expect(billGstPayload({ treatment: 'EXCLUSIVE', ratePercent: 12, supplyType: 'INTER' })).toEqual({ treatment: 'EXCLUSIVE', ratePercent: 12, supplyType: 'INTER' });
    expect(billGstPayload({ treatment: 'NONE', ratePercent: 18, supplyType: 'INTRA' })).toEqual({ treatment: 'NONE' });
  });
  it('reads a list of rates', () => {
    expect(parseRates('18, 5 12,28')).toEqual([5, 12, 18, 28]);
    expect(parseRates('18, abc')).toBeNull();
    expect(parseRates('0')).toBeNull();
    expect(parseRates('')).toBeNull();
  });
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('BillGstFields', () => {
  it('shows the split for the chosen GST and hides the rate for a bill without GST', async () => {
    let value: BillGstValue = { treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'INTRA' };
    const onChange = vi.fn((v: BillGstValue) => (value = v));
    const render = () => root.render(<BillGstFields idPrefix="t" settings={SETTINGS} value={value} amount={1180} onChange={onChange} />);
    act(render);
    expect(container.textContent).toContain('CGST ₹90.00 + SGST ₹90.00');
    expect(container.querySelector('#t-gst-rate')).not.toBeNull();

    const select = container.querySelector('#t-gst-treatment') as HTMLSelectElement;
    act(() => {
      select.value = 'NONE';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalled();
    act(render);
    expect(container.querySelector('#t-gst-rate')).toBeNull();
    expect(container.textContent).toContain('no GST');
  });

  it('only offers the allowed rates', () => {
    act(() => root.render(<BillGstFields idPrefix="t" settings={SETTINGS} value={{ treatment: 'INCLUSIVE', ratePercent: 18, supplyType: 'AUTO' }} amount={100} onChange={() => {}} />));
    const options = Array.from((container.querySelector('#t-gst-rate') as HTMLSelectElement).options).map((o) => o.value);
    expect(options).toEqual(['5', '12', '18', '28']);
  });
});

describe('GstSettingsCard', () => {
  const renderCard = async (canEdit: boolean) => {
    act(() =>
      root.render(
        <ThemeProvider>
          <ToastProvider>
            <GstSettingsCard canEdit={canEdit} />
          </ToastProvider>
        </ThemeProvider>
      )
    );
    await flush();
  };

  it('staff see the settings read-only', async () => {
    vi.spyOn(operationsApi, 'getGstSettings').mockResolvedValue(SETTINGS);
    await renderCard(false);
    expect((container.querySelector('#gst-rates') as HTMLInputElement).disabled).toBe(true);
    expect(container.textContent).toContain('Only an admin can change these.');
  });

  it('an admin saves; a default rate outside the allowed list is refused before sending', async () => {
    vi.spyOn(operationsApi, 'getGstSettings').mockResolvedValue(SETTINGS);
    const update = vi.spyOn(operationsApi, 'updateGstSettings').mockImplementation(async (b) => b);
    await renderCard(true);

    const rates = container.querySelector('#gst-rates') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(rates, '5, 12');
      rates.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(update).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/not in the allowed rates/);

    act(() => {
      setter.call(rates, '5, 12, 18, 28');
      rates.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(update).toHaveBeenCalledWith(SETTINGS);
  });
});
