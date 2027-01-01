import { describe, expect, it } from 'vitest';
import { searchFilterTerm } from '../src/utils/postgrestFilter.js';
import { createServiceReportSchema } from '../src/validators/serviceReport.validator.js';
import { createServiceRequestSchema } from '../src/validators/serviceRequest.validator.js';

describe('search words', () => {
  it('keeps the length of a name with signs in it, so it is still found', () => {
    expect(searchFilterTerm("O'Brien, & Co (Mumbai)")).toBe('O_Brien_ & Co _Mumbai_');
    expect(searchFilterTerm(' 50% ')).toBe('50_');
  });
  it('a word with only signs searches nothing', () => {
    expect(searchFilterTerm('%,_*')).toBe('');
  });
});

describe('every option of the screens is accepted', () => {
  it('payment methods of the report form', () => {
    for (const method of ['CASH', 'ONLINE', 'UPI', 'NEFT', 'CHEQUE']) {
      const result = createServiceReportSchema.body.safeParse({ paymentMethod: method });
      expect(result.error?.issues.some((i) => i.path[0] === 'paymentMethod')).toBe(false);
    }
  });
  it('a removal (uninstallation) request, which the website can send', () => {
    const result = createServiceRequestSchema.body.safeParse({ requestType: 'UNINSTALLATION' });
    expect(result.error?.issues.some((i) => i.path[0] === 'requestType')).toBe(false);
  });
});
