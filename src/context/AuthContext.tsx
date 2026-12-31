import React, { useState, useEffect, useCallback } from 'react';
import { Session, isAuthRetryableFetchError } from '@supabase/supabase-js';
import { getSupabaseClient } from '@/services/supabase';
import { apiClient, ApiError, SECOND_STEP_REQUIRED } from '@/services/api/client';
import { UserProfile, UserRole } from '@/domain/types';
import { AuthContext } from './authContextDef';

interface MeApiResponse {
  user: {
    userId: string;
    email: string;
    fullName: string;
    role: UserRole;
    profileId: string;
    staffId?: string;
    isActive: boolean;
    phone?: string | null;
    avatarUrl?: string | null;
  };
}

/** The session is good, only the code is missing: it must not be signed out. */
const needsCode = (err: unknown) => err instanceof ApiError && err.code === SECOND_STEP_REQUIRED;

const NOT_REACHED = 'We could not reach the server. Please reload the page in a minute; you do not need to sign in again.';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [secondStepRequired, setSecondStepRequired] = useState(false);

  /**
   * Resolves server-verified user profile & role via the Express backend.
   * Never trusts client-side local tokens or roles for authorization.
   */
  const fetchUserProfile = useCallback(async (): Promise<UserProfile | null> => {
    try {
      const response = await apiClient.get<MeApiResponse>('/auth/me');
      if (response && response.user) {
        if (!response.user.isActive) {
          throw new Error('Account is inactive. Please contact the system administrator.');
        }

        return {
          id: response.user.userId,
          email: response.user.email,
          fullName: response.user.fullName,
          role: response.user.role,
          isActive: response.user.isActive,
          phone: response.user.phone,
          avatarUrl: response.user.avatarUrl,
        };
      }
      return null;
    } catch (err) {
      if (needsCode(err)) throw err;
      if (err instanceof ApiError) {
        if (err.statusCode === 403) {
          throw new Error('Account is inactive. Please contact the system administrator.');
        }
        if (err.statusCode === 401) {
          return null;
        }
      }
      throw err;
    }
  }, []);

  /**
   * Initial session restoration:
   * Validates existing stored Supabase session, syncs token with ApiClient,
   * resolves server-side role, and clears the loading state to avoid UI flicker.
   */
  useEffect(() => {
    let isMounted = true;
    const supabase = getSupabaseClient();

    apiClient.setSecondStepHandler(() => {
      if (!isMounted) return;
      setUser(null);
      setSecondStepRequired(true);
    });
    apiClient.setTokenRefresher(
      supabase
        ? async () => {
            try {
              const { data, error: refreshErr } = await supabase.auth.refreshSession();
              if (refreshErr || !data.session?.access_token) {
                // If refresh failed (e.g. invalid grant / 400), clean up dead storage. Not when only the internet is gone.
                if (!isAuthRetryableFetchError(refreshErr)) await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
                return null;
              }
              if (isMounted) setSession(data.session);
              return data.session.access_token;
            } catch {
              await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
              return null;
            }
          }
        : null
    );

    const initializeAuth = async () => {
      if (!supabase) {
        apiClient.setAuthToken(null);
        if (isMounted) {
          setSession(null);
          setUser(null);
          setError('Authentication is not configured. Contact your system administrator.');
          setIsLoading(false);
        }
        return;
      }

      try {
        const { data, error: sessionErr } = await supabase.auth.getSession();
        if (sessionErr) throw sessionErr;

        if (data.session && data.session.access_token) {
          apiClient.setAuthToken(data.session.access_token);
          if (isMounted) setSession(data.session);

          try {
            const profile = await fetchUserProfile();
            if (isMounted) setUser(profile);
          } catch (profileErr) {
            if (needsCode(profileErr)) return; // the handler above shows the code screen
            // The server gave no useful answer (asleep, no internet): the sign-in stays, a reload tries again.
            if (profileErr instanceof ApiError) {
              apiClient.setAuthToken(null);
              if (isMounted) {
                setSession(null);
                setUser(null);
                setError(NOT_REACHED);
              }
              return;
            }
            // If inactive or unauthorized, cleanly sign out
            await supabase.auth.signOut({ scope: 'local' });
            apiClient.setAuthToken(null);
            if (isMounted) {
              setSession(null);
              setUser(null);
              setError(profileErr instanceof Error ? profileErr.message : 'Session verification failed');
            }
          }
        } else {
          apiClient.setAuthToken(null);
          if (isMounted) {
            setSession(null);
            setUser(null);
          }
        }
      } catch (err) {
        console.warn('[AuthContext] Session restoration error:', err);
        if (isAuthRetryableFetchError(err)) {
          apiClient.setAuthToken(null);
          if (isMounted) setError(NOT_REACHED);
          return;
        }
        // Cleanly purge invalid or revoked session from storage
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
        apiClient.setAuthToken(null);
        if (isMounted) {
          setSession(null);
          setUser(null);
        }
      } finally {
        if (isMounted) setIsLoading(false);
      }
    };

    initializeAuth();

    // Listen for auth state transitions (sign in, sign out, token refresh)
    const { data: authListener } = supabase?.auth.onAuthStateChange(
      async (event, currentSession) => {
        if (!isMounted) return;

        if (event === 'SIGNED_OUT' || !currentSession) {
          apiClient.setAuthToken(null);
          setSession(null);
          setUser(null);
          setSecondStepRequired(false);
          setIsLoading(false);
          return;
        }

        // MFA_CHALLENGE_VERIFIED: the code was given, here or in another tab
        if ((event === 'TOKEN_REFRESHED' || event === 'MFA_CHALLENGE_VERIFIED') && currentSession) {
          apiClient.setAuthToken(currentSession.access_token);
          setSession(currentSession);
        }
      }
    ) ?? { data: { subscription: { unsubscribe: () => {} } } };

    return () => {
      isMounted = false;
      apiClient.setTokenRefresher(null);
      apiClient.setSecondStepHandler(null);
      authListener?.subscription?.unsubscribe();
    };
  }, [fetchUserProfile]);

  /**
   * Log into Supabase Auth with email & password, then verify with Express backend.
   */
  const login = async (email: string, password: string): Promise<{ success: boolean; error?: string }> => {
    setError(null);
    setIsLoading(true);

    const cleanEmail = email.trim().toLowerCase();
    const supabase = getSupabaseClient();

    if (!supabase) {
      const errorMsg = 'Authentication is not configured. Contact your system administrator.';
      setError(errorMsg);
      setIsLoading(false);
      return { success: false, error: errorMsg };
    }

    try {
      const { data, error: signInErr } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });

      if (signInErr || !data.session) {
        const errorMsg = 'Invalid email or password. Please check your credentials.';
        setError(errorMsg);
        setIsLoading(false);
        return { success: false, error: errorMsg };
      }

      // Keep the bearer token in memory and let Supabase Auth own session persistence.
      apiClient.setAuthToken(data.session.access_token);
      setSession(data.session);

      // Verify and resolve server role
      try {
        const profile = await fetchUserProfile();
        if (!profile) {
          throw new Error('Authorized user record not found.');
        }

        setUser(profile);
        setIsLoading(false);
        return { success: true };
      } catch (err) {
        if (needsCode(err)) {
          setIsLoading(false);
          return { success: true };
        }
        // If inactive or unauthorized, terminate the Supabase session immediately.
        await supabase.auth.signOut({ scope: 'local' });
        apiClient.setAuthToken(null);
        setSession(null);
        setUser(null);

        const errorMsg = err instanceof Error ? err.message : 'Authentication denied by server authorization.';
        setError(errorMsg);
        setIsLoading(false);
        return { success: false, error: errorMsg };
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'An unexpected error occurred during login.';
      setError(errorMsg);
      setIsLoading(false);
      return { success: false, error: errorMsg };
    }
  };

  /**
   * Terminate active session and clear all authentication tokens.
   */
  const logout = async (): Promise<void> => {
    setIsLoading(true);
    try {
      // Notify backend audit trail
      try {
        await apiClient.post('/auth/logout');
      } catch {
        // non-blocking
      }

      const supabase = getSupabaseClient();
      if (supabase) {
        await supabase.auth.signOut();
      }
    } finally {
      apiClient.setAuthToken(null);
      setSession(null);
      setUser(null);
      setSecondStepRequired(false);
      setError(null);
      setIsLoading(false);
    }
  };

  const finishSecondStep = async (): Promise<void> => {
    const profile = await fetchUserProfile().catch((err) => {
      if (err instanceof ApiError) throw new Error('The code was right, but we could not reach the server. Please try again with the next code.');
      throw err;
    });
    if (!profile) throw new Error('Please sign out and sign in again.');
    setUser(profile);
    setSecondStepRequired(false);
  };

  const refreshUser = async (): Promise<void> => {
    try {
      const profile = await fetchUserProfile();
      setUser(profile);
    } catch {
      // Keep existing state
    }
  };

  const clearError = () => setError(null);

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        isLoading,
        error,
        login,
        logout,
        clearError,
        refreshUser,
        secondStepRequired,
        finishSecondStep,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

