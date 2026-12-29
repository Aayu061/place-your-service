import { describe, it, expect, vi, beforeEach, afterEach, MockInstance } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { IDBObjectStore } from 'fake-indexeddb';
import { TechnicianServiceReportForm } from '@/pages/technician/TechnicianServiceReportForm';
import { technicianApi, TechFieldReportPayload, TechJob, TechUser } from '@/services/technicianApi';
import { ApiError } from '@/services/api/client';
import * as media from '@/utils/mediaUpload';
import {
  addToDraft, deleteDraft, deleteExpiredDrafts, hasSaveFailed, loadDraft, saveDraft, techStore, ReportDraft,
} from '@/utils/reportDraftStore';
import { listWaitingReports, queueReport, removeWaitingReport, sendReport } from '@/utils/reportOutbox';
import { forgetPhotoUploads, uploadPhoto } from '@/utils/photoUploads';
import { freshPhoneStorage } from './draftTestEnv';

// @ts-expect-error global React flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const techA: TechUser = { id: 'tech-A', technicianCode: 'TECH-0001', name: 'Asha', phone: '1', email: 'a@example.com', status: 'AVAILABLE' };
const techB: TechUser = { ...techA, id: 'tech-B', technicianCode: 'TECH-0002', name: 'Bina' };
const signIn = (tech: TechUser) => technicianApi.setSession(`token-${tech.id}`, tech);

const job: TechJob = {
  id: 'sched-101',
  schedule_number: 'SCH-1',
  status: 'SCHEDULED',
  scheduled_date: '2026-11-15',
  start_time: '10:00',
  end_time: '11:30',
  customers: { id: 'c', name: 'Apex Towers', phone: '1' },
  ac_assets: { id: 'a', brand: 'Daikin', model_number: 'F', room_location: 'Room' },
};

/** Stands in for the browser's XMLHttpRequest: each send waits to be answered, unless `behave` answers it. */
class FakeXhr {
  static all: FakeXhr[] = [];
  static behave: (xhr: FakeXhr) => void = () => {};
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  status = 0;
  responseText = '';
  timeout = 0;
  url = '';
  method = '';
  body: unknown;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader() {}
  aborted = false;
  abort() { this.aborted = true; this.onabort?.(); }
  send(body: unknown) {
    this.body = body;
    FakeXhr.all.push(this);
    FakeXhr.behave(this);
  }
  respond(status: number, body = '') { this.status = status; this.responseText = body; this.onload?.(); }
  progress(loaded: number, total: number) { this.upload.onprogress?.({ lengthComputable: true, loaded, total }); }
}
const answerAll = (status = 200, body = '') => (xhr: FakeXhr) => queueMicrotask(() => xhr.respond(status, body));
const cutLine = (xhr: FakeXhr) => queueMicrotask(() => xhr.onerror?.());

const viewLink = (path: string, token = 'v') =>
  `https://x.supabase.co/storage/v1/object/sign/service-report-media/${path}?token=${token}`;
const isLink = (value: unknown) => typeof value === 'string' && value.startsWith('https://');

let links = 0;
let getJob: MockInstance<typeof technicianApi.getJobDetail>;
let post: MockInstance<typeof technicianApi.submitFieldReport>;
let uploadUrl: MockInstance<typeof technicianApi.createMediaUploadUrl>;
let signedUrl: MockInstance<typeof technicianApi.getMediaSignedUrl>;

const jpeg = (text: string) => `data:image/jpeg;base64,${btoa(text)}`;
const payload = (over: Partial<TechFieldReportPayload> = {}): TechFieldReportPayload => ({
  scheduleId: 'sched-101', manualReportNumber: 'REP-7', reportedVisitDate: '2026-11-15', startTime: '10:00',
  endTime: '11:30', serviceExecutionType: 'DRY_SERVICE', primaryOutcome: 'COMPLETED', technicianRemarks: 'Fine',
  customerRepresentative: 'Meera', customerAcknowledgement: 'ok', assets: [], items: [], ...over,
});
const queue = (over: Partial<TechFieldReportPayload> = {}) => queueReport('tech-A', payload(over), 'Apex Towers');
const send = (manual = false) => sendReport('tech-A', 'sched-101', { manual });
const waiting = async () => (await listWaitingReports('tech-A'))[0] ?? null;
const posted = () => post.mock.calls[0][0];
const storedDraft = () => techStore<Record<string, unknown>>('drafts').get('tech-A', 'sched-101').then((r) => r?.value);

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  freshPhoneStorage();
  forgetPhotoUploads();
  signIn(techA);
  FakeXhr.all = [];
  FakeXhr.behave = answerAll();
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  links = 0;
  getJob = vi.spyOn(technicianApi, 'getJobDetail').mockResolvedValue({ schedule: job, existingReport: null, suggestedReportNumber: 'REP-1' });
  post = vi.spyOn(technicianApi, 'submitFieldReport').mockResolvedValue({ id: 'r1', reportNumber: 'REP-7' });
  uploadUrl = vi.spyOn(technicianApi, 'createMediaUploadUrl').mockImplementation(async (body) => {
    const path = `${body.scope}/2026-11-15/sched-101/${++links}.jpg`;
    return { bucket: 'b', path, signedUrl: `https://x.supabase.co/put/${links}`, token: 't', expiresInSeconds: 7200 };
  });
  signedUrl = vi.spyOn(technicianApi, 'getMediaSignedUrl').mockImplementation(async (path) => ({ signedUrl: viewLink(path) }));
  vi.spyOn(media, 'compressImageFileToJpeg').mockImplementation(
    async (file) => new Blob([`small ${(file as File).name}`], { type: 'image/jpeg' }),
  );
});

