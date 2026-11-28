import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import firebaseConfig from '../../config/firebase.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { getCurrentCatalogVersion, getNextCatalogVersion } from '../catalog/catalog.service.js';
import { MasterProduct } from '../catalog/masterProduct.model.js';
import { PendingReview } from './pendingReview.model.js';

const CATALOG_UPDATES_TOPIC = 'catalog_updates';

/**
 * Lists PENDING barcode reviews ordered by popularity (submissionCount DESC)
 * and oldest submission first (createdAt ASC).
 *
 * @param {{ page?: number, limit?: number }} query
 */
export async function listPendingReviews(query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const filter = { status: 'PENDING' };

  const [items, total] = await Promise.all([
    PendingReview.find(filter)
      .sort({ submissionCount: -1, createdAt: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    PendingReview.countDocuments(filter),
  ]);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

/**
 * Converts a guarded-save miss (review no longer PENDING) into a 409 ApiError.
 *
 * @param {unknown} err
 */
function mapConcurrentReviewError(err) {
  if (err?.name === 'DocumentNotFoundError') {
    return new ApiError(409, 'Review was already resolved by another request');
  }
  return err;
}

/**
 * Approves a PENDING barcode review by either creating a new MasterProduct
 * or attaching the barcode to an existing targetMasterProductId, bumping catalogVersion.
 *
 * The MasterProduct write, catalogVersion counter bump, and PendingReview status/audit
 * update all commit atomically inside a single MongoDB transaction (H1).
 *
 * @param {string} reviewId
 * @param {{ targetMasterProductId?: string, name?: string, category?: string, unit?: string }} payload
 * @param {import('mongoose').Types.ObjectId | string} reviewerId
 */
export async function approvePendingReview(reviewId, payload, reviewerId) {
  const dbSession = await mongoose.startSession();
  let result;

  try {
    await dbSession.withTransaction(async () => {
      result = null;

      const review = await PendingReview.findById(reviewId).session(dbSession);
      if (!review) {
        throw new ApiError(404, 'Pending review not found');
      }

      if (review.status !== 'PENDING') {
        throw new ApiError(409, `Review has already been ${review.status.toLowerCase()}`);
      }

      let masterProduct;

      if (payload.targetMasterProductId) {
        masterProduct = await MasterProduct.findById(payload.targetMasterProductId).session(
          dbSession
        );
        if (!masterProduct) {
          throw new ApiError(404, 'Target master product not found');
        }

        const conflictingMaster = await MasterProduct.findOne({
          _id: { $ne: masterProduct._id },
          barcodes: review.barcode,
        })
          .session(dbSession)
          .select('_id')
          .lean();

        if (conflictingMaster) {
          throw new ApiError(409, 'Barcode is already assigned to another master product');
        }

        const existingBarcodes = new Set(masterProduct.barcodes || []);
        if (!existingBarcodes.has(review.barcode)) {
          masterProduct.barcodes = [...(masterProduct.barcodes || []), review.barcode];
        }

        masterProduct.catalogVersion = await getNextCatalogVersion({ session: dbSession });
        await masterProduct.save({ session: dbSession });
      } else {
        const conflictingMaster = await MasterProduct.findOne({ barcodes: review.barcode })
          .session(dbSession)
          .select('_id')
          .lean();

        if (conflictingMaster) {
          throw new ApiError(409, 'Barcode already exists in the master catalog');
        }

        const catalogVersion = await getNextCatalogVersion({ session: dbSession });
        masterProduct = new MasterProduct({
          name: payload.name,
          category: payload.category ?? review.category ?? 'عام',
          unit: payload.unit ?? review.unit ?? 'قطعة',
          barcodes: [review.barcode],
          catalogVersion,
        });

        await masterProduct.save({ session: dbSession });
      }

      review.status = 'APPROVED';
      review.resolvedMasterProductId = masterProduct._id;
      review.reviewedBy = reviewerId ?? null;
      review.reviewedAt = new Date();
      review.rejectionReason = null;
      // Guard against a concurrent resolution between read and write.
      review.$where = { status: 'PENDING' };
      await review.save({ session: dbSession });

      result = { review, masterProduct };
    });
  } catch (err) {
    throw mapConcurrentReviewError(err);
  } finally {
    await dbSession.endSession();
  }

  return result;
}

/**
 * Rejects a PENDING barcode review, recording who rejected it, when, and why (L2).
 *
 * @param {string} reviewId
 * @param {import('mongoose').Types.ObjectId | string} reviewerId
 * @param {{ reason?: string }} [payload]
 */
export async function rejectPendingReview(reviewId, reviewerId, payload = {}) {
  const review = await PendingReview.findById(reviewId);
  if (!review) {
    throw new ApiError(404, 'Pending review not found');
  }

  if (review.status !== 'PENDING') {
    throw new ApiError(409, `Review has already been ${review.status.toLowerCase()}`);
  }

  review.status = 'REJECTED';
  review.reviewedBy = reviewerId ?? null;
  review.reviewedAt = new Date();
  review.rejectionReason = payload?.reason ?? null;
  // Guard against a concurrent approval between read and write.
  review.$where = { status: 'PENDING' };

  try {
    await review.save();
  } catch (err) {
    throw mapConcurrentReviewError(err);
  }

  return review;
}

/**
 * Broadcasts an FCM catalog update notification to the 'catalog_updates' topic.
 * Falls back to a logged simulated broadcast when Firebase credentials are not configured
 * in non-production environments.
 *
 * @param {{ title: string, body: string, catalogVersion?: number }} payload
 */
export async function broadcastCatalogUpdate(payload) {
  const latestCatalogVersion =
    payload.catalogVersion ?? (await getCurrentCatalogVersion());

  const message = {
    topic: CATALOG_UPDATES_TOPIC,
    notification: {
      title: payload.title,
      body: payload.body,
    },
    data: {
      type: 'CATALOG_UPDATE',
      catalogVersion: String(latestCatalogVersion),
    },
  };

  const messaging = firebaseConfig.getFirebaseMessaging();

  if (!messaging) {
    if (env.NODE_ENV === 'production') {
      throw new ApiError(500, 'Firebase credentials are not configured for FCM broadcast');
    }

    console.info('[FCM Simulated Broadcast]', JSON.stringify(message));
    return {
      simulated: true,
      topic: CATALOG_UPDATES_TOPIC,
      catalogVersion: latestCatalogVersion,
      messageId: null,
    };
  }

  const messageId = await messaging.send(message);

  return {
    simulated: false,
    topic: CATALOG_UPDATES_TOPIC,
    catalogVersion: latestCatalogVersion,
    messageId,
  };
}
