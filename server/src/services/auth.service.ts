import { createHash } from 'node:crypto';
import { getSupabaseClient, createAuthClient } from '../lib/supabase.js';
import { UserProfileResponse, UserRole } from '../types/index.js';
import { NotFoundError, BadRequestError, UnauthorizedError, ForbiddenError } from '../utils/errors.js';
import { logActivity } from './audit.service.js';
import { logger } from '../utils/logger.js';
import { visitorAddress } from '../utils/visitorAddress.js';
import {
  SignInCheckUnavailableError,
  clearSignInAttempts,
  countSignInAttempt,
  isSupabaseRefusal,
  signInLimitedError,
} from './signInLimits.service.js';

const INVALID_LOGIN = 'Invalid email or password. Please check your credentials.';

/** PostgREST's code for "no row" on .single(). */
const NO_ROW = 'PGRST116';

/** A read that failed, not a missing record. Still a 404 to every caller that does not ask; login does. */
class ProfileReadError extends NotFoundError {}

export class AuthService {
  /**
   * Retrieves profile and operational role details for an authenticated user.
   */
  public async getCurrentUser(profileId: string): Promise<UserProfileResponse> {
    const supabase = getSupabaseClient();

    const { data: profile, error: profileErr } = await supabase
      .from('profiles')
      .select('id, full_name, email, phone, avatar_url')
      .eq('id', profileId)
      .single();

    if (profileErr && profileErr.code !== NO_ROW) throw new ProfileReadError('User profile not found');
    if (!profile) {
      throw new NotFoundError('User profile not found');
    }

    const { data: staff, error: staffErr } = await supabase
      .from('staff')
      .select('id, role, is_active')
      .eq('profile_id', profileId)
      .single();

    if (staffErr && staffErr.code !== NO_ROW) throw new ProfileReadError('Staff authorization record not found');
    if (!staff) {
      throw new NotFoundError('Staff authorization record not found');
    }

    return {
      userId: profile.id,
      email: profile.email,
      fullName: profile.full_name,
      role: staff.role as UserRole,
      profileId: profile.id,
      staffId: staff.id,
      isActive: staff.is_active,
      phone: profile.phone,
      avatarUrl: profile.avatar_url,
    };
  }

  /**
   * Authenticates user via Supabase Auth and returns JWT token & user profile details.
   * Every try is counted first, under the same email counters as the website's sign-in pages (S14 R2.5).
   */
  public async login(
    payload: { email: string; password: string },
    ipAddress?: string
  ): Promise<{
    token: string;
    session: {
      access_token: string;
      refresh_token: string;
      expires_at?: number;
    };
    user: UserProfileResponse;
  }> {
    const address = visitorAddress(ipAddress);
    const visitor = address ? createHash('sha256').update(address).digest('hex') : undefined;
    const counted = await countSignInAttempt(payload.email, visitor);
    if (!counted.allowed) throw signInLimitedError(counted.retryAfterMinutes);

    const authClient = createAuthClient();
    const answer = await authClient.auth
      .signInWithPassword({ email: payload.email, password: payload.password })
      .catch(() => null);
    // Supabase unreachable or broken is not a wrong password. Its own text is never logged.
    if (!answer || (answer.error && !isSupabaseRefusal(answer.error))) {
      logger.error('The password could not be checked at sign-in');
      throw new SignInCheckUnavailableError();
    }
    const { data, error } = answer;

    if (error || !data.session || !data.user) {
      logger.warn('Failed login attempt', { supabaseStatus: error?.status });
      throw new UnauthorizedError(INVALID_LOGIN);
    }

    const userProfile = await this.getCurrentUser(data.user.id).catch((err) => {
      if (err instanceof ProfileReadError || !(err instanceof NotFoundError)) {
        logger.error('The staff record could not be read at sign-in');
        throw new SignInCheckUnavailableError();
      }
      // Not staff (a seller, for example): the same answer as a wrong password, and the counters stay, or this page
      // would tell a guesser that the password is right.
      logger.warn('Failed login attempt', { error: 'No staff record' });
      throw new UnauthorizedError(INVALID_LOGIN);
    });

    if (!userProfile.isActive) {
      logger.warn('Inactive user attempted login', { userId: data.user.id });
      throw new ForbiddenError('Account is inactive. Please contact the system administrator.');
    }

    // The password was right: a counter that could not be cleared (already logged) must not stop the sign-in.
    await clearSignInAttempts(payload.email, visitor).catch(() => undefined);

    await logActivity({
      actorProfileId: userProfile.profileId,
      action: 'USER_LOGIN',
      entityType: 'session',
      entityId: data.user.id,
      details: { email: payload.email, role: userProfile.role },
      ipAddress,
    });

    return {
      token: data.session.access_token,
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_at: data.session.expires_at,
      },
      user: userProfile,
    };
  }
}

export const authService = new AuthService();
