import { ApiError, apiClient } from '@/services/api/client';
import { technicianApi } from '@/services/technicianApi';

export type MediaScope = 'before-photo' | 'after-photo' | 'signature';

interface SignedUploadUrlResult {
  bucket: string;
  path: string;
  signedUrl: string;
  token: string;
  expiresInSeconds: number;
}

/** One try of an upload may take this long: a photo of 500 KB at 5 KB a second. */
export const UPLOAD_TIMEOUT_MS = 120_000;
/** Tries after the first, for no answer and for a server error only. */
const UPLOAD_RETRIES = 3;
const EXPIRED = 'UPLOAD_LINK_EXPIRED';

const retryDelay = (retry: number) => (import.meta.env.MODE === 'test' ? 1 : 1000 * 2 ** retry);

export async function compressImageFileToJpeg(
  file: File,
  maxDimension = 1600,
  quality = 0.8
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);
    img.onload = () => {
      try {
        URL.revokeObjectURL(objectUrl);
        const scale = Math.min(1, maxDimension / Math.max(img.width || 1, img.height || 1));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(file);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            if (blob) resolve(blob);
            else resolve(file);
          },
          'image/jpeg',
          quality
        );
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Could not decode image file.'));
    };
    img.src = objectUrl;
  });
}

/**
 * PUT with XMLHttpRequest: fetch cannot say how much has gone. Every failure is an ApiError; status 0 is "no
 * answer". A 401 of the storage is about its link, not about the sign-in, so it is passed on as 403.
 */
function putWithProgress(
  url: string,
  body: Blob,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    const noAnswer = (message: string) => () => reject(new ApiError(0, 'NETWORK_ERROR', message));
    xhr.open('PUT', url);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.setRequestHeader('Content-Type', 'image/jpeg');
    xhr.setRequestHeader('x-upsert', 'true');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total) onProgress?.(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onerror = noAnswer('No answer from the storage.');
    xhr.ontimeout = noAnswer('The upload took too long.');
    xhr.onabort = noAnswer('The upload was stopped.');
    xhr.onload = () => {
      const { status, responseText } = xhr;
      if (status >= 200 && status < 300) return resolve();
      let message = '';
      try {
        message = JSON.parse(responseText).message ?? '';
      } catch {
        /* Not JSON. */
      }
      // The storage answers 400 (or 401, 403) and says why only in the text.
      const expired = [400, 401, 403].includes(status) && /expired|\bexp\b|invalidjwt|signature/i.test(responseText);
      reject(
        new ApiError(
          status === 401 ? 403 : status,
          expired ? EXPIRED : 'UPLOAD_FAILED',
          message || `Storage upload failed (${status})`,
        ),
      );
    };
    xhr.send(body);
  });
}

/**
 * The server answers 400 for any trouble of its storage when asked for an upload link, and that request is fixed
 * and valid: it is worth another try.
 */
function storageTrouble(error: unknown): never {
  if (error instanceof ApiError && error.statusCode === 400) {
    throw new ApiError(503, 'MEDIA_STORAGE_UNAVAILABLE', error.message);
  }
  throw error;
}

/**
 * Uploads a photo and resolves with a link to view it (its storage path when no link can be had). Every try asks
 * for a new upload link.
 */
export async function uploadFieldMediaFile(opts: {
  file: Blob;
  scope: MediaScope;
  entityRef?: string;
  portal?: 'admin' | 'tech';
  /** Already shrunk by compressImageFileToJpeg. */
  prepared?: boolean;
  onProgress?: (percent: number) => void;
  /** Asked before each request made under a sign-in: false stops with a 401. */
  allowed?: () => boolean;
  /** Stops the upload: the photo is not wanted any more. */
  signal?: AbortSignal;
}): Promise<string> {
  const compressed = opts.prepared ? opts.file : await compressImageFileToJpeg(opts.file as File);
  const requestBody = {
    scope: opts.scope,
    mimeType: 'image/jpeg' as const,
    entityRef: opts.entityRef,
  };
  const check = () => {
    if (opts.signal?.aborted) throw new ApiError(0, 'STOPPED', 'The upload was stopped.');
    if (opts.allowed && !opts.allowed()) throw new ApiError(401, 'SIGNED_OUT', 'You are signed out.');
  };

  let signed: SignedUploadUrlResult;
  let renewed = false;
  for (let retry = 0; ; ) {
    try {
      check();
      signed = await (
        opts.portal === 'tech'
          ? technicianApi.createMediaUploadUrl(requestBody)
          : apiClient.post<SignedUploadUrlResult>('/service-reports/media/upload-url', requestBody)
      ).catch(storageTrouble);
      check();
      await putWithProgress(signed.signedUrl, compressed, opts.onProgress, opts.signal);
      break;
    } catch (error) {
      const status = error instanceof ApiError ? error.statusCode : 0;
      if (error instanceof ApiError && error.code === EXPIRED && !renewed) {
        renewed = true;
        continue;
      }
      const trouble = !opts.signal?.aborted && (status === 0 || status >= 500);
      if (!trouble || retry >= UPLOAD_RETRIES || navigator.onLine === false) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay(retry)));
      retry += 1;
    }
  }

  try {
    check();
    const viewRes =
      opts.portal === 'tech'
        ? await technicianApi.getMediaSignedUrl(signed.path)
        : await apiClient.get<{ signedUrl: string }>('/service-reports/media/signed-url', {
            params: { path: signed.path },
          });
    return viewRes.signedUrl || signed.path;
  } catch {
    return signed.path;
  }
}
