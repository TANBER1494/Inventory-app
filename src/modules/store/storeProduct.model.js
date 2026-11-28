import mongoose from 'mongoose';
import { normalizeBarcodes, PRODUCT_UNITS } from '../../shared/utils/product.js';

/**
 * Validates that a monetary value in piasters is a non-negative safe integer.
 *
 * @param {number} value
 * @returns {boolean}
 */
function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const storeProductSchema = new mongoose.Schema(
  {
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    masterProductId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MasterProduct',
      default: null,
      index: true,
    },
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
    costPricePiasters: {
      type: Number,
      default: 0,
      validate: {
        validator: isNonNegativeInteger,
        message: 'costPricePiasters must be a non-negative integer',
      },
    },
    sellingPricePiasters: {
      type: Number,
      default: null,
      validate: {
        validator: (value) => value === null || isNonNegativeInteger(value),
        message: 'sellingPricePiasters must be null or a non-negative integer',
      },
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

// Enforce per-store barcode uniqueness across active products while allowing
// multiple loose products (barcodes: []) and cross-store barcode reuse.
storeProductSchema.index(
  { storeId: 1, barcodes: 1 },
  {
    unique: true,
    partialFilterExpression: {
      'barcodes.0': { $exists: true },
      isDeleted: false,
    },
  }
);

// Enforce at most one StoreProduct per (storeId, masterProductId) when linked to a MasterProduct,
// preventing duplicate linked items under concurrent master catalog syncs.
storeProductSchema.index(
  { storeId: 1, masterProductId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      masterProductId: { $type: 'objectId' },
    },
  }
);

// Support fast sorted pagination of active store products per store.
storeProductSchema.index({ storeId: 1, isDeleted: 1, name: 1 });

export const StoreProduct = mongoose.model('StoreProduct', storeProductSchema);

export default StoreProduct;
