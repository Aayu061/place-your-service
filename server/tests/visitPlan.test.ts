import { describe, expect, it } from 'vitest';
import { calculateVisitDates, calculateWarrantyVisitDates, describeFrequency } from '../src/utils/visitPlan.js';

// The first block is the same as in src/tests/visitPlan.test.ts: both sides must give the same dates.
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

it('keeps the word in the database in step with the visits', () => {
  const year = (visits: number) => describeFrequency('2026-01-01', '2026-12-31', visits);
  expect([12, 6, 4, 3, 2].map(year)).toEqual(['MONTHLY', 'BI_MONTHLY', 'QUARTERLY', 'FOUR_MONTHLY', 'HALF_YEARLY']);
  expect(year(1)).toBe('YEARLY');
  expect(year(5)).toBe('CUSTOM');
  expect(describeFrequency('2026-01-01', '2026-01-10', 1)).toBe('ON_DEMAND');
});