// ---------------------------------------------------------------------------------------------------------------

let container: HTMLDivElement;
let root: Root | null = null;
const flush = (ms = 30) => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
});
const openForm = async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<TechnicianServiceReportForm scheduleId="sched-101" onBack={vi.fn()} onSuccess={onSuccess} />));
  await flush();
  for (let i = 0; i < 100 && container.textContent?.includes('Loading appointment'); i++) await flush();
};
const unmount = async () => {
  if (!root) return;
  act(() => root!.unmount());
  root = null;
  container.remove();
  await flush();
};
const onSuccess = vi.fn();
afterEach(async () => {
  await unmount();
  onSuccess.mockReset();
  vi.unstubAllGlobals();
});

const buttons = (text: string) =>
  Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim().includes(text));
const click = async (text: string) => {
  const button = buttons(text)[0];
  expect(button, `button "${text}"`).toBeDefined();
  act(() => button.click());
  await flush();
  await flush();
};
const choose = async (slot: 'before' | 'after' = 'before', name = `${slot}.jpg`) => {
  await click('2. Check');
  const input = container.querySelector(`input[data-photo="${slot}"]`) as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], name, { type: 'image/jpeg' })] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
  await flush();
};
const picture = (slot: 'Before' | 'After' = 'Before') =>
  container.querySelector(`img[alt="${slot} Service"]`)?.getAttribute('src') ?? null;
const submitForm = async () => {
  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush(200);
};
const complete: ReportDraft = {
  reportNumber: 'REP-7', customerRep: 'Meera', diagnosisFindings: 'Dirty coil', workPerformed: 'Jet washed',
  technicianRemarks: 'Cooling OK',
};
const online = (value: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);

// ---------------------------------------------------------------------------------------------------------------

describe('the upload helper', () => {
  const upload = (onProgress?: (percent: number) => void) =>
    media.uploadFieldMediaFile({
      file: new Blob(['abc'], { type: 'image/jpeg' }), prepared: true, scope: 'before-photo',
      entityRef: 'sched-101', portal: 'tech', onProgress,
    });

  it('shows the percent and returns a link', async () => {
    FakeXhr.behave = () => {};
    const seen: number[] = [];
    const done = upload((p) => seen.push(p));
    await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(1));
    FakeXhr.all[0].progress(40, 100);
    FakeXhr.all[0].progress(100, 100);
    FakeXhr.all[0].respond(200);

    expect(await done).toBe(viewLink('before-photo/2026-11-15/sched-101/1.jpg'));
    expect(seen).toEqual([40, 100]);
    expect(FakeXhr.all[0].method).toBe('PUT');
  });

  it('has a time limit, tries 3 more times and then fails', async () => {
    FakeXhr.behave = (xhr) => queueMicrotask(() => xhr.ontimeout?.());
    await expect(upload()).rejects.toMatchObject({ statusCode: 0 });
    expect(FakeXhr.all).toHaveLength(4);
    expect(FakeXhr.all[0].timeout).toBeGreaterThan(0);
    // Each try gets a new link.
    expect(uploadUrl).toHaveBeenCalledTimes(4);
  });

  it.each([500, 503])('%i is tried 3 more times', async (status) => {
    FakeXhr.behave = answerAll(status);
    await expect(upload()).rejects.toMatchObject({ statusCode: status });
    expect(FakeXhr.all).toHaveLength(4);
  });

  it('a refusal is not tried again, and keeps the server’s reason', async () => {
    FakeXhr.behave = answerAll(415, JSON.stringify({ statusCode: '415', message: 'mime type not supported' }));
    await expect(upload()).rejects.toMatchObject({ statusCode: 415, message: 'mime type not supported' });
    expect(FakeXhr.all).toHaveLength(1);
  });

  it('an expired link is asked for again, once', async () => {
    const expired = JSON.stringify({ statusCode: '403', error: 'Unauthorized', message: '"exp" claim timestamp check failed' });
    FakeXhr.behave = (xhr) => queueMicrotask(() => (FakeXhr.all.length === 1 ? xhr.respond(400, expired) : xhr.respond(200)));
    await upload();
    expect(FakeXhr.all.map((x) => x.url)).toEqual(['https://x.supabase.co/put/1', 'https://x.supabase.co/put/2']);

    FakeXhr.all = [];
    FakeXhr.behave = answerAll(400, expired);
    await expect(upload()).rejects.toMatchObject({ statusCode: 400 });
    expect(FakeXhr.all).toHaveLength(2);
  });
});

