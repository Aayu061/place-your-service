import { randomUUID } from 'node:crypto';
import { getSupabaseClient } from '../lib/supabase.js';
import { AppError, BadRequestError } from '../utils/errors.js';
import { getIstTodayIso } from '../utils/date.js';
import { logger } from '../utils/logger.js';

export const SERVICE_REPORT_MEDIA_BUCKET = 'service-report-media';

const MIME_EXT_MAP: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export interface SignedUploadResponse {
  bucket: string;
  path: string;
  signedUrl: string;
  token: string;
  expiresInSeconds: number;
}

class MediaStorageService {
  async createSignedUploadUrl(params: {
    scope: 'before-photo' | 'after-photo' | 'signature';
    mimeType: string;
    entityRef?: string;
  }): Promise<SignedUploadResponse> {
    const ext = MIME_EXT_MAP[params.mimeType.toLowerCase()];
    if (!ext) {
      throw new BadRequestError('Unsupported image format. Allowed types: JPEG, PNG, WebP.');
    }

    const safeRef = (params.entityRef || 'general').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'general';
    const path = `${params.scope}/${getIstTodayIso()}/${safeRef}/${randomUUID()}.${ext}`;

    const supabase = getSupabaseClient();
    const { data, error } = await supabase.storage
      .from(SERVICE_REPORT_MEDIA_BUCKET)
      .createSignedUploadUrl(path);

    if (error || !data) {
      throw new BadRequestError(
        `Could not create signed upload URL for storage bucket '${SERVICE_REPORT_MEDIA_BUCKET}': ${error?.message || 'Storage error'}`
      );
    }

    return {
      bucket: SERVICE_REPORT_MEDIA_BUCKET,
      path,
      signedUrl: data.signedUrl,
      token: data.token,
      expiresInSeconds: 7200,
    };
  }

  async createSignedViewUrl(path: string, expiresInSeconds = 3600): Promise<string> {
    if (!path || path.startsWith('http://') || path.startsWith('https://') || path.startsWith('data:')) {
      return path;
    }

    const normalized = path.replace(/^\/+/, '');
    if (normalized.includes('..')) {
      throw new BadRequestError('Invalid storage path.');
    }

    const supabase = getSupabaseClient();
    const { data, error } = await supabase.storage
      .from(SERVICE_REPORT_MEDIA_BUCKET)
      .createSignedUrl(normalized, expiresInSeconds);

    if (error || !data?.signedUrl) {
      throw new BadRequestError(error?.message || 'Could not sign media view URL.');
    }

    return data.signedUrl;
  }
}

export const mediaStorageService = new MediaStorageService();

/* ------------------------------------------------------------------------------------------------
 * ESS product photos (S10): public-read bucket, uploads only through a one-time signed link that the
 * PYS API hands to a signed-in ESS admin/staff (routes/ess/admin.ts). The bucket itself also limits
 * size (5 MB) and type (JPEG/PNG/WebP); migration 20261125020000.
 * ---------------------------------------------------------------------------------------------- */
export const ESS_PRODUCT_PHOTOS_BUCKET = 'ess-product-photos';
export const PRODUCT_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PRODUCT_PHOTO_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export interface ProductPhotoUpload {
  path: string;
  signedUrl: string;
  token: string;
  publicUrl: string;
}

export interface ProductPhoto {
  path: string;
  publicUrl: string;
  createdAt: string | null;
}

/**
 * S14 R2.2: a seller's photos live in `sellers/<seller_code>/<IST date>/<uuid>.<ext>` of the same bucket. The code comes
 * only from the seller's session; `sellers_guard` keeps it unchanged forever, so old photos always match their owner.
 */
export const SELLER_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,30}$/;

/** Type and size checked before storage is asked; the path is always chosen here, never by the caller. */
async function signProductPhotoUpload(folder: string, input: { contentType: string; sizeBytes: number }): Promise<ProductPhotoUpload> {
  const ext = PRODUCT_PHOTO_TYPES[input.contentType.toLowerCase()];
  if (!ext) throw new BadRequestError('Use a JPEG, PNG or WebP photo.');
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes > PRODUCT_PHOTO_MAX_BYTES) {
    throw new BadRequestError('The photo must be smaller than 5 MB.');
  }
  const path = `${folder}${getIstTodayIso()}/${randomUUID()}.${ext}`;
  const bucket = getSupabaseClient().storage.from(ESS_PRODUCT_PHOTOS_BUCKET);
  const { data, error } = await bucket.createSignedUploadUrl(path);
  if (error || !data) throw new BadRequestError(`Could not prepare the upload: ${error?.message || 'storage error'}`);
  return { path, signedUrl: data.signedUrl, token: data.token, publicUrl: bucket.getPublicUrl(path).data.publicUrl };
}

