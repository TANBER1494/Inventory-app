import { env } from '../../config/env.js';
import { getFirebaseMessaging } from '../../config/firebase.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { getNextCatalogVersion } from '../catalog/catalog.service.js';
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
 * Approves a PENDING barcode review by either creating a new MasterProduct
 * or attaching the barcode to an existing targetMasterProductId, bumping catalogVersion.
 *
 * @param {string} reviewId
 * @param {{ targetMasterProductId?: string, name?: string, category?: string, unit?: string }} payload
 */
export async function approvePendingReview(reviewId, payload) {
  const review = await PendingReview.findById(reviewId);
  if (!review) {
    throw new ApiError(404, 'Pending review not found');
  }

  if (review.status !== 'PENDING') {
    throw new ApiError(409, `Review has already been ${review.status.toLowerCase()}`);
  }

  let masterProduct;

  if (payload.targetMasterProductId) {
    masterProduct = await MasterProduct.findById(payload.targetMasterProductId);
    if (!masterProduct) {
      throw new ApiError(404, 'Target master product not found');
    }

    const conflictingMaster = await MasterProduct.findOne({
      _id: { $ne: masterProduct._id },
      barcodes: review.barcode,
    })
      .select('_id')
      .lean();

    if (conflictingMaster) {
      throw new ApiError(409, 'Barcode is already assigned to another master product');
    }

    const existingBarcodes = new Set(masterProduct.barcodes || []);
    if (!existingBarcodes.has(review.barcode)) {
      masterProduct.barcodes = [...(masterProduct.barcodes || []), review.barcode];
    }

    masterProduct.catalogVersion = await getNextCatalogVersion();
    await masterProduct.save();
  } else {
    const conflictingMaster = await MasterProduct.findOne({ barcodes: review.barcode })
      .select('_id')
      .lean();

    if (conflictingMaster) {
      throw new ApiError(409, 'Barcode already exists in the master catalog');
    }

    const catalogVersion = await getNextCatalogVersion();
    masterProduct = new MasterProduct({
      name: payload.name,
      category: payload.category ?? review.category ?? 'عام',
      unit: payload.unit ?? review.unit ?? 'قطعة',
      barcodes: [review.barcode],
      catalogVersion,
    });

    await masterProduct.save();
  }

  review.status = 'APPROVED';
  review.resolvedMasterProductId = masterProduct._id;
  await review.save();

  return {
    review,
    masterProduct,
  };
}

/**
 * Rejects a PENDING barcode review.
 *
 * @param {string} reviewId
 */
export async function rejectPendingReview(reviewId) {
  const review = await PendingReview.findById(reviewId);
  if (!review) {
    throw new ApiError(404, 'Pending review not found');
  }

  if (review.status !== 'PENDING') {
    throw new ApiError(409, `Review has already been ${review.status.toLowerCase()}`);
  }

  review.status = 'REJECTED';
  await review.save();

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
    payload.catalogVersion ?? Math.max((await getNextCatalogVersion()) - 1, 0);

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

  const messaging = getFirebaseMessaging();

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
