import type { AmcFrequency } from '../types/index.js';

/**
 * Visit dates from the number of included visits. The dashboard has the same rules in src/utils/visitPlan.ts
 * (it shows the dates while the form is filled in); both are tested with the same examples.
 */

const DAY_MS = 86_400_000;

function parseDay(value: string): Date {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`'${value}' is not a valid date.`);
  }
  return date;
}

const toIso = (date: Date): string => date.toISOString().slice(0, 10);
const addDays = (date: Date, days: number): Date => new Date(date.getTime() + days * DAY_MS);

function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCMonth(result.getUTCMonth() + months);
  if (result.getUTCDate() !== day) result.setUTCDate(0); // 31 Jan + 1 month = 28 or 29 Feb
  return result;
}

/** Whole months covered by start..end, both days included: 1 Jan to 31 Dec = 12. */
function wholeMonths(start: Date, end: Date): number {
  const after = addDays(end, 1);
  let months = (after.getUTCFullYear() - start.getUTCFullYear()) * 12 + after.getUTCMonth() - start.getUTCMonth();
  if (addMonths(start, months) > after) months -= 1;
  return months;
}

const termDays = (start: Date, end: Date): number => Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;

/**
 * AMC: `visits` dates, the first on `firstVisit` (or the start day), the others evenly after it. They fall on the same
 * day of the month when the months divide evenly (4 visits in a year = every 3 months); otherwise the days are divided.
 */
export function calculateVisitDates(start: string, end: string, visits: number, firstVisit?: string | null): string[] {
  const from = parseDay(start);
  const to = parseDay(end);
  if (to < from) throw new Error('The end date cannot be before the start date.');
  const first = firstVisit ? parseDay(firstVisit) : from;
  if (first < from || first > to) throw new Error('The first visit date must be inside the start and end dates.');
  if (!Number.isInteger(visits) || visits < 1) throw new Error('Included visits must be a whole number of 1 or more.');
  const days = termDays(first, to);
  if (visits > days) throw new Error('There are more visits than days. Lower the included visits or change the dates.');

  const months = wholeMonths(from, to);
  if (months > 0 && months % visits === 0) {
    const dates = Array.from({ length: visits }, (_, i) => addMonths(first, (i * months) / visits));
    if (dates[visits - 1] <= to) return dates.map(toIso);
  }
  return Array.from({ length: visits }, (_, i) => toIso(addDays(first, Math.floor((i * days) / visits))));
}

/**
 * Warranty: with a first visit date the same as an AMC. Without one the visits are spread inside the warranty, so none
 * falls on the day the AC was fitted: 2 visits in a year = after 4 and 8 months.
 */
export function calculateWarrantyVisitDates(start: string, end: string, visits: number, firstVisit?: string | null): string[] {
  if (firstVisit) return calculateVisitDates(start, end, visits, firstVisit);
  const from = parseDay(start);
  const to = parseDay(end);
  if (to < from) throw new Error('The end date cannot be before the start date.');
  if (!Number.isInteger(visits) || visits < 1) return [];
  const parts = visits + 1;
  const months = wholeMonths(from, to);
  const days = termDays(from, to);
  return Array.from({ length: visits }, (_, i) =>
    toIso(months > 0 && months % parts === 0 ? addMonths(from, ((i + 1) * months) / parts) : addDays(from, Math.floor(((i + 1) * days) / parts)))
  );
}

/** The database still keeps a frequency word with each contract and plan; it only describes the visits. */
export function describeFrequency(start: string, end: string, visits: number): AmcFrequency {
  const months = wholeMonths(parseDay(start), parseDay(end));
  const everyMonths: Record<number, AmcFrequency> = {
    1: 'MONTHLY', 2: 'BI_MONTHLY', 3: 'QUARTERLY', 4: 'FOUR_MONTHLY', 6: 'HALF_YEARLY', 12: 'YEARLY',
  };
  if (months > 0 && months % visits === 0 && everyMonths[months / visits]) return everyMonths[months / visits];
  return visits === 1 ? 'ON_DEMAND' : 'CUSTOM';
}
