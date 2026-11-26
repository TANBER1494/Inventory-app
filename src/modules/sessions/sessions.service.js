import mongoose from 'mongoose';
import { ApiError } from '../../shared/utils/ApiError.js';
import { normalizeBarcodes } from '../../shared/utils/product.js';
import { PendingReview } from '../admin/pendingReview.model.js';
import { MasterProduct } from '../catalog/masterProduct.model.js';
import { StoreProduct } from '../store/storeProduct.model.js';
import { InventorySession } from './inventorySession.model.js';

/**
 * Ensures none of the supplied barcodes already exist on another active StoreProduct
 * belonging to the same store inside the current database transaction.
 *
 * @param {string} storeId
 * @param {string[]} barcodes
 * @param {import('mongoose').ClientSession} dbSession
 * @param {unknown} [excludeId]
 */
async function assertNoStoreBarcodeConflict(storeId, barcodes, dbSession, excludeId = null) {
  if (barcodes.length === 0) {
    return;
  }

  const filter = {
    storeId,
    isDeleted: false,
    barcodes: { $in: barcodes },
  };

  if (excludeId) {
    filter._id = { $ne: excludeId };
  }

  const conflict = await StoreProduct.findOne(filter)
    .session(dbSession)
    .select('_id name barcodes')
    .lean();

  if (conflict) {
    throw new ApiError(409, 'One or more barcodes already exist in your store catalog');
  }
}

/**
 * Atomically upserts a PENDING review record for an unknown barcode using an
 * aggregation pipeline update so submissionCount always equals the exact number
 * of unique stores in submittedByStores. Retries once on duplicate key (11000)
 * races across concurrent store finalizations.
 *
 * @param {{
 *   barcode: string,
 *   suggestedName?: string,
 *   unit?: string,
 *   category?: string,
 *   storeObjectId: mongoose.Types.ObjectId,
 *   dbSession: import('mongoose').ClientSession,
 * }} params
 */
