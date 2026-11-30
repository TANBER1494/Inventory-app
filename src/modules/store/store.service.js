import mongoose from 'mongoose';
import { ApiError } from '../../shared/utils/ApiError.js';
import { escapeRegex, normalizeBarcodes } from '../../shared/utils/product.js';
import { upsertPendingReview } from '../admin/pendingReview.model.js';
import { User } from '../auth/user.model.js';
import { getCurrentCatalogVersion } from '../catalog/catalog.service.js';
import { MasterProduct } from '../catalog/masterProduct.model.js';
import { notifyAdminsOnStoreSync } from '../notifications/notifications.service.js';
import { StoreProduct } from './storeProduct.model.js';

/**
 * Ensures none of the supplied barcodes already exist on another active StoreProduct
 * belonging to the same store.
 *
 * @param {string} storeId
 * @param {string[]} barcodes
 * @param {unknown} [excludeId]
 */
async function assertNoStoreBarcodeConflict(storeId, barcodes, excludeId = null) {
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

  const conflict = await StoreProduct.findOne(filter).select('_id name barcodes').lean();
  if (conflict) {
    throw new ApiError(409, 'One or more barcodes already exist in your store catalog');
  }
}

/**
 * Previews active MasterProduct items that are either newer than the caller's
 * lastSyncedCatalogVersion or not yet linked to any of the caller's StoreProducts,
 * without mutating any StoreProduct or User documents.
 *
 * Soft-deleted store products linked to a masterProductId are treated as already linked
 * (and excluded) so deleted catalog items are not re-proposed for import.
 *
 * @param {string} userId
 */
export async function previewMasterCatalogSync(userId) {
  const user = await User.findById(userId).select('lastSyncedCatalogVersion').lean();
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const currentStoreVersion = user.lastSyncedCatalogVersion || 0;

  const [activeMasterProducts, currentCatalogVersion, storeProducts] = await Promise.all([
    MasterProduct.find({ isActive: true })
      .sort({ catalogVersion: -1, name: 1, _id: 1 })
      .lean(),
    getCurrentCatalogVersion(),
    StoreProduct.find({ storeId: user._id })
      .select('_id masterProductId barcodes isDeleted')
      .lean(),
  ]);

  const storeByMasterId = new Map();
  for (const storeProduct of storeProducts) {
    if (storeProduct.masterProductId) {
      const masterIdStr = storeProduct.masterProductId.toString();
      const existing = storeByMasterId.get(masterIdStr);
      if (!existing || (existing.isDeleted && !storeProduct.isDeleted)) {
        storeByMasterId.set(masterIdStr, storeProduct);
      }
    }
  }

  let maxMasterVersion = 0;
  const items = [];

  for (const masterProduct of activeMasterProducts) {
    if (masterProduct.catalogVersion > maxMasterVersion) {
      maxMasterVersion = masterProduct.catalogVersion;
    }

    const masterIdStr = masterProduct._id.toString();
    const linkedStoreProduct = storeByMasterId.get(masterIdStr);

    if (linkedStoreProduct && linkedStoreProduct.isDeleted) {
      continue;
    }

    const isLinked = Boolean(linkedStoreProduct);
    const isNewVersion = masterProduct.catalogVersion > currentStoreVersion;

    if (isNewVersion || !isLinked) {
      items.push({
        ...masterProduct,
        isLinked,
        isNewVersion,
      });
    }
  }

  const latestCatalogVersion = Math.max(
    currentStoreVersion,
    currentCatalogVersion,
    maxMasterVersion
  );

  return {
    items,
    totalCount: items.length,
    latestCatalogVersion,
    currentStoreVersion,
  };
}

/**
 * Pulls incremental updates from MasterProduct into the authenticated user's store catalog
 * without overwriting merchant-customized names, categories, units, or prices.
 *
 * When `payload.selectedMasterProductIds` is omitted, keeps full incremental hydration behavior.
 * When `payload.selectedMasterProductIds` is provided (even empty `[]`), only upserts/links
 * active MasterProducts whose `_id` is in `selectedMasterProductIds` (never overwriting
 * existing store prices), while still advancing `user.lastSyncedCatalogVersion` to
 * `latestCatalogVersion` so unselected items are not forced in on future syncs.
 *
 * Soft-deleted store products linked to a masterProductId are skipped so deleted
 * catalog items never reappear on future syncs, while only active products occupy barcodes.
 *
 * Whenever an OWNER store completes sync, notifies all active ADMIN users.
 *
 * @param {string} userId
 * @param {{ selectedMasterProductIds?: string[] }} [payload]
 */
