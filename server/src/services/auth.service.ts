import { createHash } from 'node:crypto';
import { getSupabaseClient, createAuthClient } from '../lib/supabase.js';
import { UserProfileResponse, UserRole } from '../types/index.js';
import { NotFoundError, BadRequestError, UnauthorizedError, ForbiddenError } from '../utils/errors.js';
import { logActivity } from './audit.service.js';
import { logger } from '../utils/logger.js';
import { clearSignInAttempts, countSignInAttempt, signInLimitedError } from './signInLimits.service.js';

const INVALID_LOGIN = 'Invalid email or password. Please check your credentials.';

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

    if (profileErr || !profile) {
      throw new NotFoundError('User profile not found');
    }

    const { data: staff, error: staffErr } = await supabase
      .from('staff')
      .select('id, role, is_active')
      .eq('profile_id', profileId)
      .single();

    if (staffErr || !staff) {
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
    const visitor = ipAddress ? createHash('sha256').update(ipAddress).digest('hex') : undefined;
    const counted = await countSignInAttempt(payload.email, visitor);
    if (!counted.allowed) throw signInLimitedError(counted.retryAfterMinutes);

    const authClient = createAuthClient();
    const { data, error } = await authClient.auth.signInWithPassword({
      email: payload.email,
      password: payload.password,
    });

    if (error || !data.session || !data.user) {
      logger.warn('Failed login attempt', { error: error?.message });
      throw new UnauthorizedError(INVALID_LOGIN);
    }

    const userProfile = await this.getCurrentUser(data.user.id).catch((err) => {
      // Not staff (a seller, for example): the same answer as a wrong password, and the counters stay, or this page
      // would tell a guesser that the password is right.
      if (!(err instanceof NotFoundError)) throw err;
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
