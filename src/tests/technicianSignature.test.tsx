import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechJob } from '@/services/technicianApi';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/*
 * jsdom has no canvas. This fake keeps the "ink" of each canvas as a list of points, so a data URL says exactly
 * what was on the canvas, and drawImage() puts it back.
 */
const ink = new WeakMap<HTMLCanvasElement, string[]>();
const inkOf = (canvas: HTMLCanvasElement) => {
  if (!ink.has(canvas)) ink.set(canvas, []);
  return ink.get(canvas)!;
};
const PREFIX = 'data:image/png;base64,';
const encode = (points: string[]) => PREFIX + btoa(JSON.stringify(points));
const decode = (url: string): string[] => JSON.parse(atob(url.slice(PREFIX.length)));

class FakeImage {
  onload: (() => void) | null = null;
  private url = '';
  get src() {
    return this.url;
  }
  set src(value: string) {
    this.url = value;
    queueMicrotask(() => this.onload?.());
  }
}

const DRAFT_KEY = 'pys_draft_report_sched-101';

const completeDraft = {
  reportNumber: 'REP-1',
  diagnosisFindings: 'Dirty coil',
  workPerformed: 'Jet washed',
  technicianRemarks: 'Cooling OK',
  customerRep: 'Asha',
};

const job: TechJob = {
  id: 'sched-101',
  schedule_number: 'SCH-2026-0001',
  status: 'SCHEDULED',
  scheduled_date: '2026-11-15',
  start_time: '10:00',
  end_time: '11:30',
  customers: { id: 'cust-101', name: 'Apex Towers Corp', phone: '9820011223' },
  sites: { id: 'site-101', site_name: 'Tower A', address: 'Sector 15', city: 'Navi Mumbai' },
  ac_assets: { id: 'asset-101', brand: 'Daikin', model_number: 'FTKF50', room_location: 'Server Room', tonnage: 2 },
};

