import { AmcFrequency } from '@/domain/types';

const intervalMonths: Record<AmcFrequency, number> = {
  MONTHLY: 1,
  BI_MONTHLY: 2,
  QUARTERLY: 3,
  FOUR_MONTHLY: 4,
  HALF_YEARLY: 6,
  YEARLY: 12,
  CUSTOM: 3,
  ON_DEMAND: 12,
};

/** Every frequency a plan or contract can have. One missing here shows as the first choice, "Every month". */
export const AMC_FREQUENCY_OPTIONS: { value: AmcFrequency; label: string }[] = [
  { value: 'MONTHLY', label: 'Every month (12 visits / yr)' },
  { value: 'BI_MONTHLY', label: 'Every 2 months (6 visits / yr)' },
  { value: 'QUARTERLY', label: 'Every 3 months (4 visits / yr)' },
  { value: 'FOUR_MONTHLY', label: 'Every 4 months (3 visits / yr)' },
  { value: 'HALF_YEARLY', label: 'Every 6 months (2 visits / yr)' },
  { value: 'YEARLY', label: 'Once a year (1 visit / yr)' },
  { value: 'ON_DEMAND', label: 'One-time service (1 visit)' },
  { value: 'CUSTOM', label: 'Custom (every 3 months)' },
];

export function amcFrequencyLabel(frequency: string): string {
  return AMC_FREQUENCY_OPTIONS.find((o) => o.value === frequency)?.label ?? frequency;
}

function addMonthsSafely(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCMonth(result.getUTCMonth() + months);
  if (result.getUTCDate() !== day) result.setUTCDate(0);
  return result;
}

export function getAmcCadenceSlotCount(
  start: string,
  end: string,
  frequency: AmcFrequency
): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return 0;
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  const startDate = new Date(Date.UTC(sy, sm - 1, sd));
  const endDate = new Date(Date.UTC(ey, em - 1, ed));
  if (
    startDate.toISOString().slice(0, 10) !== start ||
    endDate.toISOString().slice(0, 10) !== end ||
    endDate < startDate
  ) return 0;

  let count = 0;
  for (let current = startDate; current <= endDate; current = addMonthsSafely(current, intervalMonths[frequency])) {
    count++;
  }
  return count;
}
