import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import firebaseConfig from '../../config/firebase.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { escapeRegex, normalizeBarcodes } from '../../shared/utils/product.js';
import { RefreshSession } from '../auth/refreshSession.model.js';
import { User } from '../auth/user.model.js';
import { getCurrentCatalogVersion, getNextCatalogVersion } from '../catalog/catalog.service.js';
import { MasterProduct } from '../catalog/masterProduct.model.js';
import { Notification } from '../notifications/notification.model.js';
import { InventorySession } from '../sessions/inventorySession.model.js';
import { StoreProduct } from '../store/storeProduct.model.js';
import { PendingReview, upsertPendingReview } from './pendingReview.model.js';

const CATALOG_UPDATES_TOPIC = 'catalog_updates';

/**
 * Automatically backfills active unlinked StoreProducts (isDeleted: false,
 * masterProductId: null, non-empty barcodes) belonging to OWNER stores whose
 * barcode does not yet exist in MasterProduct into PendingReview (status: 'PENDING').
 *
 * Skips barcodes that were previously REJECTED or already recorded for that store
 * in an active PENDING review so repeated admin list calls remain idempotent and fast.
 */
export async function backfillPendingReviewsFromUnlinkedStoreProducts() {
  const ownerUsers = await User.find({ role: 'OWNER' }).select('_id').lean();
  if (ownerUsers.length === 0) {
    return;
  }

  const ownerIds = ownerUsers.map((u) => u._id);

  const unlinkedProducts = await StoreProduct.find({
    storeId: { $in: ownerIds },
    isDeleted: false,
    masterProductId: null,
    'barcodes.0': { $exists: true },
  })
    .select('storeId name category unit barcodes')
    .lean();

  if (unlinkedProducts.length === 0) {
    return;
  }

  const candidateBarcodeSet = new Set();
  for (const product of unlinkedProducts) {
    for (const barcode of normalizeBarcodes(product.barcodes)) {
      candidateBarcodeSet.add(barcode);
    }
  }

  if (candidateBarcodeSet.size === 0) {
    return;
  }

  const candidateBarcodes = Array.from(candidateBarcodeSet);

  const [existingMasters, existingReviews] = await Promise.all([
    MasterProduct.find({ barcodes: { $in: candidateBarcodes } })
      .select('barcodes')
      .lean(),
    PendingReview.find({
      barcode: { $in: candidateBarcodes },
      status: { $in: ['PENDING', 'REJECTED'] },
    })
      .select('barcode status submittedByStores')
      .lean(),
  ]);

  const masterBarcodeSet = new Set();
  for (const master of existingMasters) {
    for (const barcode of master.barcodes || []) {
      masterBarcodeSet.add(barcode);
    }
  }

  const rejectedBarcodeSet = new Set();
  const pendingStoresByBarcode = new Map();

  for (const review of existingReviews) {
    if (review.status === 'REJECTED') {
      rejectedBarcodeSet.add(review.barcode);
    } else if (review.status === 'PENDING') {
      const storeSet = pendingStoresByBarcode.get(review.barcode) || new Set();
      for (const storeId of review.submittedByStores || []) {
        storeSet.add(String(storeId));
      }
      pendingStoresByBarcode.set(review.barcode, storeSet);
    }
  }

  for (const product of unlinkedProducts) {
    const storeIdStr = String(product.storeId);
    for (const barcode of normalizeBarcodes(product.barcodes)) {
      if (masterBarcodeSet.has(barcode) || rejectedBarcodeSet.has(barcode)) {
        continue;
      }

      const existingStores = pendingStoresByBarcode.get(barcode);
      if (existingStores && existingStores.has(storeIdStr)) {
        continue;
      }

      await upsertPendingReview({
        barcode,
        suggestedName: product.name,
        unit: product.unit,
        category: product.category,
        storeObjectId: product.storeId,
      });

      if (!pendingStoresByBarcode.has(barcode)) {
        pendingStoresByBarcode.set(barcode, new Set([storeIdStr]));
      } else {
        pendingStoresByBarcode.get(barcode).add(storeIdStr);
      }
    }
  }
}

