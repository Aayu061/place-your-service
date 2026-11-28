import { describe, it, expect } from 'vitest';
import { COMPANY_BANK_DETAILS } from '@/config/companyPaymentDetails';
import { GRIEVANCE_OFFICER, LEGAL_ENTITIES } from '@/config/legalTerms';

/** S12 / E4: the dashboard shows the same two addresses as the server and the website. */
describe('business addresses (S12 / E4)', () => {
  it('are the owner-confirmed addresses', () => {
    expect(COMPANY_BANK_DETAILS.billingAddress).toBe('204 Kokan Residency, 2nd floor, Vikas Wadi, Nr J P Bar, Devad, New Panvel, Maharashtra 410206, India');
    expect(COMPANY_BANK_DETAILS.officeAddress).toBe('Shop No. 1, Extreme Sales & Services, near Ashok Nagar Bus Stop, Samrat Ashok Nagar, Govandi, Mumbai, Maharashtra 400043');
  });

  it('the legal terms use exactly those, with no old variant (400071, Shell Colony Road, Khanda Colony)', () => {
    expect(LEGAL_ENTITIES.commercial.addresses).toEqual([COMPANY_BANK_DETAILS.billingAddress, COMPANY_BANK_DETAILS.officeAddress]);
    expect(GRIEVANCE_OFFICER.address).toBe(COMPANY_BANK_DETAILS.officeAddress);
    const all = JSON.stringify({ LEGAL_ENTITIES, GRIEVANCE_OFFICER });
    expect(all).not.toMatch(/400071|Shell Colony|Khanda Colony|1\/1, Samrat/i);
  });
});
