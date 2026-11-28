import { z } from 'zod';
import { barcodesSchema, objectIdSchema, productUnitSchema } from '../../shared/utils/validation.js';

export const createMasterProductSchema = {
  body: z.object({
    name: z.string().trim().min(1, 'Product name is required').max(120),
    category: z.string().trim().min(1, 'Category cannot be empty').max(120).default('عام'),
    unit: productUnitSchema.default('قطعة'),
    barcodes: barcodesSchema.default([]),
  }),
};

export const updateMasterProductSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      name: z.string().trim().min(1, 'Product name cannot be empty').max(120).optional(),
      category: z.string().trim().min(1, 'Category cannot be empty').max(120).optional(),
      unit: productUnitSchema.optional(),
      isActive: z.boolean().optional(),
      addBarcodes: barcodesSchema.optional(),
    })
    .refine(
      (data) =>
        data.name !== undefined ||
        data.category !== undefined ||
        data.unit !== undefined ||
        data.isActive !== undefined ||
        (data.addBarcodes !== undefined && data.addBarcodes.length > 0),
      {
        message: 'At least one field to update must be provided',
      }
    ),
};

export const listMasterProductsSchema = {
  query: z.object({
    search: z.string().trim().min(1).max(100).optional(),
    category: z.string().trim().min(1).max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
};
