import { z } from 'zod';
import { barcodesSchema, objectIdSchema, productUnitSchema } from '../../shared/utils/validation.js';

const piasterSchema = z
  .number({ error: 'Price in piasters must be a number' })
  .int('Price in piasters must be an integer')
  .min(0, 'Price cannot be negative')
  .refine(Number.isSafeInteger, 'Price exceeds safe integer limits');

const reconciliationPiasterSchema = z
  .number({ error: 'Amount in piasters must be a number' })
  .int('Amount in piasters must be an integer')
  .min(0, 'Amount cannot be negative')
  .refine(Number.isSafeInteger, 'Amount exceeds safe integer limits');

const quantitySchema = z
  .number({ error: 'Quantity must be a number' })
  .finite('Quantity must be finite')
  .gt(0, 'Quantity must be greater than 0')
  .refine((val) => {
    const scaled = val * 1000;
    return Math.abs(scaled - Math.round(scaled)) < 1e-9;
  }, 'Quantity can have at most 3 decimal places');

// Only the product reference and counted quantity are trusted from the client.
// Item name/category/unit/barcodes/prices are always snapshotted from the database
// StoreProduct (B3); any such client-sent fields are stripped by Zod and ignored.
const sessionItemSchema = z
  .object({
    storeProductId: objectIdSchema.optional(),
    tempId: z.string().trim().min(1).max(64).optional(),
    quantity: quantitySchema,
  })
  .refine((item) => Boolean(item.storeProductId || item.tempId), {
    message: 'Each item must specify storeProductId or tempId',
    path: ['storeProductId'],
  });

const priceUpdateSchema = z
  .object({
    storeProductId: objectIdSchema,
    costPricePiasters: piasterSchema.optional(),
    sellingPricePiasters: piasterSchema.nullable().optional(),
  })
  .refine(
    (data) => data.costPricePiasters !== undefined || data.sellingPricePiasters !== undefined,
    {
      message: 'Price update must include costPricePiasters or sellingPricePiasters',
    }
  );

const serverGeneratedIdSchema = z
  .undefined({ error: 'IDs are server-generated; use tempId to reference new products' })
  .optional();

const newProductSchema = z.object({
  // M7: never accept client-supplied ObjectIds for new store products.
  _id: serverGeneratedIdSchema,
  storeProductId: serverGeneratedIdSchema,
  tempId: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1, 'Product name is required').max(120),
  category: z.string().trim().min(1, 'Category cannot be empty').max(120).default('عام'),
  unit: productUnitSchema.default('قطعة'),
  barcodes: barcodesSchema.default([]),
  costPricePiasters: piasterSchema.default(0),
  sellingPricePiasters: piasterSchema.nullable().optional().default(null),
});

const linkedBarcodeUpdateSchema = z
  .object({
    storeProductId: objectIdSchema,
    barcodes: barcodesSchema.optional(),
    barcode: z.string().trim().min(1, 'Barcode cannot be empty').max(64).optional(),
  })
  .transform((data) => {
    const merged = [...(data.barcodes || []), ...(data.barcode ? [data.barcode] : [])];
    return {
      storeProductId: data.storeProductId,
      barcodes: [...new Set(merged)],
    };
  })
  .refine((data) => data.barcodes.length > 0, {
    message: 'At least one barcode must be provided in linkedBarcodes',
    path: ['barcodes'],
  });

export const finalizeSessionSchema = {
  body: z.object({
    sessionUuid: z.string().trim().min(1, 'sessionUuid is required').max(64),
    name: z.string().trim().min(1, 'Session name is required').max(120),
    startedAt: z.coerce.date({ error: 'startedAt must be a valid date' }),
    items: z.array(sessionItemSchema).min(1, 'At least one inventory item is required'),
    catalogUpdates: z
      .object({
        priceUpdates: z.array(priceUpdateSchema).default([]),
        newProducts: z.array(newProductSchema).default([]),
        linkedBarcodes: z.array(linkedBarcodeUpdateSchema).default([]),
      })
      .superRefine((data, ctx) => {
        const seen = new Set();
        data.newProducts.forEach((product, index) => {
          if (!product.tempId) return;
          if (seen.has(product.tempId)) {
            ctx.addIssue({
              code: 'custom',
              path: ['newProducts', index, 'tempId'],
              message: `Duplicate tempId in newProducts: ${product.tempId}`,
            });
          }
          seen.add(product.tempId);
        });
      })
      .optional()
      .default({ priceUpdates: [], newProducts: [], linkedBarcodes: [] }),
    cashInDrawerPiasters: reconciliationPiasterSchema.optional().default(0),
    receivablesPiasters: reconciliationPiasterSchema.optional().default(0),
    payablesPiasters: reconciliationPiasterSchema.optional().default(0),
    openingCapitalPiasters: reconciliationPiasterSchema.nullable().optional().default(null),
  }),
};

export const listSessionsSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
};

export const sessionIdParamSchema = {
  params: z.object({
    id: objectIdSchema,
  }),
};
