import { randomBytes } from 'crypto';
import { getSupabaseClient } from '../../lib/supabase.js';
import { env } from '../../config/env.js';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import { hasUnescapableWildcard, likeLiteral } from '../../utils/postgrestFilter.js';
import { logActivity } from '../audit.service.js';
import type { EssActor } from '../../middleware/essActor.js';
import type { SellerUserInviteInput } from '../../validators/seller.validator.js';

/**
 * S14 R2.1: ESS Admin invites, reissues and revokes seller users.
 *
 * The seller_users table is written only by the Task 1 functions (add_seller_user, reissue_seller_access,
 * revoke_seller_user). Invitation is the one-time link only: Supabase generateLink({ type: 'recovery' }) gives a
 * hashed_token that ESS-web verifies. Before each link the person's password is replaced with a random one that nobody
 * ever sees (not logged, not returned, not kept), so a password someone knew stops working; no password is ever shown.
 *
 * Secrets: the link, its token_hash, the random password and any raw generateLink answer never go into a log, an
 * activity row, an error message or a thrown error. Failures are logged as { stage, sellerId, profileId? } only.
 */

/** The activity_logs entity type for a seller_users row (one value everywhere, so one person's history stays together). */
export const SELLER_USER_ENTITY = 'SELLER_USER';
const ENTITY = SELLER_USER_ENTITY;
const INVITE_MARKER = 'SELLER_INVITE';
const ACCESS_WINDOW_MS = 24 * 60 * 60 * 1000;

const COLUMNS =
  'id, profile_id, seller_id, role, granted_at, revoked_at, must_change_password, access_expires_at';

type Stage = 'AUTH_USER' | 'MEMBERSHIP' | 'PASSWORD' | 'LINK';
type Role = 'OWNER' | 'MEMBER';

interface UserRow {
  id: string;
  profile_id: string;
  seller_id: string;
  role: Role;
  granted_at: string;
  revoked_at: string | null;
  must_change_password: boolean;
  access_expires_at: string | null;
}
interface ProfileRow {
  id: string;
  email: string | null;
  full_name: string | null;
}

export type SellerUserState = 'ACTIVE' | 'INVITED' | 'NOT_DELIVERED' | 'EXPIRED' | 'REVOKED';

export interface SellerUserView {
  id: string;
  profileId: string;
  name: string | null;
  email: string | null;
  role: Role;
  grantedAt: string;
  revokedAt: string | null;
  mustChangePassword: boolean;
  accessExpiresAt: string | null;
  state: SellerUserState;
}

export interface SellerUserLink {
  user: SellerUserView;
  setPasswordLink: string;
  expiresAt: string;
}

/** What each refusal code of the database functions means to the person at the screen. */
const REFUSALS: Record<string, string> = {
  SELLER_NOT_ACTIVE: 'Only an active seller can have users.',
  SELLER_USER_LIMIT: 'This seller already has 3 users.',
  PERSON_IS_STAFF: 'This email belongs to PYS or ESS staff and cannot be a seller user.',
  PERSON_HAS_ESS_ROLE: 'This email belongs to PYS or ESS staff and cannot be a seller user.',
  PERSON_IS_SELLER_USER: 'This person is already a user of a seller.',
};
const STAFF_TEXT = REFUSALS.PERSON_IS_STAFF;
const OTHER_ACCOUNT_TEXT = 'This email already has an account; ask PYS Admin.';
const NOT_FOUND_TEXT = 'Seller user not found';
const NOT_FINISHED_TEXT = 'Invitation not finished. Press Reissue access.';
/** ESS's own (first-party) seller never has seller users (R2.2): refused here, in add_seller_user and in requireSellerUser. */
const firstPartyRefusal = () => new AppError(409, 'SELLER_IS_FIRST_PARTY', "ESS's own seller cannot have seller users.");

const serverError = (message: string) => new AppError(500, 'INTERNAL_SERVER_ERROR', message);

