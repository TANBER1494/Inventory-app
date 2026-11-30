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

/**
 * Atomically upserts a PENDING review record for an unknown barcode using an
 * aggregation pipeline update so submissionCount always equals the exact number
 * of unique stores in submittedByStores.
 *
 * When `dbSession` is provided (inside a MongoDB transaction), duplicate-key (11000)
 * races are NOT retried here because a failed write aborts the transaction; the caller
 * retries the whole transaction instead (H2). Outside a transaction (`dbSession == null`),
 * a single duplicate-key race on concurrent upsert is retried once.
 *
 * @param {{
 *   barcode: string,
 *   suggestedName?: string,
 *   unit?: string,
 *   category?: string,
 *   storeObjectId: mongoose.Types.ObjectId | string,
 *   dbSession?: import('mongoose').ClientSession | null,
 * }} params
 */
export async function upsertPendingReview({
  barcode,
  suggestedName,
  unit,
  category,
  storeObjectId,
  dbSession = null,
}) {
  const normalizedStoreId =
    storeObjectId instanceof mongoose.Types.ObjectId
      ? storeObjectId
      : new mongoose.Types.ObjectId(String(storeObjectId));

  const filter = { barcode, status: 'PENDING' };
  const pipeline = [
    {
      $set: {
        barcode,
        status: 'PENDING',
        unit: { $ifNull: ['$unit', unit || 'قطعة'] },
        category: { $ifNull: ['$category', category || 'عام'] },
        submittedByStores: {
          $setUnion: [{ $ifNull: ['$submittedByStores', []] }, [normalizedStoreId]],
        },
        suggestedNames: {
          $setUnion: [
            { $ifNull: ['$suggestedNames', []] },
            suggestedName ? [suggestedName] : [],
          ],
        },
      },
    },
    {
      $set: {
        submissionCount: { $size: '$submittedByStores' },
      },
    },
  ];
  const options = {
    upsert: true,
    new: true,
    updatePipeline: true,
    ...(dbSession ? { session: dbSession } : {}),
  };

  try {
    return await PendingReview.findOneAndUpdate(filter, pipeline, options);
  } catch (err) {
    if (!dbSession && err?.code === 11000) {
      return PendingReview.findOneAndUpdate(filter, pipeline, options);
    }
    throw err;
  }
}

export default PendingReview;
