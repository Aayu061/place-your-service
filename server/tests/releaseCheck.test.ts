import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { releaseCheck } from '../../scripts/release-check.mjs';

/** Runs the check against invented answers; time only moves when the check waits. */
async function check(answer: (url: string, call: number) => { status: number; commit?: string }) {
  let time = 0;
  const calls: Record<string, number> = {};
  const result = await releaseCheck({
    url: 'health',
    alsoCheck: ['ready'],
    commit: 'abcdef0123456',
    waitMs: 15 * 60_000,
    now: () => time,
    sleep: async (ms: number) => void (time += ms),
    get: async (url: string) => {
      calls[url] = (calls[url] ?? 0) + 1;
      const a = answer(url, calls[url]);
      return { status: a.status, body: a.commit ? { data: { commit: a.commit } } : null };
    },
  });
  return { result, minutes: time / 60_000, calls };
}
const NEW = { status: 200, commit: 'abcdef0' };
const OLD = { status: 200, commit: '1111111' };

describe('release check', () => {
  it('OK: the new commit is live and every address answers 200 three times', async () => {
    const r = await check((url, n) => (url === 'health' ? (n < 4 ? OLD : NEW) : { status: 200 }));
    expect(r.result).toBe('OK');
    expect(r.calls.ready).toBe(3);
  });

  it('NOT_DEPLOYED: the old commit still answers after 15 minutes', async () => {
    const r = await check(() => OLD);
    expect(r.result).toBe('NOT_DEPLOYED');
    expect(r.minutes).toBeGreaterThanOrEqual(15);
    expect(r.calls.ready).toBeUndefined();
  });

  it.each([429, 502, 0])('UNREACHABLE: only %i (sleeping server or no answer)', async (status) => {
    expect((await check(() => ({ status }))).result).toBe('UNREACHABLE');
  });

  it('BROKEN: the new commit answers, but the database check fails three times', async () => {
    expect((await check((url) => (url === 'health' ? NEW : { status: 503 }))).result).toBe('BROKEN');
  });

  it('one or two failures right after the start are forgiven', async () => {
    expect((await check((url, n) => (url === 'health' ? NEW : { status: n <= 2 ? 503 : 200 }))).result).toBe('OK');
  });
});