/** The code at the start of a database refusal ("SELLER_USER_LIMIT: ..."), or null. Never echoes the database text. */
function refusalCode(error: { message?: string } | null | undefined): string | null {
  const m = /^([A-Z][A-Z0-9_]+):/.exec(error?.message ?? '');
  return m ? m[1] : null;
}

/** Fixed, operational log line. Only stage and ids: no email, no database text, no link. */
function logStage(stage: Stage, sellerId: string, profileId?: string): void {
  logger.error('Seller user step failed', { stage, sellerId, ...(profileId ? { profileId } : {}) });
}

function siteOrigin(): string {
  const url = env.ESS_SITE_URL?.trim();
  if (!url) throw serverError('ESS_SITE_URL is not set.');
  return url.replace(/\/+$/, '');
}

function stateOf(row: UserRow, now = Date.now()): SellerUserState {
  if (row.revoked_at) return 'REVOKED';
  if (!row.must_change_password) return 'ACTIVE';
  if (!row.access_expires_at) return 'NOT_DELIVERED';
  return new Date(row.access_expires_at).getTime() < now ? 'EXPIRED' : 'INVITED';
}

function toView(row: UserRow, profile?: ProfileRow | null): SellerUserView {
  return {
    id: row.id,
    profileId: row.profile_id,
    name: profile?.full_name ?? null,
    email: profile?.email ?? null,
    role: row.role,
    grantedAt: row.granted_at,
    revokedAt: row.revoked_at ?? null,
    mustChangePassword: Boolean(row.must_change_password),
    accessExpiresAt: row.access_expires_at ?? null,
    state: stateOf(row),
  };
}

/** The activity_logs actor_kind of a staff person. */
export const actorKind = (actor: EssActor) => (actor.isPysAdmin ? ('PYS_STAFF' as const) : ('ESS_STAFF' as const));

async function loadSeller(sellerId: string): Promise<{ id: string; status: string; is_first_party?: boolean | null }> {
  const { data, error } = await getSupabaseClient().from('sellers').select('id, status, is_first_party').eq('id', sellerId).maybeSingle();
  if (error) throw serverError('Could not load the seller.');
  if (!data) throw new NotFoundError('Seller not found');
  return data as { id: string; status: string; is_first_party?: boolean | null };
}

/** The user row, only if it belongs to this seller (another seller's id is a 404). */
async function loadUser(sellerId: string, userId: string): Promise<UserRow> {
  const { data, error } = await getSupabaseClient().from('seller_users').select(COLUMNS).eq('id', userId).eq('seller_id', sellerId).maybeSingle();
  if (error) throw serverError('Could not load the seller user.');
  if (!data) throw new NotFoundError(NOT_FOUND_TEXT);
  return data as unknown as UserRow;
}

async function loadProfile(profileId: string): Promise<ProfileRow | null> {
  const { data, error } = await getSupabaseClient().from('profiles').select('id, full_name, email').eq('id', profileId).maybeSingle();
  if (error) throw serverError('Could not load the seller user.');
  return (data as ProfileRow | null) ?? null;
}

/** Exact, case-insensitive email match (the same care as grantRole: no wildcard can match someone else). */
async function findProfileByEmail(email: string, sellerId: string): Promise<ProfileRow | null> {
  if (hasUnescapableWildcard(email)) throw new ConflictError('The email address cannot contain "*".');
  const { data, error } = await getSupabaseClient().from('profiles').select('id, email, full_name').ilike('email', likeLiteral(email)).limit(2);
  if (error) {
    logStage('AUTH_USER', sellerId);
    throw serverError('Could not look up the account.');
  }
  const exact = ((data ?? []) as ProfileRow[]).filter((p) => (p.email ?? '').trim().toLowerCase() === email);
  if (exact.length > 1) throw new ConflictError('More than one account has this email. Ask PYS Admin to fix it.');
  return exact[0] ?? null;
}

async function activeMembership(profileId: string): Promise<UserRow | null> {
  const { data, error } = await getSupabaseClient().from('seller_users').select(COLUMNS).eq('profile_id', profileId).is('revoked_at', null).maybeSingle();
  if (error) throw serverError('Could not load the seller user.');
  return (data as unknown as UserRow | null) ?? null;
}

