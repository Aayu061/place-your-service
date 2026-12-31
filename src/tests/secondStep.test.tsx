import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// @ts-expect-error React 19 act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const fake = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/services/supabase', () => ({ getSupabaseClient: () => fake.client }));

import { AuthProvider } from '@/context/AuthContext';
import { useAuth } from '@/hooks/useAuth';
import { SecondStep, SecondStepForm } from '@/pages/SecondStep';
import { ApiClient, apiClient } from '@/services/api/client';

const ME = { user: { userId: 'u1', email: 'a@x', fullName: 'Asha', role: 'ADMIN', profileId: 'u1', isActive: true } };
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (code: string) => answer(403, { success: false, error: { code, message: code } });

let factors: Array<{ id: string; factor_type: string; status: string }>;
let stored: { access_token: string } | null;
let demand: boolean; // STAFF_2STEP_REQUIRED on the server
let listener: (event: string, session: unknown) => void;
let mfa: Record<string, ReturnType<typeof vi.fn>>;
let signOut: ReturnType<typeof vi.fn>;
let container: HTMLDivElement;
let root: Root;

const Screen = () => {
  const auth = useAuth();
  if (auth.user) return <button onClick={() => void apiClient.get('/customers').catch(() => undefined)}>Inside</button>;
  if (auth.secondStepRequired) return <SecondStep onDone={auth.finishSecondStep!} onSignOut={() => void auth.logout()} />;
  return <button onClick={() => void auth.login('a@x', 'pw')}>Login {auth.error}</button>;
};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
const show = async (ui: React.ReactNode = <AuthProvider><Screen /></AuthProvider>) => {
  await act(async () => root.render(ui));
  await settle();
};
const press = async (label: string) => {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label))!;
  await act(async () => button.click());
  await settle();
};
const type = async (code: string) => {
  const input = container.querySelector('#second-step-code') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, code);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await press('Continue');
};

beforeEach(() => {
  factors = [{ id: 'f1', factor_type: 'totp', status: 'verified' }];
  stored = null;
  demand = true;
  signOut = vi.fn(async () => ({ error: null }));
  mfa = {
    listFactors: vi.fn(async () => ({ data: { all: factors }, error: null })),
    unenroll: vi.fn(async () => ({ data: {}, error: null })),
    enroll: vi.fn(async () => {
      factors = [{ id: 'new', factor_type: 'totp', status: 'unverified' }];
      return { data: { id: 'new', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg fill="#000"/>', secret: 'KEY234' } }, error: null };
    }),
    challengeAndVerify: vi.fn(async ({ code }: { code: string }) => {
      if (code !== '123456') return { data: null, error: { code: 'mfa_verification_failed', status: 422, message: 'Invalid TOTP code entered' } };
      stored = { access_token: 'with-code' };
      return { data: stored, error: null };
    }),
  };
  fake.client = {
    auth: {
      mfa,
      signOut,
      getSession: async () => ({ data: { session: stored }, error: null }),
      refreshSession: async () => ({ data: { session: stored }, error: null }),
      signInWithPassword: async () => ({ data: { session: (stored = { access_token: 'password-only' }) }, error: null }),
      onAuthStateChange: (fn: typeof listener) => ((listener = fn), { data: { subscription: { unsubscribe: () => undefined } } }),
    },
  };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const token = new Headers(init.headers).get('Authorization');
    return demand && token !== 'Bearer with-code' ? refusal('SECOND_STEP_REQUIRED') : answer(200, { success: true, data: ME });
  }));
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  apiClient.setAuthToken(null);
  vi.unstubAllGlobals();
});

