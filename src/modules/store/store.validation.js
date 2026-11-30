import { z } from 'zod';
import { egpToPiasters } from '../../shared/utils/money.js';
import { barcodesSchema, objectIdSchema, productUnitSchema } from '../../shared/utils/validation.js';

const piasterSchema = z
  .number({ error: 'Price in piasters must be a number' })
  .int('Price in piasters must be an integer')
  .min(0, 'Price cannot be negative')
  .refine(Number.isSafeInteger, 'Price exceeds safe integer limits');

const egpToPiasterSchema = z.union([z.number(), z.string()]).transform((val, ctx) => {
  try {
    return egpToPiasters(val);
  } catch (err) {
    ctx.addIssue({
      code: 'custom',
      message: err.message || 'Invalid EGP amount',
    });
    return z.NEVER;
  }
});

/**
 * Ensures EGP and piaster price fields are not supplied simultaneously and normalizes to piasters.
 */
function normalizePriceInputs(data, ctx) {
  if (data.costPriceEgp !== undefined && data.costPricePiasters !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['costPricePiasters'],
      message: 'Provide either costPriceEgp or costPricePiasters, not both',
    });
  }

  if (data.sellingPriceEgp !== undefined && data.sellingPricePiasters !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['sellingPricePiasters'],
      message: 'Provide either sellingPriceEgp or sellingPricePiasters, not both',
    });
  }
}

/**
 * Maps validated EGP/piaster fields onto canonical *PricePiasters keys.
 *
 * @param {Record<string, unknown>} data
 */
function mapNormalizedPrices(data) {
  const result = { ...data };

  if (result.costPriceEgp !== undefined) {
    result.costPricePiasters = result.costPriceEgp;
    delete result.costPriceEgp;
  }

  if (result.sellingPriceEgp !== undefined) {
    result.sellingPricePiasters = result.sellingPriceEgp;
    delete result.sellingPriceEgp;
  }

  return result;
}

export const createStoreProductSchema = {
  body: z
    .object({
      name: z.string().trim().min(1, 'Product name is required').max(120),
      category: z.string().trim().min(1, 'Category cannot be empty').max(120).default('عام'),
      unit: productUnitSchema.default('قطعة'),
      barcodes: barcodesSchema.default([]),
      costPricePiasters: piasterSchema.optional(),
      costPriceEgp: egpToPiasterSchema.optional(),
      sellingPricePiasters: piasterSchema.nullable().optional(),
      sellingPriceEgp: egpToPiasterSchema.nullable().optional(),
    })
    .superRefine(normalizePriceInputs)
    .transform((data) => {
      const normalized = mapNormalizedPrices(data);
      return {
        ...normalized,
        costPricePiasters: normalized.costPricePiasters ?? 0,
        sellingPricePiasters:
          normalized.sellingPricePiasters === undefined ? null : normalized.sellingPricePiasters,
      };
    }),
};

export const updateStoreProductSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      name: z.string().trim().min(1, 'Product name cannot be empty').max(120).optional(),
      category: z.string().trim().min(1, 'Category cannot be empty').max(120).optional(),
      unit: productUnitSchema.optional(),
      costPricePiasters: piasterSchema.optional(),
      costPriceEgp: egpToPiasterSchema.optional(),
      sellingPricePiasters: piasterSchema.nullable().optional(),
      sellingPriceEgp: egpToPiasterSchema.nullable().optional(),
      addBarcodes: barcodesSchema.optional(),
    })
    .superRefine((data, ctx) => {
      normalizePriceInputs(data, ctx);

      const hasChanges =
        data.name !== undefined ||
        data.category !== undefined ||
        data.unit !== undefined ||
        data.costPricePiasters !== undefined ||
        data.costPriceEgp !== undefined ||
        data.sellingPricePiasters !== undefined ||
        data.sellingPriceEgp !== undefined ||
        (data.addBarcodes !== undefined && data.addBarcodes.length > 0);

      if (!hasChanges) {
        ctx.addIssue({
          code: 'custom',
          message: 'At least one field to update must be provided',
        });
      }
    })
    .transform(mapNormalizedPrices),
};

export const storeProductIdParamSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
};

export const syncMasterCatalogSchema = {
  body: z
    .object({
      selectedMasterProductIds: z.array(objectIdSchema).optional(),
    })
    .optional()
    .default({}),
};

export const listStoreProductsSchema = {
  query: z.object({
    search: z.string().trim().min(1).max(100).optional(),
    category: z.string().trim().min(1).max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    updatedAfter: z.iso
      .datetime({ offset: true, error: 'updatedAfter must be a valid ISO 8601 date string' })
      .transform((val) => new Date(val))
      .optional(),
  }),
};