/**
 * Finds any PENDING barcode reviews whose barcode already exists in MasterProduct.barcodes
 * and automatically marks them APPROVED linked to that MasterProduct so already-existing
 * master barcodes never clutter the pending queue.
 *
 * @returns {Promise<number>} Number of pending reviews auto-resolved
 */
export async function autoResolveDuplicatePendingReviews() {
  const pendingReviews = await PendingReview.find({ status: 'PENDING' })
    .select('_id barcode')
    .lean();

  if (pendingReviews.length === 0) {
    return 0;
  }

  const pendingBarcodes = Array.from(
    new Set(pendingReviews.map((review) => review.barcode).filter(Boolean))
  );
  if (pendingBarcodes.length === 0) {
    return 0;
  }

  const existingMasters = await MasterProduct.find({ barcodes: { $in: pendingBarcodes } })
    .select('_id barcodes')
    .lean();

  if (existingMasters.length === 0) {
    return 0;
  }

  const masterIdByBarcode = new Map();
  for (const master of existingMasters) {
    for (const barcode of master.barcodes || []) {
      if (!masterIdByBarcode.has(barcode)) {
        masterIdByBarcode.set(barcode, master._id);
      }
    }
  }

  const reviewedAt = new Date();
  const bulkOps = [];

  for (const review of pendingReviews) {
    const masterId = masterIdByBarcode.get(review.barcode);
    if (!masterId) {
      continue;
    }

    bulkOps.push({
      updateOne: {
        filter: { _id: review._id, status: 'PENDING' },
        update: {
          $set: {
            status: 'APPROVED',
            resolvedMasterProductId: masterId,
            reviewedAt,
            rejectionReason: null,
          },
        },
      },
    });
  }

  if (bulkOps.length === 0) {
    return 0;
  }

  const res = await PendingReview.bulkWrite(bulkOps, { ordered: false });
  return res.modifiedCount ?? bulkOps.length;
}

/**
 * Lists PENDING barcode reviews ordered by popularity (submissionCount DESC)
 * and oldest submission first (createdAt ASC), with optional storeId filtering
 * and populated store details for submittedByStores.
 *
 * @param {{ page?: number, limit?: number, storeId?: string }} query
 */
