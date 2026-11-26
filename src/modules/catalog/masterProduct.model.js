import mongoose from 'mongoose';
import { normalizeBarcodes, PRODUCT_UNITS } from '../../shared/utils/product.js';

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
      enum: PRODUCT_UNITS,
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
