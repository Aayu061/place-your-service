import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertSecondStep, tokenLevel } from '../src/utils/secondStep.js';
import { fakeJwt } from './helpers/sellerFakeDb.js';

// Every staff route with the setting on: sellerTokenEverywhere.test.ts.
vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn(), createAuthClient: vi.fn() }));

const password = fakeJwt({ sub: 'u', aal: 'aal1' });
const withCode = fakeJwt({ sub: 'u', aal: 'aal2' });
const factor = (status: string) => ({ factors: [{ status }] });
const refused = (token: string, user: object, mustUse: boolean) => {
  try {
    assertSecondStep(token, user, mustUse);
    return false;
  } catch (err) {
    expect(err).toMatchObject({ statusCode: 403, code: 'SECOND_STEP_REQUIRED' });
    return true;
  }
};
afterEach(() => vi.unstubAllEnvs());

describe('second sign-in step', () => {
  it.each([
    ['no level', fakeJwt({ sub: 'u' })],
    ['another word', fakeJwt({ aal: 'AAL2' })],
    ['a list', fakeJwt({ aal: ['aal2'] })],
    ['null', fakeJwt(null as never)],
    ['not a token', 'aal2'],
    ['broken', 'a.%%%.c'],
    ['empty', ''],
  ])('%s counts as password only', (_what, token) => expect(tokenLevel(token)).toBe('aal1'));

  it('on: who must use it, and who set it up, needs the code', () => {
    vi.stubEnv('STAFF_2STEP_REQUIRED', 'true');
    expect(refused(password, {}, true)).toBe(true);
    expect(refused(password, factor('verified'), false)).toBe(true);
    expect(refused(password, {}, false)).toBe(false);
    expect(refused(password, factor('unverified'), false)).toBe(false);
    expect(refused(withCode, factor('verified'), true)).toBe(false);
  });

  it.each([undefined, '', 'false', 'yes', '1'])('setting %s: off, also for a person who set it up', (value) => {
    vi.stubEnv('STAFF_2STEP_REQUIRED', value as string);
    expect(refused(password, factor('verified'), true)).toBe(false);
  });
});
