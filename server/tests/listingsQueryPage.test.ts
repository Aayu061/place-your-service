import { describe, expect, it } from 'vitest';
import { listingsQuerySchema } from '../src/validators/listing.validator.js';

describe('GET /ess/admin/listings query: page', () => {
  it('accepts a page number from the query string (default: none = newest page)', () => {
    expect(listingsQuerySchema.parse({ status: 'SUBMITTED', page: '2' })).toEqual({ status: 'SUBMITTED', page: 2 });
    expect(listingsQuerySchema.parse({})).toEqual({});
  });
  it('refuses a page that is not a whole number from 0 up', () => {
    for (const page of ['abc', '-1', '1.5', '100001']) expect(listingsQuerySchema.safeParse({ page }).success, page).toBe(false);
  });
});