/** Read-only, for the message only: add_seller_user stays the real check (and decides at the same moment). */
async function holdsStaffOrEssRole(profileId: string): Promise<boolean> {
  const supabase = getSupabaseClient();
  const [staff, grants] = await Promise.all([
    supabase.from('staff').select('id').eq('profile_id', profileId).eq('is_active', true),
    supabase.from('app_role_grants').select('id').eq('profile_id', profileId).is('revoked_at', null),
  ]);
  if (staff.error || grants.error) throw serverError('Could not check the account.');
  return ((staff.data ?? []) as unknown[]).length > 0 || ((grants.data ?? []) as unknown[]).length > 0;
}

/** Deletes an auth user this call created. Never throws; a failure is logged with the id only. */
async function removeCreatedUser(userId: string): Promise<void> {
  let failed = false;
  try {
    const { error } = await getSupabaseClient().auth.admin.deleteUser(userId);
    failed = Boolean(error);
  } catch {
    failed = true;
  }
  if (failed) logger.error('SELLER_INVITE_CLEANUP_PENDING', { userId });
}

/**
 * Rotate, link, stamp:
 * 1. a new random password (nobody ever sees it), so any old password, or one someone learned, stops working;
 * 2. the one-time link;
 * 3. the 24 hour first-access window (reissue_seller_access also ends every old session).
 * If step 1 fails nothing has changed. If step 2 fails only the password has changed (nobody knew the new one).
 * Returns the link; nothing here is logged.
 */
async function deliverLink(
  sellerId: string,
  row: UserRow,
  email: string,
  actor: EssActor,
  failureText: string,
): Promise<{ row: UserRow; setPasswordLink: string; expiresAt: string }> {
  const origin = siteOrigin();
  const supabase = getSupabaseClient();

  let rotated = false;
  try {
    const { error } = await supabase.auth.admin.updateUserById(row.profile_id, { password: randomBytes(32).toString('base64url') });
    rotated = !error;
  } catch {
    rotated = false;
  }
  if (!rotated) {
    logStage('PASSWORD', sellerId, row.profile_id);
    throw serverError(failureText);
  }

  let hashedToken: string | undefined;
  try {
    const { data, error } = await supabase.auth.admin.generateLink({ type: 'recovery', email });
    const token = error ? undefined : (data as any)?.properties?.hashed_token;
    hashedToken = typeof token === 'string' && token.length > 0 ? token : undefined;
  } catch {
    hashedToken = undefined;
  }
  if (!hashedToken) {
    logStage('LINK', sellerId, row.profile_id);
    throw serverError(failureText);
  }

  const expiresAt = new Date(Date.now() + ACCESS_WINDOW_MS).toISOString();
  const { data: stamped, error: stampError } = await supabase.rpc('reissue_seller_access', {
    p_user: row.id,
    p_actor: actor.profileId,
    p_expires_at: expiresAt,
  });
  if (stampError) {
    logStage('LINK', sellerId, row.profile_id);
    // Revoked between the read and the stamp: the same answer as any revoked user.
    if (refusalCode(stampError) === 'NOT_ACTIVE') throw new NotFoundError(NOT_FOUND_TEXT);
    throw serverError(failureText);
  }
  const updated = ((stamped as UserRow | null) ?? { ...row, must_change_password: true, access_expires_at: expiresAt }) as UserRow;
  return {
    row: updated,
    setPasswordLink: `${origin}/seller/welcome?token_hash=${encodeURIComponent(hashedToken)}&type=recovery`,
    expiresAt,
  };
}

/** Supabase's answer for an email that already has an auth account (the code first; the text only as a fallback). */
function isEmailTaken(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code === 'email_exists') return true;
  return /already|registered|exists/i.test(error.message ?? '');
}

/**
 * A new auth account (no password, invite marker) and its profile. 'EXISTS' when Supabase says the email already has
 * an account. If the profile cannot be saved, the new account is removed again.
 */