describe('a photo in the form', () => {
  it('shows at once, with the percent, and is on the phone while it uploads', async () => {
    FakeXhr.behave = () => {};
    await openForm();
    await choose();

    expect(picture()).toBe(jpeg('small before.jpg'));
    expect((await storedDraft())!.beforePhoto).toBeInstanceOf(Blob);
    act(() => FakeXhr.all[0].progress(40, 100));
    expect(container.textContent).toContain('Uploading 40%');

    act(() => FakeXhr.all[0].respond(200));
    await flush(600);
    expect(container.textContent).toContain('Uploaded');
    // The picture stays the one on the phone, and the draft keeps it until the report is sent.
    expect(picture()).toBe(jpeg('small before.jpg'));
    expect((await storedDraft())!.beforePhoto).toBeInstanceOf(Blob);
  });

  it('the form is left while the photo is still being read: it is in the draft all the same', async () => {
    let shrunk!: (blob: Blob) => void;
    vi.spyOn(media, 'compressImageFileToJpeg').mockReturnValue(new Promise((resolve) => { shrunk = resolve; }));
    await openForm();
    await choose();
    await unmount();
    await act(async () => shrunk(new Blob(['late'], { type: 'image/jpeg' })));
    await flush(100);

    expect((await loadDraft('tech-A', 'sched-101'))?.draft.beforePhoto).toBe(jpeg('late'));
  });

  it('says it failed after 3 retries, and "Try again" uploads it', async () => {
    FakeXhr.behave = cutLine;
    await openForm();
    await choose();
    await flush(100);
    expect(FakeXhr.all).toHaveLength(4);
    expect(container.textContent).toContain('Not uploaded');
    expect(buttons('Try again')[0].style.minHeight).toBe('44px');

    FakeXhr.behave = answerAll();
    await click('Try again');
    expect(container.textContent).toContain('Uploaded');
  });

  it('a refused photo shows the reason, and can be removed', async () => {
    FakeXhr.behave = answerAll(415, JSON.stringify({ message: 'mime type not supported' }));
    await openForm();
    await choose();
    expect(container.textContent).toContain('Not uploaded: mime type not supported');
    expect(FakeXhr.all).toHaveLength(1);

    await click('Remove photo');
    await flush(600);
    expect(picture()).toBeNull();
    expect(await storedDraft()).toBeUndefined();
  });

  it('without internet it waits, and uploads when the internet is back', async () => {
    const net = online(false);
    await openForm();
    await choose();
    expect(container.textContent).toContain('Waiting: no internet');
    expect(FakeXhr.all).toHaveLength(0);
    expect((await storedDraft())!.beforePhoto).toBeInstanceOf(Blob);

    net.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await flush(100);
    expect(container.textContent).toContain('Uploaded');
  });

  it('removed while it uploads: it does not come back', async () => {
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await click('Remove photo');
    await act(async () => { FakeXhr.all[0].respond(200); });
    await flush(600);

    expect(picture()).toBeNull();
    expect((await loadDraft('tech-A', 'sched-101'))?.draft.beforePhoto ?? null).toBeNull();
  });

  it('Submit while it uploads: one post afterwards, with the link, and no "changed"', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await click('4. Sign');
    await submitForm();

    expect(post).not.toHaveBeenCalled();
    await flush();
    expect(container.textContent).toContain('Waiting for 1 photo');
    await act(async () => { FakeXhr.all[0].respond(200); });
    await flush(600);

    expect(post).toHaveBeenCalledTimes(1);
    expect(isLink(posted().beforePhotoUrl)).toBe(true);
    expect(FakeXhr.all).toHaveLength(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(await waiting()).toBeNull();
    expect(await storedDraft()).toBeUndefined();
  });

  it('two photos: the card counts them down', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    FakeXhr.behave = () => {};
    await openForm();
    await choose('before');
    await choose('after');
    await click('4. Sign');
    await submitForm();
    await flush();
    expect(container.textContent).toContain('Waiting for 2 photos');

    await act(async () => { FakeXhr.all[0].respond(200); });
    await flush(200);
    expect(container.textContent).toContain('Waiting for 1 photo.');
    await act(async () => { FakeXhr.all[1].respond(200); });
    await flush(400);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('uploaded after Submit: the report is not "changed"', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const net = online(false);
    getJob.mockResolvedValueOnce({ schedule: job, existingReport: null, suggestedReportNumber: 'REP-1' })
      .mockRejectedValue(new ApiError(0, 'NETWORK_ERROR', 'Failed to fetch'));
    await openForm();
    await choose();
    await click('4. Sign');
    await submitForm();
    expect((await waiting())!.state).toBe('waiting');

    net.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await flush(200);
    expect(FakeXhr.all).toHaveLength(1);
    expect((await waiting())!.state).toBe('waiting');
  });

  it('removed after Submit: the report is "changed" and nothing is posted', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await click('4. Sign');
    await submitForm();
    await click('2. Check');
    await click('Remove photo');
    await act(async () => { FakeXhr.all[0].respond(200); });
    await flush(400);

    expect(post).not.toHaveBeenCalled();
    expect((await waiting())!.state).toBe('changed');
  });

  it('a phone with no room left says so, and the photo is still uploaded and sent', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, record: unknown) {
      const value = (record as { value: { beforePhoto?: unknown } }).value;
      if (value.beforePhoto) throw new DOMException('full', 'QuotaExceededError');
      return realPut.call(this, record);
    });
    await openForm();
    await choose();
    await flush(600);
    expect(container.textContent).toContain('the phone’s storage is full');
    expect(container.textContent).toContain('Uploaded');

    await click('4. Sign');
    await submitForm();
    expect(post).toHaveBeenCalledTimes(1);
    expect(isLink(posted().beforePhotoUrl)).toBe(true);
  });

  it('an old link in a draft that no longer opens is asked for again, to show it', async () => {
    const old = viewLink('before-photo/2026-11-01/sched-101/old.jpg', 'gone');
    await saveDraft('tech-A', 'sched-101', { ...complete, beforePhoto: old });
    await openForm();
    await click('2. Check');
    await act(async () => { container.querySelector('img[alt="Before Service"]')!.dispatchEvent(new Event('error')); });
    await flush();

    expect(signedUrl).toHaveBeenCalledWith('before-photo/2026-11-01/sched-101/old.jpg');
    expect(picture()).toBe(viewLink('before-photo/2026-11-01/sched-101/old.jpg'));
    expect(FakeXhr.all).toHaveLength(0);
  });
});

