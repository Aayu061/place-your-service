import { z } from 'zod';

export const createStaffSchema = {
  body: z.object({
    email: z.string().email('Valid email address is required').trim().toLowerCase(),
    // New passwords only (S14 R2.5): signing in with an older, shorter one still works.
    password: z.string().min(10, 'Password must be at least 10 characters'),
    fullName: z.string().min(2, 'Full name must be at least 2 characters').max(100).trim(),
    phone: z.string().trim().optional(),
  }),
};

export const updateStaffSchema = {
  params: z.object({
    id: z.string().guid('Invalid staff UUID identifier'),
  }),
  body: z
    .object({
      fullName: z.string().min(2, 'Full name must be at least 2 characters').max(100).trim().optional(),
      phone: z.string().trim().optional(),
    })
    .refine((data) => data.fullName !== undefined || data.phone !== undefined, {
      message: 'At least one field (fullName or phone) must be provided for update',
    }),
};

export const updateStaffStatusSchema = {
  params: z.object({
    id: z.string().guid('Invalid staff UUID identifier'),
  }),
  body: z.object({
    isActive: z.boolean({ error: 'isActive boolean flag is required' }),
  }),
};

export const getStaffByIdSchema = {
  params: z.object({
    id: z.string().guid('Invalid staff UUID identifier'),
  }),
};
