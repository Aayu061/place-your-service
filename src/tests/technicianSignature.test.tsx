import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechJob } from '@/services/technicianApi';
import { IDBObjectStore } from 'fake-indexeddb';
import { loadDraft, saveDraft } from '@/utils/reportDraftStore';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/*
 * jsdom has no canvas. This fake keeps the "ink" of each canvas as a list of points, so a data URL says exactly
 * what was on the canvas, and drawImage() puts it back. Like a real canvas it also keeps the current path:
 * stroke() paints the whole path, and clearRect() wipes the ink but not the path.
 */
const ink = new WeakMap<HTMLCanvasElement, string[]>();
const inkOf = (canvas: HTMLCanvasElement) => {
  if (!ink.has(canvas)) ink.set(canvas, []);
  return ink.get(canvas)!;
};
const paths = new WeakMap<HTMLCanvasElement, string[]>();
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
  let boxHeight: number;

  const flush = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    localStorage.setItem(DRAFT_KEY, JSON.stringify(completeDraft));
    technicianApi.setSession('t', { id: 'tech-1', technicianCode: 'T-1', name: 'T', phone: '1', email: 't@example.com', status: 'AVAILABLE' });
    freshPhoneStorage();
    boxWidth = 340;
    boxHeight = 140;

    vi.stubGlobal('Image', FakeImage);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const points = inkOf(this);
      if (!paths.has(this)) paths.set(this, []);
      const path = paths.get(this)!;
      return {
        beginPath: () => path.splice(0),
        moveTo: (x: number, y: number) => path.push(`M${x},${y}`),
        lineTo: (x: number, y: number) => path.push(`L${x},${y}`),
        stroke: () => points.push(...path.filter((p) => !points.includes(p))),
        clearRect: () => points.splice(0),
        drawImage: (img: FakeImage, x: number, y: number, width: number, height: number) => {
          const fills = x === 0 && y === 0 && width === this.width && height === this.height;
          points.push(...(fills ? decode(img.src) : [`wrong place ${x},${y} ${width}x${height}`]));
        },
      } as unknown as CanvasRenderingContext2D;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      return encode(inkOf(this));
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ left: 0, top: 0, width: boxWidth, height: boxHeight }) as DOMRect,
    );
    vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({ schedule: job, existingReport: null });
  });

  afterEach(async () => {
    act(() => root.unmount());
    container.remove();
    // Leaving the form saves: let that land before the next test takes fresh phone storage.
    await flush();
    vi.unstubAllGlobals();
  });

  // Longer than the wait before a save.
  const settle = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
  });
  const storedDraft = async () => (await loadDraft('tech-1', 'sched-101'))!.draft;
  // The phone holds a draft, as this version keeps it.
  const keep = async (extra: object) => {
    localStorage.clear();
    technicianApi.setSession('t', { id: 'tech-1', technicianCode: 'T-1', name: 'T', phone: '1', email: 't@example.com', status: 'AVAILABLE' });
    await saveDraft('tech-1', 'sched-101', { ...completeDraft, ...extra });
  };
  const fill = (refuse: (value: { signature?: string | null; customerRep?: string }) => boolean) => {
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, record: unknown, key?: Parameters<IDBObjectStore['put']>[1]) {
      if (refuse((record as { value: object }).value)) throw new DOMException('full', 'QuotaExceededError');
      return realPut.call(this, record, key);
    });
  };

  const open = async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={vi.fn()} />);
    });
    await flush();
    // The form reads the phone before it shows: wait for it, however busy the PC is.
    for (let i = 0; i < 200 && container.textContent?.includes('Loading appointment'); i++) await flush();
  };

  const click = async (text: string) => {
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim().includes(text));
    expect(button, `button "${text}"`).toBeDefined();
    act(() => button!.click());
    await flush();
  };

  const canvas = () => container.querySelector('canvas') as HTMLCanvasElement;

  // buttons: 1 = the main button is held down.
  const mouse = (type: string, x = 0, y = 0, buttons = type === 'mouseup' ? 0 : 1) =>
    act(() => {
      canvas().dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, buttons }));
    });

  const leave = () =>
    act(() => {
      canvas().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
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
    // The report is kept on the phone and the server asked before it is posted.
    await act(() => vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1)));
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
    leave();
    await click('3. Outcome');

    expect((await submit()).signatureDataUrl).toBe(SIGNED);
  });

  it('scales the pen position when the box is 680 x 280', async () => {
    boxWidth = 680;
    boxHeight = 280;
    await open();
    await click('4. Sign');
    mouse('mousedown', 100, 40);
    mouse('mousemove', 680, 120);
    mouse('mouseup', 680, 120);

    expect(inkOf(canvas())).toEqual(['M50,20', 'L340,60']);
  });

  it('saves the signature in the draft and restores it when the form is opened again', async () => {
    await open();
    await click('4. Sign');
    sign();
    await settle();
    expect((await storedDraft()).signature).toBe(SIGNED);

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
    fill((value) => Boolean(value.signature));
    await open();
    await click('4. Sign');
    sign();
    typeName('Meera');
    await settle();

    expect((await storedDraft()).customerRep).toBe('Meera');
    expect(container.textContent).toContain('Not saved on this phone');
  });

  function typeName(value: string) {
    const name = container.querySelector('input[placeholder*="acknowledging"]') as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, value);
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  // Release outside the box, so no mouseup arrives, then come back without a button pressed.
  const signAndReleaseOutside = () => {
    mouse('mousedown', 10, 20);
    mouse('mousemove', 50, 60);
    leave();
  };

  it('does not draw when the mouse comes back without a button after a release outside', async () => {
    await open();
    await click('4. Sign');
    signAndReleaseOutside();
    mouse('mousemove', 90, 100, 0);
    leave();

    expect(inkOf(canvas())).toEqual(['M10,20', 'L50,60']);
    expect((await submit()).signatureDataUrl).toBe(SIGNED);
  });

  it('never sends a cleared signature after a release outside the box', async () => {
    await open();
    await click('4. Sign');
    signAndReleaseOutside();
    await click('Clear');
    mouse('mousemove', 90, 100, 0);
    leave();

    expect(inkOf(canvas())).toEqual([]);
    const payload = await submit();
    expect(payload.signatureDataUrl).toBeNull();
    expect(payload.customerAcknowledgement).toBe('Confirmed on-site by Customer Representative');
  });

  it('Clear ends the stroke and forgets the old path', async () => {
    await open();
    await click('4. Sign');
    signAndReleaseOutside();
    await click('Clear');
    mouse('mousemove', 90, 100);
    leave();

    expect(inkOf(canvas())).toEqual([]);
    expect((await submit()).signatureDataUrl).toBeNull();
  });

  it('removes a cleared signature from the draft even when the new draft does not fit', async () => {
    await keep({ signature: SIGNED });
    await open();
    await click('4. Sign');
    fill((value) => value.customerRep === 'Meera' && Boolean(value.signature));
    typeName('Meera');
    await click('Clear');
    await settle();

    expect((await storedDraft()).signature ?? null).toBeNull();
  });

  it('keeps the stored signature when storage is full but the signature has not changed', async () => {
    await keep({ signature: SIGNED });
    await open();
    await click('4. Sign');
    fill(() => true);
    typeName('Meera');
    await settle();

    expect((await storedDraft()).signature).toBe(SIGNED);
  });

  it('Discard Draft also clears the signature, and does not save the draft again', async () => {
    await keep({ signature: SIGNED });
    await open();
    await click('4. Sign');
    await click('Discard Draft');
    await click('Yes, discard');
    await settle();
    await click('4. Sign');

    expect(await loadDraft('tech-1', 'sched-101')).toBeNull();
    expect(inkOf(canvas())).toEqual([]);
    expect(container.textContent).toContain('Customer sign with finger here');
  });

  describe('a report already on the server', () => {
    const report = (signature: string | null) => ({
      schedule: job,
      existingReport: { id: 'r1', report_number: 'REP-1', customer_signature_url: signature },
    });

    it('shows as digitally signed, sends nothing and keeps the picture out of the draft', async () => {
      vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue(report(SIGNED) as never);
      const spy = vi.spyOn(technicianApi, 'submitFieldReport');
      await open();

      expect(container.textContent).toContain('Digitally Signed on Field Device');
      expect(container.querySelector('form')).toBeNull();
      expect(spy).not.toHaveBeenCalled();
      await settle();
      expect(await loadDraft('tech-1', 'sched-101')).toBeNull();
    });

    it('does not show as signed because of an old draft', async () => {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...completeDraft, signature: SIGNED }));
      vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue(report(null) as never);
      await open();

      expect(container.textContent).toContain('Verified On-Site');
      expect(container.textContent).not.toContain('Digitally Signed on Field Device');
    });
  });
});
