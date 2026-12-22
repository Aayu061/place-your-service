import { AppError } from '../../utils/errors.js';
import { isListingPhotoUrl, listingPhotoPath, photoUrlPrefix, SELLER_PHOTO_TEXT } from '../../validators/listing.validator.js';
import { productPhotoStorage } from '../mediaStorage.service.js';

/**
 * S14 R2.2b: is this photo really usable for this seller's listing? The address is checked first (right bucket, right
 * folder, right shape), then the file itself (it exists, an allowed type, at most 5 MB). An address alone proves nothing:
 * the upload may have failed or the file may be gone. If storage does not answer, the caller gets 503 and writes nothing.
 */
export type PhotoProblem = { kind: 'NOT_ALLOWED' | 'MISSING' | 'BAD_FILE'; message: string };

export const STAFF_PHOTO_TEXT = 'Use a photo uploaded to the ESS product photos';
export const PHOTO_MISSING_TEXT = 'This photo is no longer available. Upload it again.';
export const PHOTO_BAD_FILE_TEXT = 'This photo cannot be used. Upload a JPEG, PNG or WebP photo smaller than 5 MB.';

/** Plain names only, so the path checked here is exactly the path storage is asked for (no encoded `?`, `#` or `//`). */
const PLAIN_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const SELLER_FOLDER = /^sellers\//i;

export async function photoProblem(value: unknown, by: { authorKind: 'STAFF' | 'SELLER'; sellerCode: string | null }): Promise<PhotoProblem | null> {
  const refused: PhotoProblem = { kind: 'NOT_ALLOWED', message: by.authorKind === 'SELLER' ? SELLER_PHOTO_TEXT : STAFF_PHOTO_TEXT };
  if (typeof value !== 'string' || !isListingPhotoUrl(value)) return refused;
  const path = listingPhotoPath(value);
  if (path === null || !PLAIN_PATH.test(path)) return refused;
  // Only the plain address (no `%61`, `./` or bare `?`): the photo delete (productPhotos.service.ts) finds uses by it.
  if (value !== photoUrlPrefix() + path) return refused;
  // A seller must use its own folder. ESS staff may use any ESS photo, but never one of another seller's.
  if (by.authorKind === 'SELLER' || SELLER_FOLDER.test(path)) {
    if (by.sellerCode === null || !isListingPhotoUrl(value, { sellerCode: by.sellerCode })) return refused;
  }
  const file = await productPhotoStorage.inspect(path);
  if (file === 'UNKNOWN') throw new AppError(503, 'PHOTO_CHECK_UNAVAILABLE', 'The photo could not be checked just now. Please try again.');
  if (file === 'MISSING') return { kind: 'MISSING', message: PHOTO_MISSING_TEXT };
  if (file === 'BAD_FILE') return { kind: 'BAD_FILE', message: PHOTO_BAD_FILE_TEXT };
  return null;
}
