import { getSupabaseClient } from '@/services/supabase';
import { apiClient } from '@/services/api/client';

/**
 * The second sign-in step: a code from an authenticator app, checked by Supabase. Whether somebody needs it is decided
 * by the PYS server (403 SECOND_STEP_REQUIRED). The set-up is shared with the ESS office. Never log a code or a key.
 */
const TRY_AGAIN = 'We could not check the code. Please try again in a minute.';

function mfa() {
  const client = getSupabaseClient();
  if (!client) throw new Error(TRY_AGAIN);
  return client.auth.mfa;
}

/** In plain words; Supabase's own text is never shown. */
function problem(error: { code?: string; status?: number }): Error {
  if (error.code === 'mfa_verification_failed') return new Error('This code is not right. Wait for the next code and try again.');
  if (error.status === 429) return new Error('Too many tries. Please wait a minute and try again.');
  return new Error(TRY_AGAIN);
}

async function authenticatorApps() {
  const { data, error } = await mfa().listFactors();
  if (error) throw problem(error);
  return data.all.filter((f) => f.factor_type === 'totp');
}

export async function isSetUp(): Promise<boolean> {
  return (await authenticatorApps()).some((f) => f.status === 'verified');
}

/** Starts afresh: a set-up that was never finished is removed first. */
export async function startSetUp(): Promise<{ picture: string; key: string }> {
  for (const old of await authenticatorApps()) {
    if (old.status === 'verified') continue;
    const { error } = await mfa().unenroll({ factorId: old.id });
    if (error) throw problem(error);
  }
  const { data, error } = await mfa().enroll({ factorType: 'totp', friendlyName: 'Authenticator app', issuer: 'Place Your Service' });
  if (error) throw problem(error);
  // Supabase gives a plain svg after "data:image/svg+xml;utf-8,": encoded, so that no sign in it can end the address.
  const svg = data.totp.qr_code.replace(/^data:image\/svg\+xml;utf-8,/, '');
  return { picture: `data:image/svg+xml;utf-8,${encodeURIComponent(svg)}`, key: data.totp.secret };
}

/** Checks the code and goes on with the new session. It is always checked against the account's own app. */
export async function checkCode(code: string): Promise<void> {
  const apps = await authenticatorApps();
  const app = apps.find((f) => f.status === 'verified') ?? apps[0];
  if (!app) throw new Error(TRY_AGAIN);
  const { data, error } = await mfa().challengeAndVerify({ factorId: app.id, code });
  if (error) throw problem(error);
  apiClient.setAuthToken(data.access_token);
}
