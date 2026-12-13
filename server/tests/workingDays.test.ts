import { describe, it, expect } from 'vitest';
import { addWorkingDays, dueState } from '../src/services/marketplace/workingDays.js';
import { LINE_TRANSITIONS, canQuote, canHandover, canClose } from '../src/services/marketplace/lineRules.js';

const ms = (iso: string) => new Date(iso).getTime();

describe('F6-13 addWorkingDays (Monday-Saturday, India time)', () => {
  it('Saturday + 1 skips Sunday, keeps the time of day', () => {
    expect(ms(addWorkingDays('2026-12-12T13:00:00+05:30', 1))).toBe(ms('2026-12-14T13:00:00+05:30'));
    expect(addWorkingDays('2026-12-12T13:00:00+05:30', 1)).toBe('2026-12-14T13:00:00+05:30');
  });
  it('Saturday 23:30 IST + 1 is Monday 23:30 IST', () => {
    expect(addWorkingDays('2026-12-12T23:30:00+05:30', 1)).toBe('2026-12-14T23:30:00+05:30');
  });
  it('a start on Sunday counts from Monday, so +1 is Tuesday', () => {
    expect(addWorkingDays('2026-12-13T10:00:00+05:30', 1)).toBe('2026-12-15T10:00:00+05:30');
  });
  it('Friday + 1 is Saturday; weekdays are plain days', () => {
    expect(addWorkingDays('2026-12-11T09:15:00+05:30', 1)).toBe('2026-12-12T09:15:00+05:30');
    expect(addWorkingDays('2026-12-07T09:15:00+05:30', 2)).toBe('2026-12-09T09:15:00+05:30');
  });
  it('+5 and +2 across a Sunday', () => {
    expect(addWorkingDays('2026-12-10T10:00:00+05:30', 5)).toBe('2026-12-16T10:00:00+05:30'); // Fri Sat Mon Tue Wed
    expect(addWorkingDays('2026-12-11T10:00:00+05:30', 2)).toBe('2026-12-14T10:00:00+05:30'); // Sat Mon
  });
  it('uses the India calendar day at the midnight boundary (UTC input)', () => {
    // 2026-12-12T18:45Z = Sun 13 Dec 00:15 IST -> counts from Monday 14 Dec 00:15 IST, +1 = Tue 00:15 IST
    expect(addWorkingDays('2026-12-12T18:45:00Z', 1)).toBe('2026-12-15T00:15:00+05:30');
    // 2026-12-12T18:25Z = Sat 23:55 IST -> Mon 23:55 IST
    expect(addWorkingDays('2026-12-12T18:25:00Z', 1)).toBe('2026-12-14T23:55:00+05:30');
  });
  it('n = 0 returns the same instant in IST (Sunday still moves to Monday)', () => {
    expect(addWorkingDays('2026-12-09T08:00:00Z', 0)).toBe('2026-12-09T13:30:00+05:30');
  });
});

