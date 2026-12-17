import { z } from 'zod';

/**
 * A seller sets their own password (10 to 72 characters: 72 is bcrypt's limit). Strict: no other keys. The messages
 * never contain the value, so a refused password is never echoed back or logged.
 */
export const sellerPasswordSchema = z
  .object({
    password: z
      .string()
      .min(10, 'Use at least 10 characters.')
      .max(72, 'Use 72 characters or fewer.')
      .refine((p) => new Set(p).size > 1, 'Do not use one character repeated.'),
  })
  .strict();
