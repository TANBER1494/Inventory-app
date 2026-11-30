import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import firebaseConfig from '../../config/firebase.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { escapeRegex } from '../../shared/utils/product.js';
import { RefreshSession } from '../auth/refreshSession.model.js';
import { User } from '../auth/user.model.js';
import { getCurrentCatalogVersion, getNextCatalogVersion } from '../catalog/catalog.service.js';
import { MasterProduct } from '../catalog/masterProduct.model.js';
import { Notification } from '../notifications/notification.model.js';
import { InventorySession } from '../sessions/inventorySession.model.js';
import { StoreProduct } from '../store/storeProduct.model.js';
import { PendingReview } from './pendingReview.model.js';

const CATALOG_UPDATES_TOPIC = 'catalog_updates';

/**
 * Lists PENDING barcode reviews ordered by popularity (submissionCount DESC)
 * and oldest submission first (createdAt ASC), with optional storeId filtering
 * and populated store details for submittedByStores.
 *
 * @param {{ page?: number, limit?: number, storeId?: string }} query
 */
export async function listPendingReviews(query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const filter = { status: 'PENDING' };

  if (query.storeId) {
    filter.submittedByStores = new mongoose.Types.ObjectId(query.storeId);
  }

  const [items, total] = await Promise.all([
    PendingReview.find(filter)
      .populate('submittedByStores', 'storeName name phone email')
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
 * Lists registered store/user accounts with optional search and role filtering,
 * enriched with active productsCount, sessionsCount, and pendingReviewsCount.
 *
 * @param {{ page?: number, limit?: number, search?: string, role?: 'OWNER' | 'ADMIN' | 'ALL' }} [query]
 */
export async function listStores(query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const role = query.role ?? 'OWNER';
  const filter = {};

  if (role && role !== 'ALL') {
    filter.role = role;
  }

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [
      { storeName: regex },
      { name: regex },
      { phone: regex },
      { email: regex },
    ];
  }

  const [users, total] = await Promise.all([
    User.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    User.countDocuments(filter),
  ]);

  const storeIds = users.map((u) => u._id);

  let productsCountMap = new Map();
  let sessionsCountMap = new Map();
  let pendingReviewsCountMap = new Map();

  if (storeIds.length > 0) {
    const [productCounts, sessionCounts, reviewCounts] = await Promise.all([
      StoreProduct.aggregate([
        { $match: { storeId: { $in: storeIds }, isDeleted: false } },
        { $group: { _id: '$storeId', count: { $sum: 1 } } },
      ]),
      InventorySession.aggregate([
        { $match: { storeId: { $in: storeIds } } },
        { $group: { _id: '$storeId', count: { $sum: 1 } } },
      ]),
      PendingReview.aggregate([
        { $match: { status: 'PENDING', submittedByStores: { $in: storeIds } } },
        { $unwind: '$submittedByStores' },
        { $match: { submittedByStores: { $in: storeIds } } },
        { $group: { _id: '$submittedByStores', count: { $sum: 1 } } },
      ]),
    ]);

    productsCountMap = new Map(productCounts.map((row) => [String(row._id), row.count]));
    sessionsCountMap = new Map(sessionCounts.map((row) => [String(row._id), row.count]));
    pendingReviewsCountMap = new Map(reviewCounts.map((row) => [String(row._id), row.count]));
  }

  const items = users.map((user) => {
    const json = typeof user.toJSON === 'function' ? user.toJSON() : { ...user };
    const idStr = String(user._id);
    return {
      ...json,
      productsCount: productsCountMap.get(idStr) ?? 0,
      sessionsCount: sessionsCountMap.get(idStr) ?? 0,
      pendingReviewsCount: pendingReviewsCountMap.get(idStr) ?? 0,
    };
  });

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
 * Activates or suspends a store/user account while preventing self-deactivation.
 * When suspending an account, active refresh sessions are immediately revoked.
 *
 * @param {string} storeId
 * @param {{ isActive: boolean }} payload
 * @param {import('mongoose').Types.ObjectId | string} adminUserId
 */
export async function updateStoreStatus(storeId, payload, adminUserId) {
  if (payload.isActive === false && String(storeId) === String(adminUserId)) {
    throw new ApiError(400, 'Cannot deactivate your own account');
  }

  const user = await User.findById(storeId);
  if (!user) {
    throw new ApiError(404, 'Store account not found');
  }

  user.isActive = payload.isActive;
  await user.save();

  if (payload.isActive === false) {
    await RefreshSession.updateMany(
      { userId: user._id, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
  }

  return user.toJSON();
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
 * Persists a Notification document in MongoDB first, then broadcasts an FCM push
 * notification to the 'catalog_updates' topic (for ALL_STORES) or 'store_<id>' topic
 * (for SINGLE_STORE). Falls back to a simulated FCM send when Firebase credentials
 * are not configured while still keeping the persistent Notification in MongoDB.
 *
 * @param {{
 *   type?: 'CATALOG_UPDATE' | 'APP_UPDATE' | 'GENERAL',
 *   title: string,
 *   body: string,
 *   catalogVersion?: number | null,
 *   actionUrl?: string | null,
 *   targetStoreId?: string | null,
 * }} payload
 * @param {import('mongoose').Types.ObjectId | string} adminUserId
 */
export async function broadcastCatalogUpdate(payload, adminUserId) {
  const type = payload.type ?? 'CATALOG_UPDATE';
  let targetScope = 'ALL_STORES';
  let targetStoreObjectId = null;

  if (payload.targetStoreId) {
    const targetStore = await User.findById(payload.targetStoreId).select('_id').lean();
    if (!targetStore) {
      throw new ApiError(404, 'Target store not found');
    }
    targetScope = 'SINGLE_STORE';
    targetStoreObjectId = targetStore._id;
  }

  const catalogVersion =
    type === 'CATALOG_UPDATE'
      ? (payload.catalogVersion ?? (await getCurrentCatalogVersion()))
      : (payload.catalogVersion ?? null);

  const actionUrl = payload.actionUrl ?? null;

  const notification = new Notification({
    title: payload.title,
    body: payload.body,
    type,
    catalogVersion,
    actionUrl,
    targetScope,
    targetStoreId: targetStoreObjectId,
    readByStores: [],
    createdBy: adminUserId,
  });

  await notification.save();

  const topic =
    targetScope === 'SINGLE_STORE'
      ? `store_${targetStoreObjectId.toString()}`
      : CATALOG_UPDATES_TOPIC;

  const message = {
    topic,
    notification: {
      title: notification.title,
      body: notification.body,
    },
    data: {
      type: notification.type,
      notificationId: notification._id.toString(),
      catalogVersion:
        notification.catalogVersion !== null && notification.catalogVersion !== undefined
          ? String(notification.catalogVersion)
          : '',
      actionUrl: notification.actionUrl ?? '',
    },
  };

  const messaging = firebaseConfig.getFirebaseMessaging();

  if (!messaging) {
    if (env.NODE_ENV === 'production') {
      console.warn(
        '[FCM Broadcast Skipped] Notification persisted in MongoDB, but Firebase credentials are not configured.'
      );
    } else {
      console.info('[FCM Simulated Broadcast]', JSON.stringify(message));
    }

    return {
      simulated: true,
      topic,
      type: notification.type,
      targetScope: notification.targetScope,
      targetStoreId: notification.targetStoreId,
      catalogVersion: notification.catalogVersion,
      actionUrl: notification.actionUrl,
      notificationId: notification._id.toString(),
      notification,
      messageId: null,
    };
  }

  const messageId = await messaging.send(message);

  return {
    simulated: false,
    topic,
    type: notification.type,
    targetScope: notification.targetScope,
    targetStoreId: notification.targetStoreId,
    catalogVersion: notification.catalogVersion,
    actionUrl: notification.actionUrl,
    notificationId: notification._id.toString(),
    notification,
    messageId,
  };
}
