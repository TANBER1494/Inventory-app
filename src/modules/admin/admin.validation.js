import { z } from 'zod';
import { objectIdSchema, productUnitSchema } from '../../shared/utils/validation.js';
import { NOTIFICATION_TYPES } from '../notifications/notification.model.js';

const emptyStringToUndefined = (val) =>
  typeof val === 'string' && val.trim() === '' ? undefined : val;

const emptyStringToNull = (val) =>
  typeof val === 'string' && val.trim() === '' ? null : val;

const optionalHttpUrlSchema = z.preprocess(
  emptyStringToNull,
  z
    .string()
    .trim()
    .max(1000, 'Action URL cannot exceed 1000 characters')
    .refine((val) => {
      try {
        const parsed = new URL(val);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Action URL must be a valid http or https URL')
    .nullable()
    .optional()
);

export const listPendingReviewsSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    storeId: z.preprocess(emptyStringToUndefined, objectIdSchema.optional()),
  }),
};

export const listStoresSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    search: z.preprocess(
      emptyStringToUndefined,
      z.string().trim().max(120, 'Search query cannot exceed 120 characters').optional()
    ),
    role: z.preprocess(
      emptyStringToUndefined,
      z.enum(['OWNER', 'ADMIN', 'ALL']).default('OWNER')
    ),
  }),
};

export const updateStoreStatusSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    isActive: z.boolean({ error: 'isActive must be a boolean' }),
  }),
};

export const approveReviewSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      targetMasterProductId: objectIdSchema.optional(),
      name: z.string().trim().min(1, 'Product name cannot be empty').max(120).optional(),
      category: z.string().trim().min(1, 'Category cannot be empty').max(120).optional(),
      unit: productUnitSchema.optional(),
    })
    .superRefine((data, ctx) => {
      const hasTarget = data.targetMasterProductId !== undefined;
      const hasNewName = data.name !== undefined;

      if (!hasTarget && !hasNewName) {
        ctx.addIssue({
          code: 'custom',
          message: 'Provide either targetMasterProductId or name for a new master product',
        });
      }

      if (hasTarget && (hasNewName || data.category !== undefined || data.unit !== undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targetMasterProductId'],
          message: 'Cannot specify new product fields when targetMasterProductId is provided',
        });
      }
    }),
};

export const bulkApproveReviewsSchema = {
  body: z.object({
    reviewIds: z
      .array(objectIdSchema)
      .min(1, 'At least one reviewId is required')
      .max(200, 'Cannot bulk approve more than 200 reviews at once'),
  }),
};

export const bulkRejectReviewsSchema = {
  body: z.object({
    reviewIds: z
      .array(objectIdSchema)
      .min(1, 'At least one reviewId is required')
      .max(100, 'Cannot bulk reject more than 100 reviews at once'),
    reason: z.preprocess(
      emptyStringToUndefined,
      z
        .string()
        .trim()
        .max(300, 'Rejection reason cannot exceed 300 characters')
        .optional()
    ),
  }),
};

export const rejectReviewSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
  // Body is optional (clients may POST with no body at all).
  body: z
    .object({
      reason: z
        .string()
        .trim()
        .min(1, 'Rejection reason cannot be empty')
        .max(300, 'Rejection reason cannot exceed 300 characters')
        .optional(),
    })
    .optional()
    .default({}),
};

export const broadcastUpdateSchema = {
  body: z.object({
    type: z.enum(NOTIFICATION_TYPES).default('CATALOG_UPDATE'),
    title: z
      .string()
      .trim()
      .min(1, 'Notification title is required')
      .max(200, 'Notification title cannot exceed 200 characters')
      .default('Catalog Updated'),
    body: z
      .string()
      .trim()
      .min(1, 'Notification body is required')
      .max(2000, 'Notification body cannot exceed 2000 characters')
      .default('New master catalog updates are available. Sync to get the latest products.'),
    catalogVersion: z.preprocess(
      emptyStringToNull,
      z.coerce.number().int().positive().nullable().optional()
    ),
    actionUrl: optionalHttpUrlSchema,
    targetStoreId: z.preprocess(emptyStringToNull, objectIdSchema.nullable().optional()),
  }),
};
