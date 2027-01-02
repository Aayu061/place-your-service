import { describe, expect, it } from 'vitest';
import { clearPaymentSchema } from '../src/validators/amc.validator.js';
import { createPaymentTransactionSchema } from '../src/validators/payments.validator.js';
import { roundMoney } from '../src/utils/money.js';

describe('money in whole paise', () => {
  const rest = 8493.64 - 500; // 7993.639999999999
  it('the rest of a part-paid bill is exact', () => {
    expect(rest).not.toBe(7993.64);
    expect(roundMoney(rest)).toBe(7993.64);
  });
  it('a payment is rounded before it is recorded, so the bill becomes paid', () => {
    expect(clearPaymentSchema.parse({ paymentMethod: 'CASH', amount: rest }).amount).toBe(7993.64);
    expect(createPaymentTransactionSchema.body.parse({ paymentMethod: 'CASH', amount: String(rest) }).amount).toBe(7993.64);
  });
});