export async function listPendingReviews(query = {}) {
  await backfillPendingReviewsFromUnlinkedStoreProducts();
  await autoResolveDuplicatePendingReviews();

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
  await backfillPendingReviewsFromUnlinkedStoreProducts();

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

      let masterProduct = await MasterProduct.findOne({ barcodes: review.barcode }).session(
        dbSession
      );

      if (!masterProduct) {
        if (payload.targetMasterProductId) {
          masterProduct = await MasterProduct.findById(payload.targetMasterProductId).session(
            dbSession
          );
          if (!masterProduct) {
            throw new ApiError(404, 'Target master product not found');
          }

          masterProduct.barcodes = [...(masterProduct.barcodes || []), review.barcode];
          masterProduct.catalogVersion = await getNextCatalogVersion({ session: dbSession });
          await masterProduct.save({ session: dbSession });
        } else {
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
 * Bulk-approves all valid PENDING barcode reviews from the provided reviewIds inside
 * a single MongoDB transaction, creating a MasterProduct for each and incrementing
 * catalogVersion once for the entire batch.
 *
 * @param {string[]} reviewIds
 * @param {import('mongoose').Types.ObjectId | string} reviewerId
 */
export async function bulkApprovePendingReviews(reviewIds, reviewerId) {
  const uniqueReviewIds = Array.from(new Set(reviewIds.map(String)));
  const dbSession = await mongoose.startSession();
  let result;

  try {
    await dbSession.withTransaction(async () => {
      result = null;

      const foundReviews = await PendingReview.find({
        _id: { $in: uniqueReviewIds },
      }).session(dbSession);

      const reviewById = new Map(foundReviews.map((review) => [review._id.toString(), review]));
      const validPendingReviews = [];
      const skipped = [];

      for (const id of uniqueReviewIds) {
        const review = reviewById.get(id);
        if (!review) {
          skipped.push({ reviewId: id, reason: 'Pending review not found' });
          continue;
        }
        if (review.status !== 'PENDING') {
          skipped.push({
            reviewId: id,
            reason: `Review has already been ${review.status.toLowerCase()}`,
          });
          continue;
        }
        validPendingReviews.push(review);
      }

      const candidateBarcodes = Array.from(new Set(validPendingReviews.map((r) => r.barcode)));
      const existingMasters =
        candidateBarcodes.length > 0
          ? await MasterProduct.find({ barcodes: { $in: candidateBarcodes } })
              .session(dbSession)
              .select('_id barcodes')
              .lean()
          : [];

      const masterIdByBarcode = new Map();
      for (const master of existingMasters) {
        for (const barcode of master.barcodes || []) {
          if (!masterIdByBarcode.has(barcode)) {
            masterIdByBarcode.set(barcode, master._id);
          }
        }
      }

      if (validPendingReviews.length === 0) {
        const currentVersion = await getCurrentCatalogVersion();
        result = {
          approvedCount: 0,
          skippedCount: skipped.length,
          catalogVersion: currentVersion,
          reviews: [],
          masterProducts: [],
          skipped,
        };
        return;
      }

      // Increment catalogVersion once for the entire bulk-approved batch only when
      // at least one new MasterProduct will be created.
      const needsNewMaster = validPendingReviews.some(
        (review) => !masterIdByBarcode.has(review.barcode)
      );
      const catalogVersion = needsNewMaster
        ? await getNextCatalogVersion({ session: dbSession })
        : await getCurrentCatalogVersion();
      const reviewedAt = new Date();
      const createdMasterProducts = [];
      const approvedReviews = [];

      for (const review of validPendingReviews) {
        let resolvedMasterId = masterIdByBarcode.get(review.barcode);

        if (!resolvedMasterId) {
          const productName =
            review.suggestedNames?.find((n) => typeof n === 'string' && n.trim().length > 0)?.trim() ||
            review.barcode;

          const masterProduct = new MasterProduct({
            name: productName,
            category: review.category || 'عام',
            unit: review.unit || 'قطعة',
            barcodes: [review.barcode],
            catalogVersion,
            isActive: true,
          });
          await masterProduct.save({ session: dbSession });

          resolvedMasterId = masterProduct._id;
          masterIdByBarcode.set(review.barcode, resolvedMasterId);
          createdMasterProducts.push(masterProduct);
        }

        review.status = 'APPROVED';
        review.resolvedMasterProductId = resolvedMasterId;
        review.reviewedBy = reviewerId ?? null;
        review.reviewedAt = reviewedAt;
        review.rejectionReason = null;
        review.$where = { status: 'PENDING' };
        await review.save({ session: dbSession });

        approvedReviews.push(review);
      }

      result = {
        approvedCount: approvedReviews.length,
        skippedCount: skipped.length,
        catalogVersion,
        reviews: approvedReviews,
        masterProducts: createdMasterProducts,
        skipped,
      };
    });
  } catch (err) {
    throw mapConcurrentReviewError(err);
  } finally {
    await dbSession.endSession();
  }

  return result;
}

/**
 * Bulk-rejects all matching PENDING barcode reviews in a single atomic updateMany operation,
 * recording who rejected them, when, and the optional rejection reason.
 *
 * @param {string[]} reviewIds
 * @param {import('mongoose').Types.ObjectId | string} reviewerId
 * @param {string} [reason]
 */
export async function bulkRejectPendingReviews(reviewIds, reviewerId, reason) {
  const uniqueReviewIds = Array.from(new Set(reviewIds.map(String)));
  const reviewedAt = new Date();
  const rejectionReason =
    typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null;

  const updateResult = await PendingReview.updateMany(
    {
      _id: { $in: uniqueReviewIds },
      status: 'PENDING',
    },
    {
      $set: {
        status: 'REJECTED',
        reviewedBy: reviewerId ?? null,
        reviewedAt,
        rejectionReason,
      },
    }
  );

  return {
    rejectedCount: updateResult.modifiedCount ?? 0,
  };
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