describe('second sign-in step', () => {
  it('password, then the code, then in; the session is not thrown away in between', async () => {
    await show();
    await press('Login');
    expect(container.textContent).toContain('Code from your authenticator app');
    await type('123 456');
    expect(mfa.challengeAndVerify).toHaveBeenCalledWith({ factorId: 'f1', code: '123456' });
    expect(container.textContent).toBe('Inside');
    expect(signOut).not.toHaveBeenCalled();
  });

  it('a wrong code is said in plain words, and the next one is accepted', async () => {
    await show();
    await press('Login');
    await type('000000');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('This code is not right. Wait for the next code and try again.');
    await type('123456');
    expect(container.textContent).toBe('Inside');
  });

  it('letters or too few numbers are not sent', async () => {
    await show();
    await press('Login');
    await type('12a');
    expect(mfa.challengeAndVerify).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Type the 6 numbers');
  });

  it('a page reload in between asks for the code again, and Sign out leads back to the password', async () => {
    stored = { access_token: 'password-only' };
    await show();
    expect(container.textContent).toContain('Code from your authenticator app');
    await press('Sign out');
    expect(signOut).toHaveBeenCalled();
    expect(container.textContent).toContain('Login');
  });

  it('not set up yet: Start removes an unfinished set-up, shows picture and key, then the code lets in', async () => {
    factors = [{ id: 'old', factor_type: 'totp', status: 'unverified' }];
    await show();
    await press('Login');
    expect(mfa.enroll).not.toHaveBeenCalled();
    await press('Start');
    expect(mfa.unenroll).toHaveBeenCalledWith({ factorId: 'old' });
    expect(container.querySelector('img')!.getAttribute('src')).toBe('data:image/svg+xml;utf-8,%3Csvg%20fill%3D%22%23000%22%2F%3E');
    expect(container.textContent).toContain('KEY234');
    await type('123456');
    expect(mfa.challengeAndVerify).toHaveBeenCalledWith({ factorId: 'new', code: '123456' });
    expect(container.textContent).toBe('Inside');
  });

  it('set-up finished in another tab meanwhile: Start does not enrol again, it asks for the code', async () => {
    factors = [];
    await show();
    await press('Login');
    factors = [{ id: 'f1', factor_type: 'totp', status: 'verified' }];
    await press('Start');
    expect(mfa.enroll).not.toHaveBeenCalled();
    await type('123456');
    expect(container.textContent).toBe('Inside');
  });

  it('the app was removed (lost phone) while the code screen was open: the set-up is offered', async () => {
    await show();
    await press('Login');
    factors = [];
    await type('123456');
    expect(container.textContent).toContain('press Start');
  });

  it('the code was right but the server gives no answer: says so', async () => {
    await show();
    await press('Login');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await type('123456');
    expect(container.textContent).toContain('The code was right, but we could not reach the server');
  });

  it('the set-up cannot start: says that, not something about a code', async () => {
    factors = [];
    mfa.enroll.mockResolvedValueOnce({ data: null, error: { status: 500 } });
    await show();
    await press('Login');
    await press('Start');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('We could not start the set-up. Please try again in a minute.');
  });

  it('setting off: a person who has set it up goes straight in', async () => {
    demand = false;
    await show();
    await press('Login');
    expect(container.textContent).toBe('Inside');
  });

  it('switched on in the middle of work: the next request shows the code screen', async () => {
    demand = false;
    await show();
    await press('Login');
    demand = true;
    await press('Inside');
    expect(container.textContent).toContain('Code from your authenticator app');
  });

  it('the code given in another tab: this tab goes on with the new session', async () => {
    demand = false;
    await show();
    await press('Login');
    await act(async () => listener('MFA_CHALLENGE_VERIFIED', { access_token: 'with-code' }));
    demand = true;
    await press('Inside');
    expect(container.textContent).toBe('Inside');
  });

  it('any other 403 still ends the sign-in, in this browser only', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => refusal('FORBIDDEN')));
    await show();
    await press('Login');
    expect(container.textContent).toContain('Account is inactive');
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('PYS gives no answer when the page opens: the sign-in is kept for the next reload', async () => {
    stored = { access_token: 'with-code' };
    vi.stubGlobal('fetch', vi.fn(async () => answer(500, { success: false, error: { code: 'X', message: 'x' } })));
    await show();
    expect(container.textContent).toContain('We could not reach the server');
    expect(signOut).not.toHaveBeenCalled();
  });

  it('opened from the menu by someone who has it: says so, asks nothing', async () => {
    await show(<SecondStepForm required={false} onDone={() => undefined} />);
    expect(container.textContent).toBe('The second step is on for your account.');
  });

  it('Supabase not reachable: Try again', async () => {
    mfa.listFactors.mockResolvedValueOnce({ data: null, error: { status: 0, message: 'secret detail' } });
    await show(<SecondStepForm required onDone={() => undefined} />);
    expect(container.textContent).not.toContain('secret detail');
    await press('Try again');
    expect(container.textContent).toContain('Code from your authenticator app');
  });

  it('only this refusal calls the handler', async () => {
    const client = new ApiClient('http://x');
    const handler = vi.fn();
    client.setSecondStepHandler(handler);
    vi.stubGlobal('fetch', vi.fn(async () => refusal('FORBIDDEN')));
    await expect(client.get('/a')).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });
});
