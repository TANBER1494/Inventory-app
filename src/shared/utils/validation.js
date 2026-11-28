import { z } from 'zod';
import { normalizeBarcodes, PRODUCT_UNITS } from './product.js';

export const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

/**
 * Validates a MongoDB ObjectId string parameter.
 */
export const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, 'Invalid resource ID format');

/**
 * Validates a product unit against the supported Arabic unit enum.
 */
export const productUnitSchema = z.enum(PRODUCT_UNITS);

/**
 * Validates and normalizes an array of barcode strings (trimmed, non-empty, unique).
 */
export const barcodesSchema = z
  .array(z.string().trim().min(1, 'Barcode cannot be empty').max(64, 'Barcode must be at most 64 characters'))
  .transform((items) => normalizeBarcodes(items));
