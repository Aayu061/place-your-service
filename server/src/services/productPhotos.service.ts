import { getSupabaseClient } from '../lib/supabase.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { logActivity } from './audit.service.js';
import { ESS_PRODUCT_PHOTOS_BUCKET, productPhotoStorage } from './mediaStorage.service.js';
import type { EssActor } from '../middleware/essActor.js';

/** S14 R2.2b: ESS staff delete an uploaded ESS product photo, only while nothing uses it. */

const inUse = (message: string) => new AppError(409, 'PHOTO_IN_USE', message);

/**
 * Refuses (409) while a product or a listing still points at the file. The match is on the end of the address, on any
 * host, and allows anything after it (a query string or fragment): when in doubt the photo is kept. `path` has passed
 * productPhotoDeleteSchema, so it holds no LIKE wildcard. A read that fails throws: never delete on a guess.
 * The order matters: a listing approved while this runs is still found by the last read.
 */
async function assertPhotoUnused(path: string): Promise<void> {
  const db = getSupabaseClient();
  const pattern = `%/${ESS_PRODUCT_PHOTOS_BUCKET}/${path}%`;
  // `before` holds the values an approval replaced (approve_ess_product_revision), so a replaced photo is on record there.
  const listings = (statuses: string[], column = 'payload->>imageUrl') =>
    db.from('ess_product_revisions').select('id').in('status', statuses).like(column, pattern).limit(1);
  const used = async (query: PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>) => {
    const { data, error } = await query;
    if (error || !data) throw new Error(`Failed to check where the photo is used: ${error?.message ?? 'no answer'}`);
    return data.length > 0;
  };

  if (await used(db.from('ess_products').select('id').like('image_url', pattern).limit(1))) {
    throw inUse("This photo is used by a product. Change the product's photo first.");
  }
  if (await used(listings(['DRAFT', 'SUBMITTED']))) throw inUse('This photo is used by a listing. Change or close that listing first.');
  if ((await used(listings(['APPROVED']))) || (await used(listings(['APPROVED'], 'before->>imageUrl')))) {
    throw inUse('This photo belongs to an approved listing and is kept for the record.');
  }
}

export async function deleteProductPhoto(path: string, actor: EssActor): Promise<{ deleted: true; path: string }> {
  await assertPhotoUnused(path);
  // A draft saved with this photo between the check and the removal is caught later: submit and approve both check that
  // the file exists (listingPhotos.ts).
  // Written first: if storage deletes the file but its answer is lost, there is still a trace of who asked.
  logger.info('Product photo delete requested', { path, actorProfileId: actor.profileId });
  if (await productPhotoStorage.remove(path)) {
    await logActivity({
      actorProfileId: actor.profileId,
      action: 'ESS_PRODUCT_PHOTO_DELETED',
      entityType: 'PRODUCT_PHOTO',
      entityId: null,
      details: { path },
    });
  }
  return { deleted: true, path };
}