export async function syncMasterCatalog(userId, payload = {}) {
  const user = await User.findById(userId);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const lastSyncedVersion = user.lastSyncedCatalogVersion || 0;
  const isSelectiveSync = Array.isArray(payload?.selectedMasterProductIds);
  const uniqueSelectedIds = isSelectiveSync
    ? Array.from(new Set(payload.selectedMasterProductIds.map(String)))
    : [];

  let changedMasterProducts;
  let deactivatedMasterDocs = [];
  let currentCatalogVersion;
  let storeProducts;

  if (isSelectiveSync) {
    [changedMasterProducts, deactivatedMasterDocs, currentCatalogVersion, storeProducts] =
      await Promise.all([
        uniqueSelectedIds.length > 0
          ? MasterProduct.find({
              _id: { $in: uniqueSelectedIds },
            })
              .sort({ catalogVersion: 1, _id: 1 })
              .lean()
          : Promise.resolve([]),
        MasterProduct.find({
          catalogVersion: { $gt: lastSyncedVersion },
          isActive: false,
        })
          .select('_id catalogVersion')
          .lean(),
        getCurrentCatalogVersion(),
        StoreProduct.find({ storeId: user._id })
          .select('_id masterProductId barcodes isDeleted')
          .lean(),
      ]);
  } else {
    [changedMasterProducts, currentCatalogVersion, storeProducts] = await Promise.all([
      MasterProduct.find({
        catalogVersion: { $gt: lastSyncedVersion },
      })
        .sort({ catalogVersion: 1, _id: 1 })
        .lean(),
      getCurrentCatalogVersion(),
      StoreProduct.find({ storeId: user._id })
        .select('_id masterProductId barcodes isDeleted')
        .lean(),
    ]);
  }

  const existingBarcodeSet = new Set();
  const storeByMasterId = new Map();
  const unlinkedStoreByBarcode = new Map();

  for (const storeProduct of storeProducts) {
    if (!storeProduct.isDeleted) {
      for (const barcode of storeProduct.barcodes || []) {
        existingBarcodeSet.add(barcode);
        if (!storeProduct.masterProductId && !unlinkedStoreByBarcode.has(barcode)) {
          unlinkedStoreByBarcode.set(barcode, storeProduct);
        }
      }
    }

    if (storeProduct.masterProductId) {
      const masterIdStr = storeProduct.masterProductId.toString();
      const existing = storeByMasterId.get(masterIdStr);
      // Prefer active link if both active and deleted records somehow exist; otherwise retain deleted link.
      if (!existing || (existing.isDeleted && !storeProduct.isDeleted)) {
        storeByMasterId.set(masterIdStr, storeProduct);
      }
    }
  }

  const bulkOps = [];
  const opMeta = [];
  const deactivatedMasterProductIds = [];
  const claimedUnlinkedStoreIds = new Set();
  let plannedAddedCount = 0;
  let plannedUpdatedBarcodesCount = 0;
  let maxFetchedVersion = lastSyncedVersion;

  if (isSelectiveSync) {
    for (const deactivated of deactivatedMasterDocs) {
      if (deactivated.catalogVersion > maxFetchedVersion) {
        maxFetchedVersion = deactivated.catalogVersion;
      }
      deactivatedMasterProductIds.push(deactivated._id.toString());
    }
  }

  for (const masterProduct of changedMasterProducts) {
    if (masterProduct.catalogVersion > maxFetchedVersion) {
      maxFetchedVersion = masterProduct.catalogVersion;
    }

    const masterIdStr = masterProduct._id.toString();

    if (masterProduct.isActive === false) {
      if (!isSelectiveSync) {
        deactivatedMasterProductIds.push(masterIdStr);
      }
      continue;
    }

    const masterBarcodes = normalizeBarcodes(masterProduct.barcodes);
    const linkedStoreProduct = storeByMasterId.get(masterIdStr);

    if (linkedStoreProduct) {
      if (linkedStoreProduct.isDeleted) {
        continue;
      }

      const newBarcodes = masterBarcodes.filter((barcode) => !existingBarcodeSet.has(barcode));
      if (newBarcodes.length > 0) {
        bulkOps.push({
          updateOne: {
            filter: { _id: linkedStoreProduct._id, storeId: user._id, isDeleted: false },
            update: { $addToSet: { barcodes: { $each: newBarcodes } } },
          },
        });
        opMeta.push({ type: 'update', barcodeCount: newBarcodes.length });

        for (const barcode of newBarcodes) {
          existingBarcodeSet.add(barcode);
        }
        plannedUpdatedBarcodesCount += newBarcodes.length;
      }
      continue;
    }

    // In selective sync, if the store already has an active unlinked StoreProduct sharing
    // a barcode with the selected MasterProduct, link it without overwriting store prices/metadata.
    if (isSelectiveSync && masterBarcodes.length > 0) {
      let matchingUnlinked = null;
      for (const barcode of masterBarcodes) {
        const candidate = unlinkedStoreByBarcode.get(barcode);
        if (candidate && !claimedUnlinkedStoreIds.has(candidate._id.toString())) {
          matchingUnlinked = candidate;
          break;
        }
      }

      if (matchingUnlinked) {
        const newBarcodes = masterBarcodes.filter((barcode) => !existingBarcodeSet.has(barcode));
        const updateDoc = {
          $set: { masterProductId: masterProduct._id },
        };
        if (newBarcodes.length > 0) {
          updateDoc.$addToSet = { barcodes: { $each: newBarcodes } };
        }

        bulkOps.push({
          updateOne: {
            filter: {
              _id: matchingUnlinked._id,
              storeId: user._id,
              isDeleted: false,
              masterProductId: null,
            },
            update: updateDoc,
          },
        });
        opMeta.push({ type: 'link', barcodeCount: newBarcodes.length });

        claimedUnlinkedStoreIds.add(matchingUnlinked._id.toString());
        for (const barcode of newBarcodes) {
          existingBarcodeSet.add(barcode);
        }
        storeByMasterId.set(masterIdStr, {
          _id: matchingUnlinked._id,
          masterProductId: masterProduct._id,
          barcodes: [...(matchingUnlinked.barcodes || []), ...newBarcodes],
          isDeleted: false,
        });
        plannedUpdatedBarcodesCount += newBarcodes.length;
        continue;
      }
    }

    const nonConflictingBarcodes = masterBarcodes.filter(
      (barcode) => !existingBarcodeSet.has(barcode)
    );

    if (masterBarcodes.length > 0 && nonConflictingBarcodes.length === 0) {
      continue;
    }

    const now = new Date();
    bulkOps.push({
      insertOne: {
        document: {
          storeId: user._id,
          masterProductId: masterProduct._id,
          name: masterProduct.name,
          category: masterProduct.category,
          unit: masterProduct.unit,
          barcodes: nonConflictingBarcodes,
          costPricePiasters: 0,
          sellingPricePiasters: null,
          isDeleted: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
    opMeta.push({ type: 'insert' });

    for (const barcode of nonConflictingBarcodes) {
      existingBarcodeSet.add(barcode);
    }
    storeByMasterId.set(masterIdStr, {
      masterProductId: masterProduct._id,
      barcodes: nonConflictingBarcodes,
      isDeleted: false,
    });
    plannedAddedCount += 1;
  }

  let addedCount = plannedAddedCount;
  let updatedBarcodesCount = plannedUpdatedBarcodesCount;

  if (bulkOps.length > 0) {
    try {
      await StoreProduct.bulkWrite(bulkOps, { ordered: false });
    } catch (err) {
      const writeErrors = Array.isArray(err?.writeErrors) ? err.writeErrors : null;
      const allDuplicateKey = writeErrors
        ? writeErrors.length > 0 && writeErrors.every((we) => we?.code === 11000)
        : err?.code === 11000;

      if (!allDuplicateKey) {
        throw err;
      }

      if (writeErrors) {
        for (const we of writeErrors) {
          const meta = opMeta[we.index];
          if (!meta) continue;
          if (meta.type === 'insert') {
            addedCount = Math.max(0, addedCount - 1);
          } else if (meta.type === 'update' || meta.type === 'link') {
            updatedBarcodesCount = Math.max(0, updatedBarcodesCount - meta.barcodeCount);
          }
        }
      } else {
        addedCount = 0;
        updatedBarcodesCount = 0;
      }
    }
  }

  const latestCatalogVersion = Math.max(
    lastSyncedVersion,
    maxFetchedVersion,
    currentCatalogVersion
  );

  if (latestCatalogVersion !== user.lastSyncedCatalogVersion) {
    user.lastSyncedCatalogVersion = latestCatalogVersion;
    await user.save();
  }

  if (user.role === 'OWNER') {
    await notifyAdminsOnStoreSync({
      store: { _id: user._id, storeName: user.storeName },
      catalogVersion: latestCatalogVersion,
    });
  }

  const products = await StoreProduct.find({ storeId: user._id, isDeleted: false }).sort({
    name: 1,
    _id: 1,
  });

  return {
    products,
    summary: {
      addedCount,
      updatedBarcodesCount,
      catalogVersion: latestCatalogVersion,
      deactivatedMasterProductIds,
    },
  };
}

/**
 * Fetches active products in the authenticated user's store catalog with pagination
 * and optional incremental updatedAfter filtering.
 *
 * @param {string} userId
 * @param {{ search?: string, category?: string, page?: number, limit?: number, updatedAfter?: Date }} query
 */
export async function listStoreProducts(userId, query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 100;
  const filter = {
    storeId: userId,
    isDeleted: false,
  };

  if (query.category) {
    filter.category = query.category;
  }

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ name: regex }, { category: regex }, { barcodes: query.search }];
  }

  if (query.updatedAfter) {
    filter.updatedAt = { $gt: query.updatedAfter };
  }

  const [items, total] = await Promise.all([
    StoreProduct.find(filter)
      .sort({ name: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    StoreProduct.countDocuments(filter),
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
 * Creates a custom product in the authenticated user's store catalog.
 * For non-ADMIN accounts, any added barcode not already in MasterProduct is
 * automatically submitted to the Admin PendingReview queue.
 *
 * @param {string} userId
 * @param {{ name: string, category?: string, unit?: string, barcodes?: string[], costPricePiasters?: number, sellingPricePiasters?: number | null }} payload
 * @param {{ userRole?: string | null }} [options]
 */
export async function createStoreProduct(userId, payload, { userRole = null } = {}) {
  const barcodes = normalizeBarcodes(payload.barcodes);
  await assertNoStoreBarcodeConflict(userId, barcodes);

  const product = new StoreProduct({
    storeId: userId,
    masterProductId: null,
    name: payload.name,
    category: payload.category ?? 'عام',
    unit: payload.unit ?? 'قطعة',
    barcodes,
    costPricePiasters: payload.costPricePiasters ?? 0,
    sellingPricePiasters:
      payload.sellingPricePiasters === undefined ? null : payload.sellingPricePiasters,
    isDeleted: false,
  });

  await product.save();

  if (barcodes.length > 0 && userRole !== 'ADMIN') {
    const existingMasters = await MasterProduct.find({
      barcodes: { $in: barcodes },
    })
      .select('barcodes')
      .lean();

    const knownMasterBarcodes = new Set();
    for (const master of existingMasters) {
      for (const barcode of master.barcodes || []) {
        knownMasterBarcodes.add(barcode);
      }
    }

    const storeObjectId = new mongoose.Types.ObjectId(userId);
    for (const barcode of barcodes) {
      if (knownMasterBarcodes.has(barcode)) {
        continue;
      }

      await upsertPendingReview({
        barcode,
        suggestedName: product.name,
        unit: product.unit,
        category: product.category,
        storeObjectId,
      });
    }
  }

  return product;
}

/**
 * Updates a store product's details, prices, or appends on-the-fly barcodes.
 *
 * @param {string} userId
 * @param {string} productId
 * @param {{ name?: string, category?: string, unit?: string, costPricePiasters?: number, sellingPricePiasters?: number | null, addBarcodes?: string[] }} payload
 */
export async function updateStoreProduct(userId, productId, payload) {
  const product = await StoreProduct.findOne({
    _id: productId,
    storeId: userId,
    isDeleted: false,
  });

  if (!product) {
    throw new ApiError(404, 'Store product not found');
  }

  if (payload.addBarcodes !== undefined) {
    const incomingBarcodes = normalizeBarcodes(payload.addBarcodes);
    const existingSet = new Set(product.barcodes || []);
    const newBarcodes = incomingBarcodes.filter((barcode) => !existingSet.has(barcode));

    await assertNoStoreBarcodeConflict(userId, newBarcodes, product._id);

    if (newBarcodes.length > 0) {
      product.barcodes = [...(product.barcodes || []), ...newBarcodes];
    }
  }

  if (payload.name !== undefined) {
    product.name = payload.name;
  }
  if (payload.category !== undefined) {
    product.category = payload.category;
  }
  if (payload.unit !== undefined) {
    product.unit = payload.unit;
  }
  if (payload.costPricePiasters !== undefined) {
    product.costPricePiasters = payload.costPricePiasters;
  }
  if (payload.sellingPricePiasters !== undefined) {
    product.sellingPricePiasters = payload.sellingPricePiasters;
  }

  await product.save();
  return product;
}

/**
 * Soft-deletes a store product and clears its barcodes so they can be reused.
 *
 * @param {string} userId
 * @param {string} productId
 */
export async function deleteStoreProduct(userId, productId) {
  const product = await StoreProduct.findOne({
    _id: productId,
    storeId: userId,
    isDeleted: false,
  });

  if (!product) {
    throw new ApiError(404, 'Store product not found');
  }

  product.isDeleted = true;
  product.barcodes = [];
  await product.save();

  return product;
}
