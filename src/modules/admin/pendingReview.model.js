import mongoose from 'mongoose';
import { PRODUCT_UNITS } from '../../shared/utils/product.js';

const pendingReviewSchema = new mongoose.Schema(
  {
    barcode: {
      type: String,
      required: true,
      trim: true,
    },
    suggestedNames: {
      type: [String],
      default: [],
    },
    unit: {
      type: String,
      enum: PRODUCT_UNITS,
      default: 'قطعة',
    },
    category: {
      type: String,
      default: 'عام',
      trim: true,
    },
    submittedByStores: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },
      ],
      default: [],
    },
    submissionCount: {
      type: Number,
      default: 1,
      min: 1,
    },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },
    resolvedMasterProductId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MasterProduct',
      default: null,
    },
    // Audit trail: which admin resolved the review, when, and why (if rejected).
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Deduplicate active pending submissions per barcode into a single review record.
pendingReviewSchema.index(
  { barcode: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
  }
);

export const PendingReview = mongoose.model('PendingReview', pendingReviewSchema);

export default PendingReview;
