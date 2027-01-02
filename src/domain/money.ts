/**
 * Whole paise. 8493.64 - 500 is 7993.639999999999 in JavaScript; sent like that, the last part payment
 * left the bill "partly paid" with nothing to pay. Round every amount that is recorded or still to pay.
 */
export const roundMoney = (rupees: number): number => Math.round(rupees * 100) / 100;
