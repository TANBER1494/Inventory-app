import mongoose from 'mongoose';
import { normalizeBarcodes, PRODUCT_UNITS } from '../../shared/utils/product.js';

/**
 * Validates that a numeric value is a non-negative safe integer.
 *
 * @param {number} value
 * @returns {boolean}
 */
function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates that a quantity is strictly positive and has at most 3 decimal places.
 *
 * @param {number} value
 * @returns {boolean}
 */
function isValidQuantity(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return false;
  }

  const scaled = value * 1000;
  return Math.abs(scaled - Math.round(scaled)) < 1e-9;
}

const sessionItemSchema = new mongoose.Schema(
  {
    storeProductId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StoreProduct',
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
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
    quantity: {
      type: Number,
      required: true,
      validate: {
        validator: isValidQuantity,
        message: 'quantity must be greater than 0 with at most 3 decimal places',
      },
    },
    costPricePiasters: {
      type: Number,
      required: true,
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
    lineTotalCostPiasters: {
      type: Number,
      required: true,
      validate: {
        validator: isNonNegativeInteger,
        message: 'lineTotalCostPiasters must be a non-negative integer',
      },
    },
  },
  {
    _id: false,
  }
);

const inventorySessionSchema = new mongoose.Schema(
  {
    sessionUuid: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['COMPLETED'],
      default: 'COMPLETED',
    },
    startedAt: {
      type: Date,
      required: true,
    },
    completedAt: {
      type: Date,
      default: Date.now,
    },
    items: {
      type: [sessionItemSchema],
      required: true,
      validate: {
        validator: (items) => Array.isArray(items) && items.length > 0,
        message: 'Inventory session must contain at least one item',
      },
    },
    totalItemsCount: {
      type: Number,
      required: true,
      validate: {
        validator: isNonNegativeInteger,
        message: 'totalItemsCount must be a non-negative integer',
      },
    },
    totalCostPiasters: {
      type: Number,
      required: true,
      validate: {
        validator: isNonNegativeInteger,
        message: 'totalCostPiasters must be a non-negative integer',
      },
    },
    totalExpectedProfitPiasters: {
      type: Number,
      default: null,
      validate: {
        // Signed: negative values record an expected loss when selling below cost (H6).
        validator: (value) => value === null || Number.isSafeInteger(value),
        message: 'totalExpectedProfitPiasters must be null or a safe integer',
      },
    },
  },
  {
    timestamps: true,
  }
);

inventorySessionSchema.index({ storeId: 1, completedAt: -1 });

export const InventorySession = mongoose.model('InventorySession', inventorySessionSchema);

export default InventorySession;
