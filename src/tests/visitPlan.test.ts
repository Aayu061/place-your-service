import { describe, expect, it } from 'vitest';
import { calculateVisitDates, calculateWarrantyVisitDates, previewVisitDates, splitVisits } from '../utils/visitPlan';

// The first block is the same as in server/tests/visitPlan.test.ts: both sides must give the same dates.
describe('visit dates from the number of included visits', () => {
  it('puts the visits on the same day of the month when the months divide evenly', () => {
    expect(calculateVisitDates('2026-01-01', '2026-12-31', 4)).toEqual(['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01']);
    expect(calculateVisitDates('2026-01-01', '2026-12-31', 3)).toEqual(['2026-01-01', '2026-05-01', '2026-09-01']);
    expect(calculateVisitDates('2026-01-01', '2026-12-31', 6)[5]).toBe('2026-11-01');
    expect(calculateVisitDates('2026-01-01', '2026-12-31', 12)[11]).toBe('2026-12-01');
    expect(calculateVisitDates('2026-01-01', '2026-12-31', 1)).toEqual(['2026-01-01']);
  });

  it('starts from the first visit day', () => {
    expect(calculateVisitDates('2026-01-01', '2026-12-31', 4, '2026-02-10')).toEqual(['2026-02-10', '2026-05-10', '2026-08-10', '2026-11-10']);
  });

  it('divides the days that are left when the months do not fit', () => {
    const five = calculateVisitDates('2026-01-01', '2026-12-31', 5);
    expect(five).toEqual(['2026-01-01', '2026-03-15', '2026-05-27', '2026-08-08', '2026-10-20']);
    const late = calculateVisitDates('2026-01-01', '2026-12-31', 4, '2026-11-01');
    expect(late).toHaveLength(4);
    expect(late[0]).toBe('2026-11-01');
    expect(late[3] <= '2026-12-31').toBe(true);
  });

  it('keeps to the last day of a short month', () => {
    expect(calculateVisitDates('2027-08-31', '2028-08-30', 2)).toEqual(['2027-08-31', '2028-02-29']);
    expect(calculateVisitDates('2026-08-31', '2027-08-30', 2)).toEqual(['2026-08-31', '2027-02-28']);
  });

  it('always gives the asked number of different dates, inside the contract and in order', () => {
    for (const [start, end] of [['2026-01-31', '2027-01-30'], ['2026-02-28', '2029-02-27'], ['2026-03-05', '2026-06-20']]) {
      for (let visits = 1; visits <= 40; visits++) {
        const dates = calculateVisitDates(start, end, visits);
        expect(dates).toHaveLength(visits);
        expect(new Set(dates).size).toBe(visits);
        expect([...dates].sort()).toEqual(dates);
        expect(dates[0] >= start && dates[visits - 1] <= end).toBe(true);
      }
    }
  });

  it('explains what is wrong', () => {
    expect(() => calculateVisitDates('2026-12-31', '2026-01-01', 1)).toThrow('end date cannot be before');
    expect(() => calculateVisitDates('2026-01-01', '2026-12-31', 2, '2027-01-01')).toThrow('first visit date must be inside');
    expect(() => calculateVisitDates('2026-01-01', '2026-01-03', 4)).toThrow('more visits than days');
    expect(() => calculateVisitDates('2026-02-30', '2026-12-31', 1)).toThrow('not a valid date');
  });

  it('spreads warranty visits inside the warranty, or follows the first visit day', () => {
    expect(calculateWarrantyVisitDates('2026-11-13', '2027-11-12', 2)).toEqual(['2027-03-13', '2027-07-13']);
    expect(calculateWarrantyVisitDates('2026-11-13', '2027-11-12', 2, '2027-01-20')).toEqual(['2027-01-20', '2027-07-20']);
    expect(calculateWarrantyVisitDates('2026-11-13', '2027-11-12', 0)).toEqual([]);
  });
});

it('gives the dates or the reason while the form is filled in', () => {
  expect(previewVisitDates('AMC', '', '', 4)).toEqual({ dates: [], problem: null });
  expect(previewVisitDates('WARRANTY', '2026-11-13', '2027-11-12', 2, '').dates).toEqual(['2027-03-13', '2027-07-13']);
  expect(previewVisitDates('AMC', '2026-01-01', '2026-12-31', 4, '2027-01-01').problem).toContain('first visit date');
});

it('keeps Dry, Jet and Pumpdown equal to the total', () => {
  expect(splitVisits(6, 1, 1)).toEqual({ dry: 4, jet: 1, pumpdown: 1 });
  expect(splitVisits(1, 1, 1)).toEqual({ dry: 0, jet: 0, pumpdown: 1 });
  expect(splitVisits(0, 1, 1)).toEqual({ dry: 0, jet: 0, pumpdown: 0 });
});
