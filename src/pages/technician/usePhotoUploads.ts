import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { Photo, PhotoSlot, PhotoState, getPhotoState, isLocalPhoto, onPhotoChange, photoKey, stopPhotoUpload, uploadPhoto } from '@/utils/photoUploads';

const start = (photo: Photo) => void uploadPhoto(photo).catch(() => {}); // its state says what happened

/** Trying again by itself can help: not while it runs, and not after a refusal. */
const worthTrying = (state: PhotoState | undefined) =>
  state?.status !== 'uploading' && !(state?.status === 'failed' && state.refused);

/**
 * Uploads the form's two photos as soon as they are there, and again when the connection returns or the app is
 * shown again. Returns where each one is, and "Try again".
 */
export function usePhotoUploads(
  technicianId: string | null,
  scheduleId: string,
  photos: Record<PhotoSlot, string | null>,
  enabled: boolean,
) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onPhotoChange(redraw), []);

  const make = (slot: PhotoSlot, data: string | null) => {
    if (!technicianId || !isLocalPhoto(data)) return null;
    const photo: Photo = { technicianId, scheduleId, slot, data };
    return { photo, key: photoKey(photo) };
  };
  // A photo's key is read from its whole content: not on every key press.
  const before = useMemo(() => make('before', photos.before), [technicianId, scheduleId, photos.before]); // eslint-disable-line react-hooks/exhaustive-deps
  const after = useMemo(() => make('after', photos.after), [technicianId, scheduleId, photos.after]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = useRef([before, after]);
  current.current = [before, after];
  const startAll = useCallback(() => {
    for (const item of current.current) {
      if (item && worthTrying(getPhotoState(item.key))) start(item.photo);
    }
  }, []);

  useEffect(() => {
    if (enabled) startAll();
  }, [enabled, before, after, startAll]);

  useEffect(() => {
    if (!enabled) return;
    const shown = () => {
      if (document.visibilityState === 'visible') startAll();
    };
    window.addEventListener('online', startAll);
    document.addEventListener('visibilitychange', shown);
    return () => {
      window.removeEventListener('online', startAll);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [enabled, startAll]);

  const view = (slot: PhotoSlot) => {
    const item = slot === 'before' ? before : after;
    return {
      state: item ? getPhotoState(item.key) : undefined,
      retry: () => item && start(item.photo),
      stop: () => item && stopPhotoUpload(item.key),
    };
  };
  return { before: view('before'), after: view('after') };
}
