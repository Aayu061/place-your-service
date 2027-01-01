import { z } from 'zod';

export const requestTypeEnum = z.enum([
  'BREAKDOWN',
  'COMPLAINT',
  'REPAIR',
  'EMERGENCY',
  'INSTALLATION',
  'UNINSTALLATION',
  'GENERAL_SERVICE',
  'INSPECTION',
  'PREVENTIVE_MAINTENANCE',
  'UNPLANNED_OTHER',
  'OTHER',
]);

export const priorityEnum = z
  .enum([
    'LOW',
    'MEDIUM',
    'HIGH',
    'URGENT',
    'EMERGENCY',
    'CRITICAL',
  ])
  .transform((val) => (val === 'CRITICAL' ? 'URGENT' : val));

export const statusEnum = z.enum([
  'REQUESTED',
  'PENDING',
  'SCHEDULED',
  'ASSIGNED',
  'IN_PROGRESS',
  'AWAITING_PARTS',
  'ON_HOLD',
  'REVISIT_REQUIRED',
  'RESOLVED',
  'COMPLETED',
  'PAYMENT',
  'CLOSED',
  'CANCELLED',
]);

export const sourceChannelEnum = z.enum([
  'EXTREME_SALES_SERVICES',
  'PYS_DIRECT',
  'PHONE',
]);

export const listServiceRequestsSchema = {
  query: z.object({
    search: z.string().trim().optional(),
    status: z.enum([
      'ALL',
      'REQUESTED',
      'PENDING',
      'SCHEDULED',
      'ASSIGNED',
      'IN_PROGRESS',
      'AWAITING_PARTS',
      'ON_HOLD',
      'REVISIT_REQUIRED',
      'RESOLVED',
      'COMPLETED',
      'PAYMENT',
      'CLOSED',
      'CANCELLED',
    ]).optional().default('ALL'),
    priority: z.enum(['ALL', 'LOW', 'MEDIUM', 'HIGH', 'URGENT', 'EMERGENCY']).optional().default('ALL'),
    requestType: z.enum([
      'ALL',
      'BREAKDOWN',
      'COMPLAINT',
      'REPAIR',
      'EMERGENCY',
      'INSTALLATION',
      'UNINSTALLATION',
      'GENERAL_SERVICE',
      'INSPECTION',
      'PREVENTIVE_MAINTENANCE',
      'UNPLANNED_OTHER',
      'OTHER',
    ]).optional().default('ALL'),
    sourceChannel: z.enum(['ALL', 'EXTREME_SALES_SERVICES', 'PYS_DIRECT', 'PHONE']).optional().default('ALL'),
    externalReferenceId: z.string().trim().optional(),
    customerId: z.string().guid('Invalid customer UUID').optional(),
    siteId: z.string().guid('Invalid site UUID').optional(),
    assetId: z.string().guid('Invalid asset UUID').optional(),
    page: z.coerce.number().int().min(1).optional().default(1),
    pageSize: z.coerce.number().int().min(1).max(100).optional().default(20),
  }),
};

export const serviceRequestIdParamSchema = {
  params: z.object({
    id: z.string().guid('Invalid service request UUID identifier'),
  }),
};

export const createServiceRequestSchema = {
  body: z.object({
    customerId: z.string().guid('Invalid customer UUID identifier'),
    siteId: z.string().guid('Invalid site UUID identifier'),
    assetId: z.string().guid('Invalid asset UUID identifier').optional().nullable(),
    requestType: requestTypeEnum,
    priority: priorityEnum.optional().default('MEDIUM'),
    description: z.string().min(5, 'Problem description must be at least 5 characters long').max(2000).trim(),
    issueCategory: z.string().max(100).trim().optional().nullable(),
    preferredDate: z
      .string()
      .transform((val) => {
        if (!val) return null;
        const match = val.match(/^\d{4}-\d{2}-\d{2}/);
        return match ? match[0] : null;
      })
      .optional()
      .nullable(),
    notes: z.string().max(2000).trim().optional().nullable(),
    sourceChannel: sourceChannelEnum.optional().default('PYS_DIRECT'),
    externalReferenceId: z.string().max(100).trim().optional().nullable(),
  }),
};

export const updateServiceRequestSchema = {
  params: z.object({
    id: z.string().guid('Invalid service request UUID identifier'),
  }),
  body: z.object({
    requestType: requestTypeEnum.optional(),
    priority: priorityEnum.optional(),
    description: z.string().min(5, 'Problem description must be at least 5 characters long').max(2000).trim().optional(),
    issueCategory: z.string().max(100).trim().optional().nullable(),
    preferredDate: z
      .string()
      .transform((val) => {
        if (!val) return null;
        const match = val.match(/^\d{4}-\d{2}-\d{2}/);
        return match ? match[0] : null;
      })
      .optional()
      .nullable(),
    notes: z.string().max(2000).trim().optional().nullable(),
    siteId: z.string().guid('Invalid site UUID identifier').optional(),
    assetId: z.string().guid('Invalid asset UUID identifier').optional().nullable(),
    sourceChannel: sourceChannelEnum.optional(),
    externalReferenceId: z.string().max(100).trim().optional().nullable(),
  }),
};

export const updateServiceRequestStatusSchema = {
  params: z.object({
    id: z.string().guid('Invalid service request UUID identifier'),
  }),
  body: z.object({
    status: statusEnum,
    reason: z.string().max(500).trim().optional(),
  }),
};

export const cancelServiceRequestSchema = {
  params: z.object({
    id: z.string().guid('Invalid service request UUID identifier'),
  }),
  body: z.object({
    reason: z.string().max(500).trim().optional(),
  }).optional(),
};