export const productPhotoStorage = {
  /** ESS staff: an ESS date folder. */
  async createUploadLink(input: { contentType: string; sizeBytes: number }): Promise<ProductPhotoUpload> {
    return signProductPhotoUpload('', input);
  },

  /** A seller user: that seller's own folder. `sellerCode` is the session's (req.sellerActor), never the request's. */
  async createSellerUploadLink(sellerCode: string, input: { contentType: string; sizeBytes: number }): Promise<ProductPhotoUpload> {
    // a code outside the database rule would mean a broken session: refuse (500), never build a path from it
    if (!SELLER_CODE_PATTERN.test(sellerCode)) throw new Error('Seller photo upload: the session seller code is not valid');
    return signProductPhotoUpload(`sellers/${sellerCode}/`, input);
  },

  /**
   * S14 R2.2b: the stored file behind a photo path. MISSING only when storage says so (404); any other failure, or an
   * answer without a type or size, is UNKNOWN or BAD_FILE, never OK.
   */
  async inspect(path: string): Promise<'OK' | 'MISSING' | 'BAD_FILE' | 'UNKNOWN'> {
    try {
      const { data, error } = await getSupabaseClient().storage.from(ESS_PRODUCT_PHOTOS_BUCKET).info(path);
      if (error) {
        const e = error as { status?: number; statusCode?: string };
        // storage answers a missing file with HTTP 400 or 404 and "404" in the body
        if (e.status === 404 || String(e.statusCode) === '404') return 'MISSING';
        logger.warn('Product photo check failed', { status: e.status, statusCode: e.statusCode });
        return 'UNKNOWN';
      }
      const type = String(data?.contentType ?? '').split(';')[0].trim().toLowerCase();
      const size = Number(data?.size);
      if (!PRODUCT_PHOTO_TYPES[type] || !Number.isFinite(size) || size <= 0 || size > PRODUCT_PHOTO_MAX_BYTES) return 'BAD_FILE';
      return 'OK';
    } catch (err) {
      logger.warn('Product photo check failed', { message: err instanceof Error ? err.message : 'unknown' });
      return 'UNKNOWN';
    }
  },

  /**
   * S14 R2.2b: removes one stored photo. The caller has checked the path and that nothing uses it (productPhotos.service).
   * True when a file was removed, false when it was already gone (storage answers OK with an empty list).
   */
  async remove(path: string): Promise<boolean> {
    const unavailable = () => new AppError(503, 'PHOTO_DELETE_UNAVAILABLE', 'The photo could not be deleted just now. Please try again.');
    try {
      const { data, error } = await getSupabaseClient().storage.from(ESS_PRODUCT_PHOTOS_BUCKET).remove([path]);
      if (error) {
        logger.warn('Product photo delete failed', { message: error.message });
        throw unavailable();
      }
      return (data ?? []).length > 0;
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.warn('Product photo delete failed', { message: err instanceof Error ? err.message : 'unknown' });
      throw unavailable();
    }
  },

  /** Newest first; folders are the upload dates (YYYY-MM-DD). Only ESS date folders: never `sellers/`. */
  async list(limit = 200): Promise<ProductPhoto[]> {
    const bucket = getSupabaseClient().storage.from(ESS_PRODUCT_PHOTOS_BUCKET);
    const { data: days, error } = await bucket.list('', { limit: 400, sortBy: { column: 'name', order: 'desc' } });
    if (error) throw new Error(`Failed to list product photos: ${error.message}`);
    const out: ProductPhoto[] = [];
    for (const day of (days ?? []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.name))) {
      if (out.length >= limit) break;
      const { data: files, error: e2 } = await bucket.list(day.name, { limit, sortBy: { column: 'created_at', order: 'desc' } });
      if (e2) throw new Error(`Failed to list product photos: ${e2.message}`);
      for (const f of files ?? []) {
        if (!/\.(jpg|png|webp)$/.test(f.name)) continue;
        const path = `${day.name}/${f.name}`;
        out.push({ path, publicUrl: bucket.getPublicUrl(path).data.publicUrl, createdAt: (f as { created_at?: string }).created_at ?? null });
        if (out.length >= limit) break;
      }
    }
    return out;
  },
};

