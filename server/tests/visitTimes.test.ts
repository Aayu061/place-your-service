import { describe, expect, it } from 'vitest';
import { createScheduleSchema, rescheduleSchema, updateScheduleSchema } from '../src/validators/schedule.validator.js';

const id = '11111111-1111-4111-8111-111111111111';
const visit = { customerId: id, siteId: id, scheduledDate: '2027-01-04' };

describe('a visit must end after it starts', () => {
  it.each([
    ['new visit', createScheduleSchema.body, visit],
    ['moved visit', rescheduleSchema.body, { scheduledDate: '2027-01-04' }],
    ['changed visit', updateScheduleSchema.body, {}],
  ])('%s', (_name, schema, rest) => {
    expect(schema.safeParse({ ...rest, startTime: '14:00', endTime: '15:30' }).success).toBe(true);
    for (const endTime of ['13:00', '14:00']) {
      const result = schema.safeParse({ ...rest, startTime: '14:00', endTime });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe('The end time must be after the start time.');
    }
  });

  it('the usual times are used when none are sent', () => {
    expect(createScheduleSchema.body.parse(visit)).toMatchObject({ startTime: '09:00', endTime: '11:00' });
    expect(updateScheduleSchema.body.safeParse({ startTime: '14:00' }).success).toBe(true);
  });
});