describe('sending uploads what is missing first', () => {
  it('offline, then online: the photo is uploaded and then the report is posted', async () => {
    await queue({ beforePhotoUrl: jpeg('one') });
    getJob.mockRejectedValueOnce(new ApiError(0, 'NETWORK_ERROR', 'Failed to fetch'));
    await send();
    expect(FakeXhr.all).toHaveLength(0);

    post.mockImplementation(async () => {
      expect(FakeXhr.all).toHaveLength(1);
      return { id: 'r1', reportNumber: 'REP-7' };
    });
    expect((await send()).kind).toBe('sent');
    expect(isLink(posted().beforePhotoUrl)).toBe(true);
  });

  it('after the app was closed and opened: the upload is not done twice', async () => {
    await queue({ beforePhotoUrl: jpeg('one'), afterPhotoUrl: jpeg('two') });
    post.mockRejectedValueOnce(new ApiError(503, 'X', 'x'));
    await send();
    expect(FakeXhr.all).toHaveLength(2);

    forgetPhotoUploads(); // what the page knew is gone; the phone remembers
    expect((await send()).kind).toBe('sent');
    expect(FakeXhr.all).toHaveLength(2);
    expect(isLink(post.mock.calls[1][0].afterPhotoUrl)).toBe(true);
  });

  it('a link older than a few minutes is made new before it goes into the report', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000);
    await queue({ beforePhotoUrl: jpeg('one') });
    post.mockRejectedValueOnce(new ApiError(503, 'X', 'x'));
    await send();
    clock.mockReturnValue(1_000_000_000_000 + 3 * 60 * 60 * 1000);
    signedUrl.mockImplementation(async (path) => ({ signedUrl: viewLink(path, 'new') }));
    await send();

    expect(post.mock.calls[1][0].beforePhotoUrl).toContain('token=new');
    expect(FakeXhr.all).toHaveLength(1);
  });

  it('two senders at once: one upload, one post', async () => {
    await queue({ beforePhotoUrl: jpeg('one') });
    await Promise.all([send(), send()]);
    expect(FakeXhr.all).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('submitted again with a photo while the server is asked: that photo is uploaded before the post', async () => {
    await queue();
    getJob.mockImplementationOnce(async () => {
      await queue({ beforePhotoUrl: jpeg('late') });
      return { schedule: job, existingReport: null, suggestedReportNumber: 'REP-1' };
    });
    expect((await send()).kind).toBe('sent');
    expect(post).toHaveBeenCalledTimes(1);
    expect(isLink(posted().beforePhotoUrl)).toBe(true);
  });

  it('a refused photo stops the report and is named', async () => {
    FakeXhr.behave = answerAll(415, JSON.stringify({ message: 'mime type not supported' }));
    await queue({ afterPhotoUrl: jpeg('two') });
    await send();

    expect(post).not.toHaveBeenCalled();
    const report = (await waiting())!;
    expect(report.state).toBe('refused');
    expect(report.reason).toContain('The after photo could not be uploaded: mime type not supported');
    expect(report.reason).toContain('remove the photo');
    expect(report.payload.afterPhotoUrl).toBe(jpeg('two'));
  });

  it('an unreadable photo stops the report and is named', async () => {
    await queue({ beforePhotoUrl: 'data:image/jpeg;base64,@@@' });
    await send();
    expect(post).not.toHaveBeenCalled();
    expect((await waiting())!).toMatchObject({ state: 'refused' });
    expect((await waiting())!.reason).toContain('before photo');
  });

  it('a photo that gets no answer is tried again later', async () => {
    FakeXhr.behave = cutLine;
    await queue({ beforePhotoUrl: jpeg('one') });
    await send();
    expect(await waiting()).toMatchObject({ state: 'waiting', unsure: false });
    expect((await waiting())!.reason).toContain('photo');
    expect(post).not.toHaveBeenCalled();
  });

  it('two photos and a signature: the request stays well below 1 MB', async () => {
    const big = (letter: string) => `data:image/jpeg;base64,${letter.repeat(900_000)}`;
    await queue({
      beforePhotoUrl: big('A'), afterPhotoUrl: big('B'),
      signatureDataUrl: `data:image/png;base64,${'C'.repeat(30_000)}`,
    });
    expect((await send()).kind).toBe('sent');
    const body = JSON.stringify(posted());
    expect(body.length).toBeLessThan(100_000);
    expect(body).not.toContain('data:image/jpeg');
    expect(posted().signatureDataUrl).toContain('data:image/png');
  });

  it('nothing is uploaded or sent for another technician', async () => {
    await queue({ beforePhotoUrl: jpeg('one') });
    signIn(techB);
    await send();
    expect(uploadUrl).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('someone else signs in while a photo uploads: not posted, kept as it was', async () => {
    FakeXhr.behave = (xhr) => queueMicrotask(() => { signIn(techB); xhr.respond(200); });
    await queue({ beforePhotoUrl: jpeg('one'), afterPhotoUrl: jpeg('two') });
    await send();

    expect(post).not.toHaveBeenCalled();
    expect(uploadUrl).toHaveBeenCalledTimes(1);
    expect(signedUrl).not.toHaveBeenCalled();
    expect(await waiting()).toMatchObject({ state: 'waiting' });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Fix round 1

/** A photo that takes as long to shrink as the test says. */
const slowShrink = () => {
  const waiting: { done: (text: string) => void; fail: () => void }[] = [];
  vi.spyOn(media, 'compressImageFileToJpeg').mockImplementation(
    () => new Promise<Blob>((resolve, reject) => {
      waiting.push({
        done: (text) => resolve(new Blob([text], { type: 'image/jpeg' })),
        fail: () => reject(new Error('decode')),
      });
    }),
  );
  return waiting;
};
const settle = async (work: () => void, ms = 200) => {
  await act(async () => work());
  await flush(ms);
};
/** Only the reads of one store fail. */
const breakReads = (store: string) => {
  const real = IDBObjectStore.prototype.get;
  return vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
    if (this.name === store) throw new DOMException('x', 'UnknownError');
    return real.call(this, key);
  });
};
const markers = () => Object.keys(localStorage).filter((k) => k.startsWith('pys_photo_'));
const lost = (slot: 'before' | 'after' = 'before') => `No ${slot} photo was saved. If you took one, take it again.`;
const closeApp = async () => {
  await unmount();
  forgetPhotoUploads();
};
const discardDraft = async () => {
  await click('Discard Draft');
  const confirm = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('Yes, discard'))!;
  act(() => confirm.click());
  await flush(200);
};
const submitButton = () => container.querySelector('button[type="submit"]') as HTMLButtonElement | null;

describe('a photo chosen after Submit (I1)', () => {
  it('confirmed while the photo is shrunk: the form stays, says so, and keeps the photo', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    let answer!: () => void;
    post.mockReturnValueOnce(new Promise((r) => { answer = () => r({ id: 'r1', reportNumber: 'REP-7' }); }));
    const shrink = slowShrink();
    await openForm();
    await click('4. Sign');
    await submitForm();
    await choose('after');
    await settle(answer);

    expect(onSuccess).not.toHaveBeenCalled();
    expect(container.textContent).toContain('not sent');
    await settle(() => shrink[0].done('late'), 600);
    expect(picture('After')).toBe(jpeg('late'));
    expect((await loadDraft('tech-A', 'sched-101'))?.draft.afterPhoto).toBe(jpeg('late'));
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('a draft that cannot be read is never replaced (I2)', () => {
  it('the late photo is not written over it, and the failure is noted', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const broken = breakReads('drafts');
    await addToDraft('tech-A', 'sched-101', { beforePhoto: jpeg('late') });
    expect(hasSaveFailed()).toBe(true);
    broken.mockRestore();
    expect(await storedDraft()).toEqual(complete);
    await deleteDraft('tech-A', 'sched-101');
  });

  it('a late photo joins the draft and marks the waiting report', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await queue();
    await addToDraft('tech-A', 'sched-101', { beforePhoto: jpeg('late') });
    expect((await loadDraft('tech-A', 'sched-101'))?.draft).toMatchObject({ ...complete, beforePhoto: jpeg('late') });
    expect(await waiting()).toMatchObject({ state: 'changed', draftAhead: true });
  });

  it('a given up report arrives and the draft cannot be read: it is taken as newer, not deleted', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    let answer!: () => void;
    post.mockReturnValueOnce(new Promise((r) => { answer = () => r({ id: 'r1', reportNumber: 'REP-7' }); }));
    await openForm();
    await click('4. Sign');
    await submitForm();
    await act(async () => { await removeWaitingReport('tech-A', 'sched-101'); });
    const broken = breakReads('drafts');
    await settle(answer);
    broken.mockRestore();

    expect(onSuccess).not.toHaveBeenCalled();
    expect(await storedDraft()).toBeDefined();
  });
});

describe('a photo lost before it was saved is named (I3)', () => {
  it('the app closed while it was shrunk: the next form says to take it again, until it is taken', async () => {
    slowShrink();
    await openForm();
    await choose();
    await closeApp();
    vi.spyOn(media, 'compressImageFileToJpeg').mockResolvedValue(new Blob(['again'], { type: 'image/jpeg' }));
    await openForm();
    expect(container.textContent).toContain(lost());

    await choose();
    await flush(200);
    expect(container.textContent).not.toContain(lost());
    expect(markers()).toEqual([]);
  });

  const snap = async (slot: 'before' | 'after' = 'before') => {
    await click('2. Check');
    await click(slot === 'before' ? 'Snap Before' : 'Snap After');
  };
  const cameraClosed = async () => {
    const input = container.querySelector('input[data-photo="before"]')!;
    await settle(() => input.dispatchEvent(new Event('cancel', { bubbles: true })));
  };

  it('the app killed while the camera is open: said when it is opened again', async () => {
    await openForm();
    await snap();
    expect(container.textContent).not.toContain(lost());
    await closeApp();
    await openForm();
    expect(container.textContent).toContain(lost());
  });

  it('the camera closed without a photo: nothing to say', async () => {
    await openForm();
    await snap();
    expect(markers()).toHaveLength(1);
    await cameraClosed();
    expect(markers()).toEqual([]);
  });

  it('closing the camera keeps an earlier reminder', async () => {
    localStorage.setItem('pys_photo_tech-A|sched-101|before', String(Date.now()));
    await openForm();
    await snap();
    await cameraClosed();
    expect(markers()).toHaveLength(1);
  });

  it('closing the camera keeps the mark of a photo still being shrunk', async () => {
    slowShrink();
    await openForm();
    await choose();
    await snap();
    await cameraClosed();
    expect(markers()).toHaveLength(1);
  });

  it('holds ids only, and is gone once the photo is in the draft', async () => {
    const shrink = slowShrink();
    await openForm();
    await choose('after');
    expect(markers()).toEqual(['pys_photo_tech-A|sched-101|after']);
    expect(localStorage.getItem(markers()[0])).toMatch(/^\d+$/);
    await settle(() => shrink[0].done('one'));
    expect(markers()).toEqual([]);
  });

  it('the form was left and the shrinking failed: said when it is opened again', async () => {
    const shrink = slowShrink();
    await openForm();
    await choose();
    await unmount();
    await settle(() => shrink[0].fail());
    await openForm();
    expect(container.textContent).toContain(lost());
  });

  it('the shrinking failed in front of the technician: told once, nothing left behind', async () => {
    const shrink = slowShrink();
    await openForm();
    await choose();
    await settle(() => shrink[0].fail());
    expect(container.textContent).toContain('Failed to process photo');
    expect(markers()).toEqual([]);
  });

  it('the phone is full and the app closes: said when it is opened again', async () => {
    const realPut = IDBObjectStore.prototype.put;
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, record: unknown) {
      if ((record as { value: { beforePhoto?: unknown } }).value.beforePhoto) throw new DOMException('full', 'QuotaExceededError');
      return realPut.call(this, record);
    });
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await closeApp();
    full.mockRestore();
    await openForm();
    expect(container.textContent).toContain(lost());
  });

  it('is never shown to, or cleared by, another technician', async () => {
    slowShrink();
    await openForm();
    await choose();
    await closeApp();
    signIn(techB);
    await openForm();
    expect(container.textContent).not.toContain('photo was saved');
    await deleteDraft('tech-B', 'sched-101');
    expect(markers()).toEqual(['pys_photo_tech-A|sched-101|before']);
  });

  it('goes with a discarded draft, a sent report, and after 14 days', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    slowShrink();
    await openForm();
    await choose();
    await discardDraft();
    expect(markers()).toEqual([]);
    await closeApp();

    localStorage.setItem('pys_photo_tech-A|sched-101|before', String(Date.now()));
    await queue();
    await send();
    expect(markers()).toEqual([]);

    localStorage.setItem('pys_photo_tech-A|old|before', String(Date.now() - 15 * 24 * 60 * 60 * 1000));
    localStorage.setItem('pys_photo_tech-A|new|before', String(Date.now()));
    await deleteExpiredDrafts();
    expect(markers()).toEqual(['pys_photo_tech-A|new|before']);
  });

  it('removing a photo leaves no marker behind', async () => {
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await click('Remove photo');
    await flush(200);
    expect(markers()).toEqual([]);
  });

  it('blocked localStorage breaks nothing', async () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
      const real = Storage.prototype[method] as (...args: string[]) => unknown;
      vi.spyOn(Storage.prototype, method).mockImplementation(function (this: Storage, ...args: string[]) {
        if (args[0].startsWith('pys_photo_')) throw new DOMException('blocked', 'SecurityError');
        return real.apply(this, args) as never;
      });
    }
    await openForm();
    await choose();
    await flush(400);
    expect(picture()).toBe(jpeg('small before.jpg'));
    expect((await storedDraft())!.beforePhoto).toBeInstanceOf(Blob);
  });
});

