import mongoose from 'mongoose';

/**
 * Normalizes a barcode list by trimming each entry, removing empty strings,
 * and deduplicating while preserving insertion order.
 *
 * @param {unknown} barcodes
 * @returns {string[]}
 */
function normalizeBarcodes(barcodes) {
  if (!Array.isArray(barcodes)) {
    return [];
  }

  const cleaned = barcodes
    .map((barcode) => (typeof barcode === 'string' ? barcode.trim() : String(barcode ?? '').trim()))
    .filter(Boolean);

  return [...new Set(cleaned)];
}

const masterProductSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    category: {
      type: String,
      default: 'عام',
      trim: true,
    },
    unit: {
      type: String,
      enum: ['قطعة', 'كيلو', 'علبة', 'كرتونة', 'لتر'],
      default: 'قطعة',
    },
    barcodes: {
      type: [String],
      default: [],
      set: normalizeBarcodes,
    },
    catalogVersion: {
      type: Number,
      required: true,
      default: 1,
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  }
);

// Enforce global barcode uniqueness only when at least one barcode is present,
// allowing multiple loose products with an empty barcodes array.
masterProductSchema.index(
  { barcodes: 1 },
  {
    unique: true,
    partialFilterExpression: { 'barcodes.0': { $exists: true } },
  }
);

export const MasterProduct = mongoose.model('MasterProduct', masterProductSchema);

export default MasterProduct;
