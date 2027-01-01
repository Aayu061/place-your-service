import { describe, expect, it } from 'vitest';
import { validationText } from '@/services/api/client';

describe('validationText', () => {
  it('names the box and the reason', () => {
    expect(validationText([{ field: 'gstNumber', message: 'Invalid GSTIN format (e.g. 27AAPCA1234F1Z5)' }])).toBe(
      'Gst number: Invalid GSTIN format (e.g. 27AAPCA1234F1Z5)'
    );
    expect(validationText([{ field: 'assets.0.assetId', message: 'Invalid input: expected string, received undefined' }])).toBe(
      'Asset: this is needed'
    );
    expect(validationText([{ field: 'name', message: 'Too small: expected string to have >=1 characters' }])).toBe('Name: this is needed');
  });
  it('says nothing when there is nothing to say', () => {
    expect(validationText(undefined)).toBeNull();
    expect(validationText([])).toBeNull();
  });
});
