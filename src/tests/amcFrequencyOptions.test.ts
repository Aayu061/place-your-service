import { describe, it, expect } from 'vitest';
import { OFFICIAL_ESS_RATE_CHART_PLANS } from '@/domain/amcRateCard';
import { AMC_FREQUENCY_OPTIONS, amcFrequencyLabel, getAmcCadenceSlotCount } from '@/utils/amcCadence';

describe('AMC visit frequency list', () => {
  it('offers the frequency of every official plan', () => {
    const offered = AMC_FREQUENCY_OPTIONS.map((o) => o.value);
    for (const plan of OFFICIAL_ESS_RATE_CHART_PLANS) expect(offered).toContain(plan.defaultFrequency);
  });

  it('names the number of visits the dates of one year really give', () => {
    for (const { value, label } of AMC_FREQUENCY_OPTIONS) {
      const visits = /\((\d+) visit/.exec(label)?.[1];
      if (visits) expect(getAmcCadenceSlotCount('2027-01-01', '2027-12-31', value)).toBe(Number(visits));
    }
  });

  it('shows an unknown value as it is', () => {
    expect(amcFrequencyLabel('FOUR_MONTHLY')).toBe('Every 4 months (3 visits / yr)');
    expect(amcFrequencyLabel('OTHER')).toBe('OTHER');
  });
});