async function createInvitedAccount(email: string, fullName: string, sellerId: string): Promise<ProfileRow | 'EXISTS'> {
  const supabase = getSupabaseClient();
  let created: { id: string } | null = null;
  let createError: { code?: string; message?: string } | null = null;
  try {
    const res = await supabase.auth.admin.createUser({
      email,
      email_confirm: true,
      app_metadata: { created_for: INVITE_MARKER },
      user_metadata: { full_name: fullName },
    });
    created = res.data?.user ? { id: res.data.user.id } : null;
    createError = res.error ? { code: (res.error as { code?: string }).code, message: res.error.message } : created ? null : { message: 'no user' };
  } catch {
    createError = { message: 'failed' };
  }
  if (createError || !created) {
    if (isEmailTaken(createError)) return 'EXISTS';
    logStage('AUTH_USER', sellerId);
    throw serverError('Could not create the account.');
  }
  const { data: saved, error: profileError } = await supabase
    .from('profiles')
    .upsert({ id: created.id, email, full_name: fullName }, { onConflict: 'id' })
    .select('id, email, full_name')
    .single();
  if (profileError || !saved) {
    logStage('AUTH_USER', sellerId, created.id);
    await removeCreatedUser(created.id);
    throw serverError('Could not create the account.');
  }
  return saved as ProfileRow;
}

/**
 * For an account that already existed: the row of a half-finished invite to this seller (a retry finishes it), or null
 * when the account carries the invite marker and has no membership (add it). Anything else is refused.
 */
async function pendingRowFor(profile: ProfileRow, sellerId: string): Promise<UserRow | null> {
  const existing = await activeMembership(profile.id);
  if (existing) {
    // A retry or a second press: the person was added here but has not set a password yet. Do not add again.
    if (existing.seller_id !== sellerId || !existing.must_change_password) throw new ConflictError(REFUSALS.PERSON_IS_SELLER_USER);
    return existing;
  }
  let marker: unknown;
  try {
    const { data, error } = await getSupabaseClient().auth.admin.getUserById(profile.id);
    if (error || !data?.user) throw new Error('lookup');
    marker = (data.user.app_metadata as Record<string, unknown> | undefined)?.created_for;
  } catch {
    logStage('AUTH_USER', sellerId, profile.id);
    throw serverError('Could not check the account.');
  }
  if (marker !== INVITE_MARKER) {
    throw new ConflictError((await holdsStaffOrEssRole(profile.id)) ? STAFF_TEXT : OTHER_ACCOUNT_TEXT);
  }
  return null;
}

class SellerUsersService {
  async list(sellerId: string): Promise<SellerUserView[]> {
    await loadSeller(sellerId);
    const supabase = getSupabaseClient();
    const { data, error } = await supabase.from('seller_users').select(COLUMNS).eq('seller_id', sellerId).order('granted_at');
    if (error) throw serverError('Could not load the seller users.');
    const rows = (data ?? []) as unknown as UserRow[];
    if (rows.length === 0) return [];
    const { data: profiles, error: pErr } = await supabase.from('profiles').select('id, full_name, email').in('id', rows.map((r) => r.profile_id));
    if (pErr) throw serverError('Could not load the seller users.');
    const byId = new Map(((profiles ?? []) as ProfileRow[]).map((p) => [p.id, p]));
    return rows.map((r) => toView(r, byId.get(r.profile_id)));
  }

