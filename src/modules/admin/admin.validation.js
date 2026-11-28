import { z } from 'zod';
import { objectIdSchema, productUnitSchema } from '../../shared/utils/validation.js';

export const listPendingReviewsSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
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
    title: z.string().trim().min(1, 'Notification title is required').default('Catalog Updated'),
    body: z
      .string()
      .trim()
      .min(1, 'Notification body is required')
      .default('New master catalog updates are available. Sync to get the latest products.'),
    catalogVersion: z.coerce.number().int().positive().optional(),
  }),
};