describe('F6-14 dueState', () => {
  // approved Mon 7 Dec 10:00 IST
  const approvedAt = '2026-12-07T10:00:00+05:30';
  const at = (iso: string) => new Date(iso).toISOString();
  const outside = { approvedAt, sellerNotifiedAt: null, status: 'QUOTE_PENDING', isFirstParty: false };

  it('outside line, no hand-over: due 1 working day after approval, OVERDUE at exactly that time', () => {
    const d = dueState(outside, at('2026-12-08T09:59:59+05:30'));
    expect(d).toMatchObject({ handoverDueAt: '2026-12-08T10:00:00+05:30', priceDueAt: null, escalateAt: null, flag: 'ON_TIME' });
    expect(dueState(outside, at('2026-12-08T10:00:00+05:30')).flag).toBe('OVERDUE');
    expect(dueState(outside, at('2026-12-09T10:00:00+05:30')).flag).toBe('OVERDUE');
  });
  it('after hand-over: price due 2 working days after it, escalate 5 working days after it', () => {
    const handed = { ...outside, sellerNotifiedAt: '2026-12-08T11:00:00+05:30' };
    const d = dueState(handed, at('2026-12-10T10:59:59+05:30'));
    expect(d).toEqual({ handoverDueAt: null, priceDueAt: '2026-12-10T11:00:00+05:30', escalateAt: '2026-12-14T11:00:00+05:30', flag: 'ON_TIME' });
    expect(dueState(handed, at('2026-12-10T11:00:00+05:30')).flag).toBe('OVERDUE');
    expect(dueState(handed, at('2026-12-14T10:59:59+05:30')).flag).toBe('OVERDUE');
    expect(dueState(handed, at('2026-12-14T11:00:00+05:30')).flag).toBe('ESCALATE');
  });
  it('ESS line: no hand-over due, price clock starts at approval, never escalates', () => {
    const ess = { ...outside, isFirstParty: true };
    expect(dueState(ess, at('2026-12-09T09:59:59+05:30'))).toEqual({
      handoverDueAt: null, priceDueAt: '2026-12-09T10:00:00+05:30', escalateAt: null, flag: 'ON_TIME',
    });
    expect(dueState(ess, at('2026-12-09T10:00:00+05:30')).flag).toBe('OVERDUE');
    expect(dueState(ess, at('2027-01-30T10:00:00+05:30')).flag).toBe('OVERDUE');
  });
  it('QUOTED lines have no flag; closed lines have nothing', () => {
    expect(dueState({ ...outside, status: 'QUOTED', sellerNotifiedAt: '2026-12-08T11:00:00+05:30' }, at('2027-01-01T00:00:00Z')).flag).toBeNull();
    expect(dueState({ ...outside, status: 'FULFILLED' }, at('2027-01-01T00:00:00Z'))).toEqual({
      handoverDueAt: null, priceDueAt: null, escalateAt: null, flag: null,
    });
    expect(dueState({ ...outside, status: 'CANCELLED' }, at('2027-01-01T00:00:00Z')).flag).toBeNull();
  });
});

describe('F6-01 LINE_TRANSITIONS', () => {
  it('is exactly the plan table', () => {
    expect(LINE_TRANSITIONS).toEqual({
      QUOTE_PENDING: ['QUOTED', 'FULFILLED', 'CANCELLED'],
      QUOTED: ['QUOTED', 'FULFILLED', 'CANCELLED'],
      FULFILLED: [],
      CANCELLED: [],
    });
  });
  const states = ['QUOTE_PENDING', 'QUOTED', 'FULFILLED', 'CANCELLED', 'PENDING', 'WHATEVER'] as const;
  const open = (s: string) => s === 'QUOTE_PENDING' || s === 'QUOTED';
  it.each(states.flatMap((a) => states.map((b) => [a, b] as const)))('%s -> %s', (a, b) => {
    const allowed = ((LINE_TRANSITIONS as Record<string, string[]>)[a] ?? []).includes(b);
    expect(allowed).toBe(open(a) && ['QUOTED', 'FULFILLED', 'CANCELLED'].includes(b));
  });
});

describe('canQuote / canHandover / canClose', () => {
  const ess = { is_first_party: true, status: 'ACTIVE' };
  const out = { is_first_party: false, status: 'ACTIVE' };
  const susp = { is_first_party: false, status: 'SUSPENDED' };
  const pending = { line_status: 'QUOTE_PENDING', seller_notified_at: null };
  const handed = { line_status: 'QUOTE_PENDING', seller_notified_at: '2026-12-08T11:00:00+05:30' };

  it('quote: ESS needs no hand-over; outside needs one; suspended never; closed never', () => {
    expect(canQuote(pending, ess).ok).toBe(true);
    expect(canQuote(pending, out)).toMatchObject({ ok: false });
    expect(canQuote(handed, out).ok).toBe(true);
    expect(canQuote({ ...handed, line_status: 'QUOTED' }, out).ok).toBe(true);
    expect(canQuote(handed, susp).ok).toBe(false);
    expect(canQuote({ ...handed, line_status: 'FULFILLED' }, out).ok).toBe(false);
  });
  it('hand-over: outside, active, open only', () => {
    expect(canHandover(pending, out).ok).toBe(true);
    expect(canHandover(pending, ess).ok).toBe(false);
    expect(canHandover(pending, susp).ok).toBe(false);
    expect(canHandover({ ...pending, line_status: 'CANCELLED' }, out).ok).toBe(false);
  });
  it('close: not taken always allowed on an open line; sold needs an active seller', () => {
    expect(canClose(pending, susp, 'NOT_TAKEN').ok).toBe(true);
    expect(canClose(pending, susp, 'SOLD').ok).toBe(false);
    expect(canClose(pending, out, 'SOLD').ok).toBe(true);
    expect(canClose({ ...pending, line_status: 'FULFILLED' }, out, 'NOT_TAKEN').ok).toBe(false);
  });
});
