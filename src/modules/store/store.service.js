import { ApiError } from '../../shared/utils/ApiError.js';
import { escapeRegex, normalizeBarcodes } from '../../shared/utils/product.js';
import { User } from '../auth/user.model.js';
import { MasterProduct } from '../catalog/masterProduct.model.js';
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
 * Pulls incremental updates from MasterProduct into the authenticated user's store catalog
 * without overwriting merchant-customized names, categories, units, or prices.
 *
 * Soft-deleted store products linked to a masterProductId are skipped so deleted
 * catalog items never reappear on future syncs, while only active products occupy barcodes.
 *
 * @param {string} userId
 */
export async function syncMasterCatalog(userId) {
  const user = await User.findById(userId);
  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  const lastSyncedVersion = user.lastSyncedCatalogVersion || 0;

  const [masterProducts, latestMaster, storeProducts] = await Promise.all([
    MasterProduct.find({
      isActive: true,
      catalogVersion: { $gt: lastSyncedVersion },
    }).sort({ catalogVersion: 1, _id: 1 }),
    MasterProduct.findOne().sort({ catalogVersion: -1 }).select('catalogVersion').lean(),
    StoreProduct.find({ storeId: userId }),
  ]);

  const existingBarcodeSet = new Set();
  const storeByMasterId = new Map();

  for (const storeProduct of storeProducts) {
    if (!storeProduct.isDeleted) {
      for (const barcode of storeProduct.barcodes || []) {
        existingBarcodeSet.add(barcode);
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

  let addedCount = 0;
  let updatedBarcodesCount = 0;
  let maxFetchedVersion = lastSyncedVersion;

  for (const masterProduct of masterProducts) {
    if (masterProduct.catalogVersion > maxFetchedVersion) {
      maxFetchedVersion = masterProduct.catalogVersion;
    }

    const masterIdStr = masterProduct._id.toString();
    const masterBarcodes = normalizeBarcodes(masterProduct.barcodes);
    const linkedStoreProduct = storeByMasterId.get(masterIdStr);

    if (linkedStoreProduct) {
      if (linkedStoreProduct.isDeleted) {
        continue;
      }

      const newBarcodes = masterBarcodes.filter((barcode) => !existingBarcodeSet.has(barcode));
      if (newBarcodes.length > 0) {
        linkedStoreProduct.barcodes = [...(linkedStoreProduct.barcodes || []), ...newBarcodes];
        await linkedStoreProduct.save();

        for (const barcode of newBarcodes) {
          existingBarcodeSet.add(barcode);
        }
        updatedBarcodesCount += newBarcodes.length;
      }
      continue;
    }

    const nonConflictingBarcodes = masterBarcodes.filter(
      (barcode) => !existingBarcodeSet.has(barcode)
    );

    if (masterBarcodes.length > 0 && nonConflictingBarcodes.length === 0) {
      continue;
    }

    const created = new StoreProduct({
      storeId: userId,
      masterProductId: masterProduct._id,
      name: masterProduct.name,
      category: masterProduct.category,
      unit: masterProduct.unit,
      barcodes: nonConflictingBarcodes,
      costPricePiasters: 0,
      sellingPricePiasters: null,
      isDeleted: false,
    });

    await created.save();

    for (const barcode of nonConflictingBarcodes) {
      existingBarcodeSet.add(barcode);
    }
    storeByMasterId.set(masterIdStr, created);
    addedCount += 1;
  }

  const latestCatalogVersion = Math.max(
    lastSyncedVersion,
    maxFetchedVersion,
    latestMaster?.catalogVersion ?? 0
  );

  if (latestCatalogVersion !== user.lastSyncedCatalogVersion) {
    user.lastSyncedCatalogVersion = latestCatalogVersion;
    await user.save();
  }

  const products = await StoreProduct.find({ storeId: userId, isDeleted: false }).sort({
    name: 1,
    _id: 1,
  });

  return {
    products,
    summary: {
      addedCount,
      updatedBarcodesCount,
      catalogVersion: latestCatalogVersion,
    },
  };
}

/**
 * Fetches all active products in the authenticated user's store catalog.
 *
 * @param {string} userId
 * @param {{ search?: string, category?: string }} query
 */
export async function listStoreProducts(userId, query = {}) {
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

  return StoreProduct.find(filter).sort({ name: 1, _id: 1 });
}

/**
 * Creates a custom product in the authenticated user's store catalog.
 *
 * @param {string} userId
 * @param {{ name: string, category?: string, unit?: string, barcodes?: string[], costPricePiasters?: number, sellingPricePiasters?: number | null }} payload
 */
export async function createStoreProduct(userId, payload) {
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