describe('the form opened again while a photo is still shrunk (Minor 1)', () => {
  it('shows it and keeps it after more changes, without calling it lost', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const shrink = slowShrink();
    await openForm();
    await choose();
    await unmount();
    await openForm();
    expect(container.textContent).not.toContain(lost());
    await settle(() => shrink[0].done('late'));
    await click('2. Check');
    expect(picture()).toBe(jpeg('late'));

    await choose('after');
    await settle(() => shrink[1].done('second'), 700);
    expect((await loadDraft('tech-A', 'sched-101'))?.draft).toMatchObject({
      beforePhoto: jpeg('late'), afterPhoto: jpeg('second'),
    });
  });

  it('left again before it is ready: still in the draft', async () => {
    const shrink = slowShrink();
    await openForm();
    await choose();
    await unmount();
    await openForm();
    await unmount();
    await settle(() => shrink[0].done('late'));
    expect((await loadDraft('tech-A', 'sched-101'))?.draft.beforePhoto).toBe(jpeg('late'));
    expect(markers()).toEqual([]);
  });
});

describe('a short storage outage (I4)', () => {
  const outage = () => new ApiError(400, 'BAD_REQUEST', 'Could not create signed upload URL: fetch failed');

  it('400 for the upload link is retried', async () => {
    uploadUrl.mockRejectedValueOnce(outage());
    await queue({ beforePhotoUrl: jpeg('one') });
    expect((await send()).kind).toBe('sent');
    expect(uploadUrl).toHaveBeenCalledTimes(2);
  });

  it('a longer one keeps the report waiting, and it is sent by itself later', async () => {
    const real = uploadUrl.getMockImplementation()!;
    uploadUrl.mockRejectedValue(outage());
    await queue({ beforePhotoUrl: jpeg('one') });
    await send();
    expect(await waiting()).toMatchObject({ state: 'waiting' });
    expect((await waiting())!.reason).toContain('the server had a problem');
    uploadUrl.mockImplementation(real);
    expect((await send()).kind).toBe('sent');
  });

  it.each([403, 404])('%i is still a refusal', async (status) => {
    uploadUrl.mockRejectedValue(new ApiError(status, 'NO', 'No.'));
    await queue({ beforePhotoUrl: jpeg('one') });
    await send();
    expect(await waiting()).toMatchObject({ state: 'refused' });
    expect(uploadUrl).toHaveBeenCalledTimes(1);
  });
});