async function upsertPendingReviewWithRetry({
  barcode,
  suggestedName,
  unit,
  category,
  storeObjectId,
  dbSession,
}) {
  const filter = { barcode, status: 'PENDING' };
  const pipeline = [
    {
      $set: {
        barcode,
        status: 'PENDING',
        unit: { $ifNull: ['$unit', unit || 'قطعة'] },
        category: { $ifNull: ['$category', category || 'عام'] },
        submittedByStores: {
          $setUnion: [{ $ifNull: ['$submittedByStores', []] }, [storeObjectId]],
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
    session: dbSession,
    updatePipeline: true,
  };

  try {
    return await PendingReview.findOneAndUpdate(filter, pipeline, options);
  } catch (err) {
    if (err?.code === 11000) {
      return PendingReview.findOneAndUpdate(filter, pipeline, options);
    }
    throw err;
  }
}

/**
 * Applies catalogUpdates (priceUpdates, newProducts, linkedBarcodes) within the active
 * transaction and returns resolved tempId mappings plus candidate unknown barcodes.
 *
 * @param {string} userId
 * @param {{ priceUpdates?: Array, newProducts?: Array, linkedBarcodes?: Array }} catalogUpdates
 * @param {import('mongoose').ClientSession} dbSession
 */
async function applyCatalogUpdates(userId, catalogUpdates, dbSession) {
  const tempIdToProductId = new Map();
  const pendingCandidates = new Map();

  for (const update of catalogUpdates.priceUpdates || []) {
    const product = await StoreProduct.findOne({
      _id: update.storeProductId,
      storeId: userId,
      isDeleted: false,
    }).session(dbSession);

    if (!product) {
      throw new ApiError(404, `Store product not found: ${update.storeProductId}`);
    }

    if (update.costPricePiasters !== undefined) {
      product.costPricePiasters = update.costPricePiasters;
    }
    if (update.sellingPricePiasters !== undefined) {
      product.sellingPricePiasters = update.sellingPricePiasters;
    }

    await product.save({ session: dbSession });
  }

  for (const newProd of catalogUpdates.newProducts || []) {
    const barcodes = normalizeBarcodes(newProd.barcodes);
    await assertNoStoreBarcodeConflict(userId, barcodes, dbSession);

    const created = new StoreProduct({
      ...(newProd.storeProductId ? { _id: newProd.storeProductId } : {}),
      storeId: userId,
      masterProductId: null,
      name: newProd.name,
      category: newProd.category ?? 'عام',
      unit: newProd.unit ?? 'قطعة',
      barcodes,
      costPricePiasters: newProd.costPricePiasters ?? 0,
      sellingPricePiasters:
        newProd.sellingPricePiasters === undefined ? null : newProd.sellingPricePiasters,
      isDeleted: false,
    });

    await created.save({ session: dbSession });

    if (newProd.tempId) {
      tempIdToProductId.set(newProd.tempId, created._id);
    }

    for (const barcode of barcodes) {
      if (!pendingCandidates.has(barcode)) {
        pendingCandidates.set(barcode, {
          barcode,
          suggestedName: created.name,
          unit: created.unit,
          category: created.category,
        });
      }
    }
  }

  for (const link of catalogUpdates.linkedBarcodes || []) {
    const product = await StoreProduct.findOne({
      _id: link.storeProductId,
      storeId: userId,
      isDeleted: false,
    }).session(dbSession);

    if (!product) {
      throw new ApiError(404, `Store product not found: ${link.storeProductId}`);
    }

    const incomingBarcodes = normalizeBarcodes(link.barcodes);
    const existingSet = new Set(product.barcodes || []);
    const newBarcodes = incomingBarcodes.filter((barcode) => !existingSet.has(barcode));

    if (newBarcodes.length === 0) {
      continue;
    }

    await assertNoStoreBarcodeConflict(userId, newBarcodes, dbSession, product._id);

    product.barcodes = [...(product.barcodes || []), ...newBarcodes];
    await product.save({ session: dbSession });

    for (const barcode of newBarcodes) {
      if (!pendingCandidates.has(barcode)) {
        pendingCandidates.set(barcode, {
          barcode,
          suggestedName: product.name,
          unit: product.unit,
          category: product.category,
        });
      }
    }
  }

  return { tempIdToProductId, pendingCandidates };
}

/**
 * Builds frozen snapshot items and server-verified integer piaster totals.
 *
 * @param {Array} rawItems
 * @param {Map<string, mongoose.Types.ObjectId>} tempIdToProductId
 */
function buildSessionSnapshot(rawItems, tempIdToProductId) {
  let totalCostPiasters = 0;
  let totalProfitPiasters = 0;
  let hasSellingPrices = false;

  const items = rawItems.map((item) => {
    const resolvedStoreProductId =
      item.storeProductId || (item.tempId ? tempIdToProductId.get(item.tempId) : null);

    if (!resolvedStoreProductId) {
      throw new ApiError(400, `Unable to resolve storeProductId for item: ${item.name}`);
    }

    const lineTotalCostPiasters = Math.round(item.quantity * item.costPricePiasters);
    if (!Number.isSafeInteger(lineTotalCostPiasters) || lineTotalCostPiasters < 0) {
      throw new ApiError(400, `Invalid line total calculation for item: ${item.name}`);
    }

    totalCostPiasters += lineTotalCostPiasters;

    const sellingPricePiasters =
      item.sellingPricePiasters === undefined ? null : item.sellingPricePiasters;

    if (sellingPricePiasters !== null) {
      hasSellingPrices = true;
      totalProfitPiasters += Math.round(
        item.quantity * (sellingPricePiasters - item.costPricePiasters)
      );
    }

    return {
      storeProductId: resolvedStoreProductId,
      name: item.name,
      category: item.category ?? 'عام',
      unit: item.unit ?? 'قطعة',
      barcodes: normalizeBarcodes(item.barcodes),
      quantity: item.quantity,
      costPricePiasters: item.costPricePiasters,
      sellingPricePiasters,
      lineTotalCostPiasters,
    };
  });

  if (!Number.isSafeInteger(totalCostPiasters)) {
    throw new ApiError(400, 'Session total cost exceeds safe integer limits');
  }

  const totalExpectedProfitPiasters = hasSellingPrices ? Math.max(0, totalProfitPiasters) : null;

  return {
    items,
    totalItemsCount: items.length,
    totalCostPiasters,
    totalExpectedProfitPiasters,
  };
}

/**
 * Finalizes an inventory session atomically with strict sessionUuid idempotency,
 * store catalog updates, server-verified piaster math, and PendingReview deduplication.
 *
 * @param {string} userId
 * @param {object} payload
 * @returns {Promise<{ session: object, created: boolean }>}
 */
export async function finalizeSession(userId, payload) {
  const existingSession = await InventorySession.findOne({ sessionUuid: payload.sessionUuid });
  if (existingSession) {
    if (String(existingSession.storeId) !== String(userId)) {
      throw new ApiError(409, 'sessionUuid already exists for another store');
    }
    return { session: existingSession, created: false };
  }

  const dbSession = await mongoose.startSession();
  let createdSession;

  try {
    await dbSession.withTransaction(async () => {
      const catalogUpdates = payload.catalogUpdates || {
        priceUpdates: [],
        newProducts: [],
        linkedBarcodes: [],
      };

      // Snapshot master-linked store barcodes before applying linkedBarcodes so newly linked
      // unknown barcodes on master-linked products are still submitted for review.
      const preExistingMasterLinkedBarcodes = new Set();
      const candidateFromUpdates = [
        ...(catalogUpdates.newProducts || []).flatMap((p) => normalizeBarcodes(p.barcodes)),
        ...(catalogUpdates.linkedBarcodes || []).flatMap((l) => normalizeBarcodes(l.barcodes)),
      ];

      if (candidateFromUpdates.length > 0) {
        const masterStoreProducts = await StoreProduct.find({
          storeId: userId,
          masterProductId: { $ne: null },
          isDeleted: false,
          barcodes: { $in: candidateFromUpdates },
        })
          .session(dbSession)
          .select('barcodes')
          .lean();

        for (const product of masterStoreProducts) {
          for (const barcode of product.barcodes || []) {
            preExistingMasterLinkedBarcodes.add(barcode);
          }
        }
      }

      const { tempIdToProductId, pendingCandidates } = await applyCatalogUpdates(
        userId,
        catalogUpdates,
        dbSession
      );

      const snapshot = buildSessionSnapshot(payload.items, tempIdToProductId);

      const sessionDoc = new InventorySession({
        sessionUuid: payload.sessionUuid,
        storeId: userId,
        name: payload.name,
        status: 'COMPLETED',
        startedAt: payload.startedAt,
        completedAt: new Date(),
        ...snapshot,
      });

      await sessionDoc.save({ session: dbSession });
      createdSession = sessionDoc;

      if (pendingCandidates.size > 0) {
        const candidateBarcodes = [...pendingCandidates.keys()];
        const existingMasters = await MasterProduct.find({
          barcodes: { $in: candidateBarcodes },
        })
          .session(dbSession)
          .select('barcodes')
          .lean();

        const knownMasterBarcodes = new Set();
        for (const master of existingMasters) {
          for (const barcode of master.barcodes || []) {
            knownMasterBarcodes.add(barcode);
          }
        }

        const storeObjectId = new mongoose.Types.ObjectId(userId);

        for (const candidate of pendingCandidates.values()) {
          if (
            knownMasterBarcodes.has(candidate.barcode) ||
            preExistingMasterLinkedBarcodes.has(candidate.barcode)
          ) {
            continue;
          }

          await upsertPendingReviewWithRetry({
            ...candidate,
            storeObjectId,
            dbSession,
          });
        }
      }
    });
  } catch (err) {
    if (err?.code === 11000) {
      const committedSession = await InventorySession.findOne({
        sessionUuid: payload.sessionUuid,
      });
      if (committedSession) {
        if (String(committedSession.storeId) !== String(userId)) {
          throw new ApiError(409, 'sessionUuid already exists for another store');
        }
        return { session: committedSession, created: false };
      }
    }
    throw err;
  } finally {
    await dbSession.endSession();
  }

  return { session: createdSession, created: true };
}

/**
 * Lists paginated completed inventory sessions for the authenticated store
 * without the heavy items array.
 *
 * @param {string} userId
 * @param {{ page?: number, limit?: number }} query
 */
export async function listSessions(userId, query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const filter = { storeId: userId };

  const [items, total] = await Promise.all([
    InventorySession.find(filter)
      .select('-items')
      .sort({ completedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    InventorySession.countDocuments(filter),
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
 * Retrieves the full frozen snapshot for a specific inventory session owned by the store.
 *
 * @param {string} userId
 * @param {string} sessionId
 */
export async function getSessionById(userId, sessionId) {
  const session = await InventorySession.findOne({
    _id: sessionId,
    storeId: userId,
  });

  if (!session) {
    throw new ApiError(404, 'Inventory session not found');
  }

  return session;
}
