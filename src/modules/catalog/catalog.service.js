import { ApiError } from '../../shared/utils/ApiError.js';
import { escapeRegex, normalizeBarcodes } from '../../shared/utils/product.js';
import { Counter } from './counter.model.js';
import { MasterProduct } from './masterProduct.model.js';

export const CATALOG_VERSION_COUNTER_ID = 'catalogVersion';

/**
 * Reads the current highest catalogVersion without mutating the counter.
 *
 * @returns {Promise<number>}
 */
export async function getCurrentCatalogVersion() {
  const counter = await Counter.findById(CATALOG_VERSION_COUNTER_ID).lean();
  if (counter && typeof counter.seq === 'number') {
    return counter.seq;
  }

  const latest = await MasterProduct.findOne()
    .sort({ catalogVersion: -1 })
    .select('catalogVersion')
    .lean();

  return latest?.catalogVersion || 0;
}

/**
 * Atomically reserves a contiguous block of `count` catalogVersion numbers using
 * the Counter collection. On first use, initializes `seq` above any existing
 * MasterProduct.catalogVersion so pre-existing Atlas data never collides.
 *
 * When `options.session` is provided, all reads/writes participate in that
 * transaction so the version bump commits (or aborts) atomically with the caller.
 *
 * @param {number} [count=1]
 * @param {{ session?: import('mongoose').ClientSession | null }} [options]
 * @returns {Promise<{ startVersion: number, endVersion: number }>}
 */
export async function reserveCatalogVersions(count = 1, { session = null } = {}) {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error('count must be a positive integer');
  }

  const sessionOpt = session ? { session } : {};

  let counter = await Counter.findOneAndUpdate(
    { _id: CATALOG_VERSION_COUNTER_ID },
    { $inc: { seq: count } },
    { new: true, ...sessionOpt }
  );

  if (!counter) {
    const latestQuery = MasterProduct.findOne()
      .sort({ catalogVersion: -1 })
      .select('catalogVersion');
    if (session) {
      latestQuery.session(session);
    }
    const latest = await latestQuery.lean();
    const baseline = latest?.catalogVersion || 0;

    try {
      await Counter.findOneAndUpdate(
        { _id: CATALOG_VERSION_COUNTER_ID },
        { $setOnInsert: { seq: baseline } },
        { upsert: true, new: true, ...sessionOpt }
      );
    } catch (err) {
      // Inside a transaction a failed write aborts it; let the caller's transaction retry.
      if (err?.code !== 11000 || session) {
        throw err;
      }
    }

    counter = await Counter.findOneAndUpdate(
      { _id: CATALOG_VERSION_COUNTER_ID },
      { $inc: { seq: count } },
      { upsert: true, new: true, ...sessionOpt }
    );
  }

  const endVersion = counter.seq;
  return {
    startVersion: endVersion - count + 1,
    endVersion,
  };
}

/**
 * Atomically allocates and returns the next incremental catalogVersion.
 *
 * @param {{ session?: import('mongoose').ClientSession | null }} [options]
 * @returns {Promise<number>}
 */
export async function getNextCatalogVersion(options = {}) {
  const { endVersion } = await reserveCatalogVersions(1, options);
  return endVersion;
}

/**
 * Ensures none of the supplied barcodes already exist on any other MasterProduct.
 *
 * @param {string[]} barcodes
 * @param {unknown} [excludeId]
 */
async function assertNoMasterBarcodeConflict(barcodes, excludeId = null) {
  if (barcodes.length === 0) {
    return;
  }

  const filter = { barcodes: { $in: barcodes } };
  if (excludeId) {
    filter._id = { $ne: excludeId };
  }

  const conflict = await MasterProduct.findOne(filter).select('_id name barcodes').lean();
  if (conflict) {
    throw new ApiError(409, 'One or more barcodes already exist in the master catalog');
  }
}

/**
 * Creates a new master product with global barcode uniqueness and incremented catalogVersion.
 *
 * @param {{ name: string, category?: string, unit?: string, barcodes?: string[] }} payload
 */
export async function createMasterProduct(payload) {
  const barcodes = normalizeBarcodes(payload.barcodes);
  await assertNoMasterBarcodeConflict(barcodes);

  const catalogVersion = await getNextCatalogVersion();
  const product = new MasterProduct({
    name: payload.name,
    category: payload.category ?? 'عام',
    unit: payload.unit ?? 'قطعة',
    barcodes,
    catalogVersion,
  });

  await product.save();
  return product;
}

/**
 * Updates master product metadata or appends non-conflicting barcodes, bumping catalogVersion.
 *
 * @param {string} id
 * @param {{ name?: string, category?: string, unit?: string, isActive?: boolean, addBarcodes?: string[] }} payload
 */
export async function updateMasterProduct(id, payload) {
  const product = await MasterProduct.findById(id);
  if (!product) {
    throw new ApiError(404, 'Master product not found');
  }

  if (payload.addBarcodes !== undefined) {
    const incomingBarcodes = normalizeBarcodes(payload.addBarcodes);
    const existingSet = new Set(product.barcodes || []);
    const newBarcodes = incomingBarcodes.filter((barcode) => !existingSet.has(barcode));

    await assertNoMasterBarcodeConflict(newBarcodes, product._id);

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
  if (payload.isActive !== undefined) {
    product.isActive = payload.isActive;
  }

  product.catalogVersion = await getNextCatalogVersion();
  await product.save();
  return product;
}

/**
 * Lists or searches active master products with pagination.
 *
 * @param {{ search?: string, category?: string, page?: number, limit?: number }} query
 */
export async function listMasterProducts(query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const filter = { isActive: true };

  if (query.category) {
    filter.category = query.category;
  }

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ name: regex }, { category: regex }, { barcodes: query.search }];
  }

  const [items, total] = await Promise.all([
    MasterProduct.find(filter)
      .sort({ catalogVersion: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    MasterProduct.countDocuments(filter),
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
