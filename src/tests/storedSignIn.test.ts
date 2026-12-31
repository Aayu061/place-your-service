import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// The real Supabase library, with a stored sign-in whose hour is over.
vi.mock('@/config/env', () => ({ config: { supabase: { url: 'https://abc.supabase.co', anonKey: 'anon', isConfigured: true } } }));

const KEY = 'sb-abc-auth-token';
const user = { id: 'u1', email: 'a@x', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' };
const session = (access: string, refresh: string, inSeconds: number) => ({
  access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + inSeconds, user,
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const open = async () => {
  vi.resetModules();
  const client = (await import('@/services/supabase')).getSupabaseClient()!;
  const { data } = await client.auth.getSession();
  await client.auth.stopAutoRefresh();
  return data.session;
};

beforeEach(() => localStorage.setItem(KEY, JSON.stringify(session('old', 'r1', -7200))));
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('two hours away: renewed without signing in', async () => {
  const fetchMock = vi.fn(async () => json(200, session('fresh', 'r2', 3600)));
  vi.stubGlobal('fetch', fetchMock);
  expect((await open())?.access_token).toBe('fresh');
  expect(JSON.parse(localStorage.getItem(KEY)!).refresh_token).toBe('r2');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('the renewal is refused: one try, then the stored sign-in is gone (no loop)', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const fetchMock = vi.fn(async () => json(400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await open()).toBeNull();
  expect(localStorage.getItem(KEY)).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