describe('"Remove photo" stops the upload (Minor 3, 6)', () => {
  const submitWithStuckPhoto = async (slots: ('before' | 'after')[] = ['before']) => {
    await saveDraft('tech-A', 'sched-101', complete);
    FakeXhr.behave = () => {};
    await openForm();
    for (const slot of slots) await choose(slot);
    await click('4. Sign');
    await submitForm();
    await click('2. Check');
  };

  it('after Submit on a dead line, Submit can be pressed again at once', async () => {
    await submitWithStuckPhoto();
    await click('Remove photo');
    await flush(200);
    expect(FakeXhr.all[0].aborted).toBe(true);
    expect(FakeXhr.all).toHaveLength(1);
    expect(post).not.toHaveBeenCalled();
    expect(await waiting()).toMatchObject({ state: 'changed', reason: '' });

    await click('4. Sign');
    expect(submitButton()!.disabled).toBe(false);
    await submitForm();
    expect(post).toHaveBeenCalledTimes(1);
    expect(posted().beforePhotoUrl).toBeNull();
  });

  it('also while the upload link is still asked for', async () => {
    uploadUrl.mockReturnValue(new Promise(() => {}));
    await submitWithStuckPhoto();
    await click('Remove photo');
    await click('4. Sign');
    expect(submitButton()!.disabled).toBe(false);
  });

  it('a photo removed while the other one uploads is not uploaded afterwards', async () => {
    await submitWithStuckPhoto(['before', 'after']);
    // The sender is on the before photo; the after photo has its own upload from the form.
    const after = container.querySelector('button[aria-label="Remove photo, after service"]') as HTMLButtonElement;
    act(() => after.click());
    await flush(100);
    const asked = uploadUrl.mock.calls.length;
    await settle(() => FakeXhr.all[0].respond(200), 400);
    expect(uploadUrl.mock.calls.length).toBe(asked);
    expect(post).not.toHaveBeenCalled();
  });

  it('Discard stops them too', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await discardDraft();
    expect(FakeXhr.all[0].aborted).toBe(true);
    expect(markers()).toEqual([]);
  });

  it('a photo given up during a failing upload leaves no notice on the corrected report', async () => {
    FakeXhr.behave = () => {};
    await queue({ beforePhotoUrl: jpeg('one') });
    const first = send();
    await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(1));
    await queue();
    FakeXhr.behave = cutLine;
    FakeXhr.all[0].onerror?.();
    await first;
    expect(await waiting()).toMatchObject({ state: 'waiting', reason: '' });
  });
});