  async invite(sellerId: string, input: SellerUserInviteInput, actor: EssActor): Promise<SellerUserLink> {
    siteOrigin(); // before anything is created
    const email = input.email.trim().toLowerCase();
    const supabase = getSupabaseClient();

    const seller = await loadSeller(sellerId);
    if (seller.is_first_party === true) throw firstPartyRefusal();
    if (seller.status !== 'ACTIVE') throw new ConflictError(REFUSALS.SELLER_NOT_ACTIVE);

    let profile = await findProfileByEmail(email, sellerId);
    let createdUserId: string | null = null;

    if (!profile) {
      const made = await createInvitedAccount(email, input.fullName, sellerId);
      if (made === 'EXISTS') {
        // Another press for the same email may have made the account a moment ago: read the profile once more.
        profile = await findProfileByEmail(email, sellerId);
        if (!profile) throw new ConflictError(OTHER_ACCOUNT_TEXT);
      } else {
        profile = made;
        createdUserId = made.id;
      }
    }

    // An account this call did not create: a half-finished invite of this seller is finished, anything else is refused.
    let row: UserRow | null = createdUserId ? null : await pendingRowFor(profile, sellerId);

    if (!row) {
      const { data, error } = await supabase.rpc('add_seller_user', {
        p_seller: sellerId,
        p_profile: profile.id,
        p_role: input.role,
        p_actor: actor.profileId,
      });
      if (error || !data) {
        logStage('MEMBERSHIP', sellerId, profile.id);
        const code = refusalCode(error);
        // PERSON_IS_SELLER_USER for an account made a moment ago means another press has just added it: it is a live
        // member now, so it is not removed.
        if (createdUserId && code !== 'PERSON_IS_SELLER_USER') await removeCreatedUser(createdUserId);
        if (code === 'SELLER_IS_FIRST_PARTY') throw firstPartyRefusal();
        if (code && REFUSALS[code]) throw new ConflictError(REFUSALS[code]);
        throw serverError('Could not add the seller user.');
      }
      row = data as unknown as UserRow;
    }

    const delivered = await deliverLink(sellerId, row, email, actor, NOT_FINISHED_TEXT);
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: actorKind(actor),
      sellerId,
      action: 'SELLER_USER_INVITED',
      entityType: ENTITY,
      entityId: row.id,
      details: { role: row.role, email },
    });
    return { user: toView(delivered.row, { id: profile.id, email, full_name: profile.full_name }), setPasswordLink: delivered.setPasswordLink, expiresAt: delivered.expiresAt };
  }

  async reissue(sellerId: string, userId: string, actor: EssActor): Promise<SellerUserLink> {
    siteOrigin();
    const row = await loadUser(sellerId, userId);
    if (row.revoked_at) throw new NotFoundError(NOT_FOUND_TEXT);
    const profile = await loadProfile(row.profile_id);
    if (!profile?.email) throw serverError('Could not load the seller user.');

    const delivered = await deliverLink(sellerId, row, profile.email.trim().toLowerCase(), actor, 'Could not make the link. Try Reissue access again.');
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: actorKind(actor),
      sellerId,
      action: 'SELLER_ACCESS_REISSUED',
      entityType: ENTITY,
      entityId: row.id,
      details: { expiresAt: delivered.expiresAt },
    });
    return { user: toView(delivered.row, profile), setPasswordLink: delivered.setPasswordLink, expiresAt: delivered.expiresAt };
  }

  async revoke(sellerId: string, userId: string, actor: EssActor): Promise<SellerUserView> {
    const row = await loadUser(sellerId, userId);
    if (row.revoked_at) throw new NotFoundError(NOT_FOUND_TEXT);
    const { data, error } = await getSupabaseClient().rpc('revoke_seller_user', { p_user: row.id, p_actor: actor.profileId });
    if (error || !data) {
      if (refusalCode(error) === 'NOT_ACTIVE') throw new NotFoundError(NOT_FOUND_TEXT);
      logStage('MEMBERSHIP', sellerId, row.profile_id);
      throw serverError('Could not revoke the seller user.');
    }
    await logActivity({
      actorProfileId: actor.profileId,
      actorKind: actorKind(actor),
      sellerId,
      action: 'SELLER_USER_REVOKED',
      entityType: ENTITY,
      entityId: row.id,
      details: {},
    });
    // The revoke is done: a failed profile read only leaves the name and email out of the answer.
    let profile: ProfileRow | null = null;
    try {
      profile = await loadProfile(row.profile_id);
    } catch {
      logStage('MEMBERSHIP', sellerId, row.profile_id);
    }
    return toView(data as unknown as UserRow, profile);
  }
}

export const sellerUsersService = new SellerUsersService();
