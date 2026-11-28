/**
 * S12 / E4: the business addresses, written once (owner, 28 Nov 2026).
 * - ESS_ADDRESS: Extreme Sales & Services' own address. ESS is the company that bills customers and is responsible
 *   for their data (data fiduciary); PYS is its internal system (data processor).
 * - OFFICE_ADDRESS: the main office (the shop in Govandi), also the address the website shows (owner, 28 Nov 2026).
 * The dashboard keeps the same two strings in src/config/companyPaymentDetails.ts, and the ESS website in its
 * FALLBACK_IDENTITY; tests in all three check that no other variant (old pincode, other street names) comes back.
 */
export const ESS_ADDRESS = '204 Kokan Residency, 2nd floor, Vikas Wadi, Nr J P Bar, Devad, New Panvel, Maharashtra 410206, India';
export const OFFICE_ADDRESS = 'Shop No. 1, Extreme Sales & Services, near Ashok Nagar Bus Stop, Samrat Ashok Nagar, Govandi, Mumbai, Maharashtra 400043';
