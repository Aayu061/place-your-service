/*
 * The before and after photos on their way to the server. A photo is known by its job, slot and content, so the
 * open form and the sender share one upload, and what is uploaded once is remembered on the phone.
 */
import { technicianApi } from '@/services/technicianApi';
import { ApiError } from '@/services/api/client';
import { uploadFieldMediaFile } from './mediaUpload';
import { techStore } from './reportDraftStore';

export type PhotoSlot = 'before' | 'after';

export interface Photo {
  technicianId: string;
  scheduleId: string;
  slot: PhotoSlot;
  /** The picture itself, as a data URL. */
  data: string;
}

export type PhotoState =
  | { status: 'uploading'; percent: number }
  | { status: 'uploaded' }
  /** The phone has no internet. */
  | { status: 'waiting' }
  /** `refused`: trying again by itself would not help. */
  | { status: 'failed'; reason: string; refused: boolean };

export class PhotoError extends Error {
  constructor(public readonly slot: PhotoSlot, public readonly error: ApiError) {
    super(error.message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** A photo not yet on the server. A link or a storage path is one that is. */
export const isLocalPhoto = (value: unknown): value is string => typeof value === 'string' && value.startsWith('data:');

/** FNV-1a, with the length: enough to tell the photos of one job apart. */
function fingerprint(data: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data.charCodeAt(i), 0x01000193);
  return `${data.length}-${(hash >>> 0).toString(36)}`;
}
const recordId = (p: Photo) => `${p.scheduleId}|${p.slot}|${fingerprint(p.data)}`;
export const photoKey = (p: Photo) => `${p.technicianId}|${recordId(p)}`;

interface Uploaded {
  link: string;
  /** When the link was made (ms since 1970). */
  at: number;
}
const store = () => techStore<Uploaded>('uploads');

const states = new Map<string, PhotoState>();
const known = new Map<string, Uploaded>();
const running = new Map<string, Promise<string>>();
const stops = new Map<string, AbortController>();
/** `moved`: the status changed, not only the percent. */
type Listener = (moved: boolean) => void;
const listeners = new Set<Listener>();

export const getPhotoState = (key: string) => states.get(key);
export function onPhotoChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function setState(key: string, state: PhotoState): void {
  const moved = states.get(key)?.status !== state.status;
  states.set(key, state);
  listeners.forEach((listener) => listener(moved));
}

/** The photo was removed: its upload stops, and nobody waiting for it is held any longer. */
export function stopPhotoUpload(key: string): void {
  stops.get(key)?.abort();
}

// ---------------------------------------------------------------------------------------------------------------
// A photo still being shrunk. Its form may be closed, and the job opened again, meanwhile: the newest form takes it.

const beingRead = new Map<string, Promise<string>>();
/** Which form has the latest say about a job's slot. */
const owners = new Map<string, object>();

export function holdPhoto(slotKey: string, data: Promise<string>, form: object): void {
  owners.set(slotKey, form);
  beingRead.set(slotKey, data);
  const done = () => {
    if (beingRead.get(slotKey) === data) beingRead.delete(slotKey);
  };
  data.then(done, done);
}

export function takeOverPhoto(slotKey: string, form: object): Promise<string> | undefined {
  const data = beingRead.get(slotKey);
  if (data) owners.set(slotKey, form);
  return data;
}

export const ownsPhoto = (slotKey: string, form: object) => owners.get(slotKey) === form;

/** Discarded: no form takes this photo, and none writes it. */
export function dropPhoto(slotKey: string): void {
  beingRead.delete(slotKey);
  owners.delete(slotKey);
}

/** Forgets what this page knows, as closing the app does. The phone's storage stays. */
export function forgetPhotoUploads(): void {
  states.clear();
  known.clear();
  running.clear();
  stops.clear();
  beingRead.clear();
  owners.clear();
}

async function remembered(photo: Photo): Promise<Uploaded | null> {
  const key = photoKey(photo);
  const held = known.get(key);
  if (held) return held;
  const record = await store().get(photo.technicianId, recordId(photo)).catch(() => null);
  return record?.value ?? null;
}

async function remember(photo: Photo, link: string): Promise<void> {
  const value = { link, at: Date.now() };
  known.set(photoKey(photo), value);
  // Without room on the phone it is known only while the page is open.
  await store().put(photo.technicianId, recordId(photo), value).catch(() => {});
}

export async function isUploaded(photo: Photo): Promise<boolean> {
  return (await remembered(photo)) !== null;
}

const pathOf = (link: string) => {
  if (!link.startsWith('http')) return link;
  const marker = '/service-report-media/';
  const at = link.indexOf(marker);
  return at < 0 ? null : decodeURIComponent(link.slice(at + marker.length).split('?')[0]);
};

/** A view link lasts an hour: a new one, or the old one when none can be had. */
export async function freshLink(link: string): Promise<string> {
  const path = pathOf(link);
  if (!path) return link;
  try {
    return (await technicianApi.getMediaSignedUrl(path)).signedUrl || link;
  } catch {
    return link;
  }
}

const FRESH_MS = 5 * 60 * 1000;

/** The link to put into the report for an uploaded photo, or null when it is not uploaded. */
export async function uploadedLink(photo: Photo): Promise<string | null> {
  const held = await remembered(photo);
  if (!held) return null;
  if (Date.now() - held.at < FRESH_MS && held.link.startsWith('http')) return held.link;
  const link = await freshLink(held.link);
  if (link !== held.link) await remember(photo, link);
  return link;
}

function toBlob(data: string): Blob {
  const match = data.match(/^data:([^;,]*);base64,(.*)$/);
  const bytes = match && Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
  if (!match || !bytes?.length) throw new Error('empty');
  return new Blob([bytes], { type: match[1] });
}

/** One upload of a photo at a time, also across tabs where the browser can do that. */
function alone(key: string, work: () => Promise<string>): Promise<string> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request ? (locks.request(`photo|${key}`, work) as Promise<string>) : work();
}

/** Uploads the photo unless that was done, and resolves with its link. Rejects with a PhotoError. */
export function uploadPhoto(photo: Photo): Promise<string> {
  const key = photoKey(photo);
  const already = running.get(key);
  if (already) return already;
  const allowed = () => technicianApi.getStoredTech()?.id === photo.technicianId;
  const stop = new AbortController();
  stops.set(key, stop);
  // Also ends a wait for the link or for another tab, which cannot itself be stopped.
  const stopped = new Promise<never>((_, reject) => {
    stop.signal.addEventListener('abort', () => reject(new ApiError(0, 'STOPPED', 'The upload was stopped.')));
  });
  const work = alone(key, async () => {
    if (stop.signal.aborted) throw new ApiError(0, 'STOPPED', 'The upload was stopped.');
    const done = await remembered(photo);
    if (done) {
      setState(key, { status: 'uploaded' });
      return done.link;
    }
    let file: Blob;
    try {
      file = toBlob(photo.data);
    } catch {
      throw new ApiError(422, 'UNREADABLE', 'This picture cannot be read.');
    }
    if (navigator.onLine === false) throw new ApiError(0, 'NETWORK_ERROR', 'No internet.');
    setState(key, { status: 'uploading', percent: 0 });
    const link = await uploadFieldMediaFile({
      file,
      prepared: true,
      scope: photo.slot === 'before' ? 'before-photo' : 'after-photo',
      entityRef: photo.scheduleId,
      portal: 'tech',
      allowed,
      signal: stop.signal,
      onProgress: (percent) => setState(key, { status: 'uploading', percent }),
    });
    await remember(photo, link);
    setState(key, { status: 'uploaded' });
    return link;
  });
  const upload: Promise<string> = Promise.race([work, stopped])
    .catch((cause: unknown) => {
      const error = cause instanceof ApiError ? cause : new ApiError(0, 'NETWORK_ERROR', String(cause));
      const status = error.statusCode;
      if (stop.signal.aborted) {
        states.delete(key);
        listeners.forEach((listener) => listener(true));
      } else if (navigator.onLine === false) setState(key, { status: 'waiting' });
      else {
        const refused = status >= 400 && status < 500 && ![401, 408, 429].includes(status);
        const reason =
          status === 0 ? 'no answer. Check the internet.' : status >= 500 ? 'the server had a problem.' : error.message;
        setState(key, { status: 'failed', reason, refused });
      }
      throw new PhotoError(photo.slot, error);
    })
    .finally(() => {
      running.delete(key);
      stops.delete(key);
    });
  running.set(key, upload);
  return upload;
}