describe('the waiting card (Minor 4)', () => {
  it('does not look at the photos again on every percent', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    FakeXhr.behave = () => {};
    await openForm();
    await choose();
    await click('4. Sign');
    await submitForm();
    await flush(100);
    const real = IDBObjectStore.prototype.get;
    let looks = 0;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      if (this.name === 'uploads') looks += 1;
      return real.call(this, key);
    });
    for (let percent = 1; percent <= 5; percent++) act(() => FakeXhr.all[0].progress(percent, 100));
    await flush(100);
    expect(looks).toBe(0);
  });
});

describe('one upload and one send across tabs (Minor 8)', () => {
  it('the lease is renewed while a slow send runs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      FakeXhr.behave = () => {};
      await queue({ beforePhotoUrl: jpeg('one') });
      const first = send();
      await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(1));
      for (let minute = 0; minute < 12; minute++) await vi.advanceTimersByTimeAsync(60_000);
      // A second sender that took the lease over would hang on the same upload.
      const took = new Promise<string>((resolve) => setTimeout(() => resolve('took over'), 1000));
      expect(await Promise.race([send(true).then((r) => r.kind), took])).toBe('busy');
      FakeXhr.all[0].respond(200);
      expect((await first).kind).toBe('sent');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a photo is uploaded by one tab at a time', async () => {
    const held = new Map<string, Promise<unknown>>();
    const locks = {
      request: (name: string, work: () => Promise<unknown>) => {
        const run = (held.get(name) ?? Promise.resolve()).then(work);
        held.set(name, run.catch(() => {}));
        return run;
      },
    };
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    try {
      FakeXhr.behave = () => {};
      const photo = { technicianId: 'tech-A', scheduleId: 'sched-101', slot: 'before' as const, data: jpeg('one') };
      const first = uploadPhoto(photo);
      await vi.waitFor(() => expect(FakeXhr.all).toHaveLength(1));
      forgetPhotoUploads(); // the second tab knows nothing of the first one's memory
      const second = uploadPhoto(photo);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(FakeXhr.all).toHaveLength(1);
      FakeXhr.all[0].respond(200);
      expect(await second).toBe(await first);
      expect(FakeXhr.all).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });
});

