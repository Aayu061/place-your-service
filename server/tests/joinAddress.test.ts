import { describe, expect, it } from 'vitest';
import { joinAddress } from '../src/utils/address.js';

describe('joinAddress', () => {
  it('does not repeat what the address already says', () => {
    expect(joinAddress('12 Lane, Chembur, Mumbai, 400071', 'Mumbai', null, '400071')).toBe('12 Lane, Chembur, Mumbai, 400071');
  });
  it('adds what is missing, and never drops part of another name', () => {
    expect(joinAddress('Sector 5, Navi Mumbai', 'Mumbai', 'Maharashtra', '400706')).toBe('Sector 5, Navi Mumbai, Mumbai, Maharashtra, 400706');
    expect(joinAddress(null, 'Mumbai', '', undefined)).toBe('Mumbai');
    expect(joinAddress(null, null)).toBe('');
  });
});