describe('Technician report: customer signature', () => {
  let container: HTMLDivElement;
  let root: Root;
  let boxWidth: number;

  const flush = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    localStorage.setItem(DRAFT_KEY, JSON.stringify(completeDraft));
    boxWidth = 340;

    vi.stubGlobal('Image', FakeImage);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const points = inkOf(this);
      return {
        beginPath: () => {},
        moveTo: (x: number, y: number) => points.push(`M${x},${y}`),
        lineTo: (x: number, y: number) => points.push(`L${x},${y}`),
        stroke: () => {},
        clearRect: () => points.splice(0),
        drawImage: (img: FakeImage) => points.push(...decode(img.src)),
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      return encode(inkOf(this));
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ left: 0, top: 0, width: boxWidth, height: 140 }) as DOMRect,
    );
    vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({ schedule: job, existingReport: null });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const open = async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);
    });
    await flush();
  };

  const click = async (text: string) => {
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().includes(text));
    expect(button, `button "${text}"`).toBeDefined();
    act(() => button!.click());
    await flush();
  };

  const canvas = () => container.querySelector('canvas') as HTMLCanvasElement;

  const mouse = (type: string, x = 0, y = 0) =>
    act(() => {
      canvas().dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
    });

  const touch = (type: string, x?: number, y?: number) =>
    act(() => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: x === undefined ? [] : [{ clientX: x, clientY: y }] });
      canvas().dispatchEvent(event);
    });

  const sign = () => {
    mouse('mousedown', 10, 20);
    mouse('mousemove', 50, 60);
    mouse('mouseup', 50, 60);
  };

  const SIGNED = encode(['M10,20', 'L50,60']);

  const submit = async () => {
    const spy = vi.spyOn(technicianApi, 'submitFieldReport').mockResolvedValue({ id: 'r1', reportNumber: 'REP-1' });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(spy).toHaveBeenCalledTimes(1);
    return spy.mock.calls[0][0];
  };

  it('keeps the signature after going back to step 3, and shows it again on return', async () => {
    await open();
    await click('4. Sign');
    sign();
    await click('Back to Outcome');
    await click('4. Sign');

    expect(inkOf(canvas())).toEqual(['M10,20', 'L50,60']);
    const payload = await submit();
    expect(payload.signatureDataUrl).toBe(SIGNED);
    expect(payload.customerAcknowledgement).toBe('Digitally Signed by Customer on Field Device');
  });

  it('sends the signature when the report is submitted from another step', async () => {
    await open();
    await click('4. Sign');
    sign();
    await click('3. Outcome');

    expect((await submit()).signatureDataUrl).toBe(SIGNED);
  });

  it('Clear removes the image and the signed state, also after leaving step 4', async () => {
    await open();
    await click('4. Sign');
    sign();
    await click('Clear');
    await click('3. Outcome');
    await click('4. Sign');

    expect(inkOf(canvas())).toEqual([]);
    expect(container.textContent).toContain('Customer sign with finger here');
    const payload = await submit();
    expect(payload.signatureDataUrl).toBeNull();
    expect(payload.customerAcknowledgement).toBe('Confirmed on-site by Customer Representative');
  });

  it('a tap without a line is not a signature', async () => {
    await open();
    await click('4. Sign');
    mouse('mousedown', 10, 20);
    mouse('mouseup', 10, 20);

    expect((await submit()).signatureDataUrl).toBeNull();
  });

  it('works with a finger', async () => {
    await open();
    await click('4. Sign');
    touch('touchstart', 10, 20);
    touch('touchmove', 50, 60);
    touch('touchend');
    await click('3. Outcome');

    expect((await submit()).signatureDataUrl).toBe(SIGNED);
  });

  it('keeps a mouse signature that ends outside the box', async () => {
    await open();
    await click('4. Sign');
    mouse('mousedown', 10, 20);
    mouse('mousemove', 50, 60);
    act(() => {
      canvas().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    });
    await click('3. Outcome');

    expect((await submit()).signatureDataUrl).toBe(SIGNED);
  });

  it('scales the pen position when the box is 680 px wide', async () => {
    boxWidth = 680;
    await open();
    await click('4. Sign');
    mouse('mousedown', 100, 20);
    mouse('mousemove', 680, 60);
    mouse('mouseup', 680, 60);

    expect(inkOf(canvas())).toEqual(['M50,20', 'L340,60']);
  });

  it('never stretches the picture: the box keeps the shape of the image through a resize', async () => {
    await open();
    await click('4. Sign');
    sign();
    boxWidth = 640;
    act(() => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('orientationchange'));
    });

    expect([canvas().width, canvas().height]).toEqual([340, 140]);
    expect(canvas().style.height).toBe('auto');
    expect(canvas().style.aspectRatio).toBe('340 / 140');
    expect(inkOf(canvas())).toEqual(['M10,20', 'L50,60']);
  });

  it('saves the signature in the draft and restores it when the form is opened again', async () => {
    await open();
    await click('4. Sign');
    sign();
    await flush();
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).signature).toBe(SIGNED);

    act(() => root.unmount());
    container.remove();
    await open();
    await click('4. Sign');

    expect(inkOf(canvas())).toEqual(['M10,20', 'L50,60']);
    expect((await submit()).signatureDataUrl).toBe(SIGNED);
  });

  it('loads an old draft that has no signature', async () => {
    await open();
    await click('4. Sign');

    expect(container.textContent).toContain('Customer sign with finger here');
    const payload = await submit();
    expect(payload.customerRepresentative).toBe('Asha');
    expect(payload.signatureDataUrl).toBeNull();
  });

  it('still saves the rest of the draft when storage has no room for the signature', async () => {
    const realSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (value.includes('data:image/png')) throw new DOMException('full', 'QuotaExceededError');
      realSetItem.call(this, key, value);
    });
    await open();
    await click('4. Sign');
    sign();
    const name = container.querySelector('input[placeholder*="acknowledging"]') as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Meera');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).customerRep).toBe('Meera');
  });
});