describe('confirmed while the camera is open (R1)', () => {
  const sentNote = 'Your report was sent. A photo you take now is not in it.';
  /** Submitted, the answer held back, the camera then opened for the after photo. */
  const openCamera = async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    let answer!: () => void;
    post.mockReturnValueOnce(new Promise((r) => { answer = () => r({ id: 'r1', reportNumber: 'REP-7' }); }));
    await openForm();
    await click('4. Sign');
    await submitForm();
    await click('2. Check');
    await click('Snap After');
    return () => settle(answer, 400);
  };
  const afterInput = () => container.querySelector('input[data-photo="after"]') as HTMLInputElement;

  it('stays open and says so; it can be closed without any "cancel" from the browser', async () => {
    const answer = await openCamera();
    await answer();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(container.textContent).toContain(sentNote);
    expect(await storedDraft()).toBeUndefined();
    await click('Close report');
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('a photo that arrives afterwards is not kept, uploaded or called lost', async () => {
    const answer = await openCamera();
    const input = afterInput();
    await answer();
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] });
    await settle(() => input.dispatchEvent(new Event('change', { bubbles: true })), 400);
    expect(await storedDraft()).toBeUndefined();
    expect(markers()).toEqual([]);
    expect(FakeXhr.all).toHaveLength(0);
    expect(container.textContent).toContain(sentNote);
  });

  it('the camera cancelled before the answer: the form closes as usual', async () => {
    const answer = await openCamera();
    await settle(() => afterInput().dispatchEvent(new Event('cancel', { bubbles: true })));
    await answer();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('a browser without "cancel": Submit after the camera closes as usual', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    await openForm();
    await click('2. Check');
    await click('Snap After');
    await click('4. Sign');
    await submitForm();
    await flush(200);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});

describe('a photo discarded while it is shrunk stays discarded (R2)', () => {
  it('does not come back when the job is opened again', async () => {
    await saveDraft('tech-A', 'sched-101', complete);
    const shrink = slowShrink();
    await openForm();
    await choose();
    await discardDraft();
    await unmount();
    await openForm();
    await settle(() => shrink[0].done('discarded'), 700);
    await click('2. Check');
    expect(picture()).toBeNull();
    expect((await storedDraft())?.beforePhoto).toBeUndefined();
  });
});
