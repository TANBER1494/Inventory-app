import assert from 'node:assert/strict';
import { after, afterEach, describe, it, mock } from 'node:test';
import { getMessaging } from 'firebase-admin/messaging';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test_access_secret_1234567890_padded_32+';
process.env.JWT_ACCESS_EXPIRES_IN = '15m';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_1234567890_padded_32+';
process.env.JWT_REFRESH_EXPIRES_IN = '90d';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_test';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.ADMIN_EMAIL = 'admin@inventory.eg';

const { default: app } = await import('../src/app.js');
const { env } = await import('../src/config/env.js');
const { default: firebaseConfig } = await import('../src/config/firebase.js');
const { signAccessToken: signTestAccessToken } = await import('../src/shared/utils/jwt.js');
const { User } = await import('../src/modules/auth/user.model.js');
const { Counter } = await import('../src/modules/catalog/counter.model.js');
const { MasterProduct } = await import('../src/modules/catalog/masterProduct.model.js');
const { StoreProduct } = await import('../src/modules/store/storeProduct.model.js');
const { InventorySession } = await import('../src/modules/sessions/inventorySession.model.js');
const { PendingReview } = await import('../src/modules/admin/pendingReview.model.js');
const { Notification } = await import('../src/modules/notifications/notification.model.js');

/**
 * Evaluates a subset of MongoDB query operators used across services.
 */
function matchesFilter(record, filter = {}) {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      const anyMatch = condition.some((subFilter) => matchesFilter(record, subFilter));
      if (!anyMatch) return false;
      continue;
    }

    const value = record[key];

    if (
      condition &&
      typeof condition === 'object' &&
      !Array.isArray(condition) &&
      !(condition instanceof mongoose.Types.ObjectId) &&
      !(condition instanceof RegExp)
    ) {
      if ('$in' in condition) {
        const candidates = condition.$in.map(String);
        if (Array.isArray(value)) {
          if (!value.some((item) => candidates.includes(String(item)))) return false;
        } else if (!candidates.includes(String(value))) {
          return false;
        }
      }
      if ('$ne' in condition) {
        if (condition.$ne === null) {
          if (value === null || value === undefined) return false;
        } else if (String(value) === String(condition.$ne)) {
          return false;
        }
      }
      if ('$gt' in condition) {
        if (!(value > condition.$gt)) return false;
      }
      continue;
    }

    if (Array.isArray(value)) {
      if (!value.some((item) => String(item) === String(condition))) return false;
      continue;
    }

    if (value instanceof mongoose.Types.ObjectId || condition instanceof mongoose.Types.ObjectId) {
      if (String(value) !== String(condition)) return false;
      continue;
    }

    if (value !== condition) {
      return false;
    }
  }

  return true;
}

/**
 * Evaluates an expression used inside our PendingReview aggregation pipeline update.
 */
function evalPipelineExpr(expr, doc) {
  if (expr === null || typeof expr !== 'object' || Array.isArray(expr)) {
    if (typeof expr === 'string' && expr.startsWith('$')) {
      return doc[expr.slice(1)];
    }
    return expr;
  }

  if (expr instanceof mongoose.Types.ObjectId) {
    return expr;
  }

  if ('$ifNull' in expr) {
    const [first, fallback] = expr.$ifNull;
    const resolved = evalPipelineExpr(first, doc);
    return resolved !== undefined && resolved !== null
      ? resolved
      : evalPipelineExpr(fallback, doc);
  }

  if ('$setUnion' in expr) {
    const combined = [];
    const seen = new Set();
    for (const part of expr.$setUnion) {
      const arr = Array.isArray(part)
        ? part.map((item) => evalPipelineExpr(item, doc))
        : evalPipelineExpr(part, doc);
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        const key = item instanceof mongoose.Types.ObjectId ? `oid:${item.toString()}` : String(item);
        if (!seen.has(key)) {
          seen.add(key);
          combined.push(item);
        }
      }
    }
    return combined;
  }

  if ('$size' in expr) {
    const arr = evalPipelineExpr(expr.$size, doc);
    return Array.isArray(arr) ? arr.length : 0;
  }

  return expr;
}

/**
 * Builds a chainable Mongoose-like query wrapper over an array of documents.
 */
function createQueryChain(recordsProvider, { single = false, toPlain = (d) => d, resolvePopulate = null } = {}) {
  let sortSpec = null;
  let skipCount = 0;
  let limitCount = null;
  let selectedFields = null;
  let populateCalls = [];

  const applySelect = (item) => {
    if (!selectedFields || !item) return item;
    if (typeof selectedFields === 'string' && selectedFields.startsWith('-')) {
      const excluded = selectedFields
        .split(/\s+/)
        .filter((f) => f.startsWith('-'))
        .map((f) => f.slice(1));
      const plain = item.toObject ? item.toObject() : { ...item };
      for (const field of excluded) {
        delete plain[field];
      }
      return plain;
    }
    return item;
  };

  const execute = async () => {
    let items = await recordsProvider();

    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      items = [...items].sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = a[field];
          const bv = b[field];
          if (av === bv) continue;
          if (av === undefined || av === null) return dir;
          if (bv === undefined || bv === null) return -dir;
          if (av < bv) return -dir;
          if (av > bv) return dir;
        }
        return 0;
      });
    }

    if (skipCount > 0) {
      items = items.slice(skipCount);
    }

    if (limitCount !== null) {
      items = items.slice(0, limitCount);
    }

    if (selectedFields) {
      items = items.map(applySelect);
    }

    if (populateCalls.length > 0 && typeof resolvePopulate === 'function') {
      items = items.map((item) => resolvePopulate(item, populateCalls));
    }

    return single ? (items[0] ?? null) : items;
  };

  const chain = {
    sort(spec) {
      sortSpec = spec;
      return chain;
    },
    skip(n) {
      skipCount = n;
      return chain;
    },
    limit(n) {
      limitCount = n;
      return chain;
    },
    select(fields) {
      selectedFields = fields;
      return chain;
    },
    populate(path, select) {
      populateCalls.push({ path, select });
      return chain;
    },
    session() {
      return chain;
    },
    lean() {
      return {
        ...chain,
        then(onFulfilled, onRejected) {
          return execute()
            .then((res) => (Array.isArray(res) ? res.map(toPlain) : res ? toPlain(res) : null))
            .then(onFulfilled, onRejected);
        },
      };
    },
    then(onFulfilled, onRejected) {
      return execute().then(onFulfilled, onRejected);
    },
  };

  return chain;
}

/**
 * Creates an in-memory transactional database mocking User, MasterProduct, StoreProduct,
 * InventorySession, PendingReview, and mongoose.startSession().
 */
function createInMemoryDatabase() {
  let users = new Map();
  let counters = new Map();
  let masterProducts = new Map();
  let storeProducts = new Map();
  let inventorySessions = new Map();
  let pendingReviews = new Map();
  let notifications = new Map();

  // Never depend on real Firebase credentials in .env during unit tests.
  mock.method(firebaseConfig, 'isFirebaseConfigured', () => false);
  mock.method(firebaseConfig, 'getFirebaseMessaging', () => null);

  let simulateNextPendingReviewDuplicateError = false;
  let persistentPendingReviewDuplicateError = false;
  let simulateNextPendingReviewSaveError = false;
  let simulateNextSessionRaceError = null;
  let transactionAttempts = 0;

  function cloneValue(val) {
    if (val === null || typeof val !== 'object') return val;
    if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
    if (val instanceof Date) return new Date(val.getTime());
    if (Array.isArray(val)) return val.map(cloneValue);
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneValue(v);
    }
    return out;
  }

  function cloneMap(map) {
    const copy = new Map();
    for (const [k, v] of map.entries()) {
      copy.set(k, cloneValue(v));
    }
    return copy;
  }

  function restoreMap(target, snapshot) {
    target.clear();
    for (const [k, v] of snapshot.entries()) {
      target.set(k, v);
    }
  }

  function wrapUser(raw) {
    if (!raw) return null;
    const doc = new User(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveUser() {
      users.set(doc._id.toString(), {
        ...raw,
        ...doc.toObject(),
        _id: doc._id,
      });
      return doc;
    };
    return doc;
  }

  function wrapMasterProduct(raw) {
    if (!raw) return null;
    const doc = new MasterProduct(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveMaster() {
      await doc.validate();
      const idStr = doc._id.toString();
      const barcodes = doc.barcodes || [];
      if (barcodes.length > 0) {
        for (const [otherId, other] of masterProducts.entries()) {
          if (otherId !== idStr && other.barcodes.some((bc) => barcodes.includes(bc))) {
            const err = new Error('Duplicate master barcode');
            err.code = 11000;
            err.keyValue = { barcodes };
            throw err;
          }
        }
      }
      masterProducts.set(idStr, {
        _id: doc._id,
        name: doc.name,
        category: doc.category,
        unit: doc.unit,
        barcodes: [...barcodes],
        catalogVersion: doc.catalogVersion,
        isActive: doc.isActive,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      });
      return doc;
    };
    return doc;
  }

  function wrapStoreProduct(raw) {
    if (!raw) return null;
    const doc = new StoreProduct(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveStore() {
      await doc.validate();
      const idStr = doc._id.toString();
      const barcodes = doc.barcodes || [];
      if (barcodes.length > 0 && doc.isDeleted === false) {
        for (const [otherId, other] of storeProducts.entries()) {
          if (
            otherId !== idStr &&
            other.isDeleted === false &&
            String(other.storeId) === String(doc.storeId) &&
            other.barcodes.some((bc) => barcodes.includes(bc))
          ) {
            const err = new Error('Duplicate store barcode');
            err.code = 11000;
            err.keyValue = { storeId: doc.storeId, barcodes };
            throw err;
          }
        }
      }
      storeProducts.set(idStr, {
        _id: doc._id,
        storeId: doc.storeId,
        masterProductId: doc.masterProductId,
        name: doc.name,
        category: doc.category,
        unit: doc.unit,
        barcodes: [...barcodes],
        costPricePiasters: doc.costPricePiasters,
        sellingPricePiasters: doc.sellingPricePiasters,
        isDeleted: doc.isDeleted,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      });
      return doc;
    };
    return doc;
  }

  function wrapInventorySession(raw) {
    if (!raw) return null;
    const doc = new InventorySession(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveSession() {
      await doc.validate();
      const idStr = doc._id.toString();

      if (simulateNextSessionRaceError) {
        const racePayload = simulateNextSessionRaceError;
        simulateNextSessionRaceError = null;
        const err = new Error('E11000 duplicate key error collection: sessionUuid');
        err.code = 11000;
        err.keyValue = { sessionUuid: doc.sessionUuid };
        err._externalWinningSession = racePayload;
        throw err;
      }

      for (const [otherId, other] of inventorySessions.entries()) {
        if (otherId !== idStr && other.sessionUuid === doc.sessionUuid) {
          const err = new Error('E11000 duplicate key error collection: sessionUuid');
          err.code = 11000;
          err.keyValue = { sessionUuid: doc.sessionUuid };
          throw err;
        }
      }

      inventorySessions.set(idStr, {
        _id: doc._id,
        sessionUuid: doc.sessionUuid,
        storeId: doc.storeId,
        name: doc.name,
        status: doc.status,
        startedAt: doc.startedAt,
        completedAt: doc.completedAt,
        items: doc.items.map((item) => (item.toObject ? item.toObject() : { ...item })),
        totalItemsCount: doc.totalItemsCount,
        totalCostPiasters: doc.totalCostPiasters,
        totalExpectedProfitPiasters: doc.totalExpectedProfitPiasters,
        cashInDrawerPiasters: doc.cashInDrawerPiasters,
        receivablesPiasters: doc.receivablesPiasters,
        payablesPiasters: doc.payablesPiasters,
        openingCapitalPiasters: doc.openingCapitalPiasters,
        netCurrentCapitalPiasters: doc.netCurrentCapitalPiasters,
        netProfitOrLossPiasters: doc.netProfitOrLossPiasters,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      });
      return doc;
    };
    return doc;
  }

  function wrapPendingReview(raw) {
    if (!raw) return null;
    const doc = new PendingReview(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveReview() {
      await doc.validate();
      if (simulateNextPendingReviewSaveError) {
        simulateNextPendingReviewSaveError = false;
        throw new Error('Simulated PendingReview save failure');
      }
      const idStr = doc._id.toString();
      if (doc.status === 'PENDING') {
        for (const [otherId, other] of pendingReviews.entries()) {
          if (otherId !== idStr && other.status === 'PENDING' && other.barcode === doc.barcode) {
            const err = new Error('Duplicate PENDING review barcode');
            err.code = 11000;
            err.keyValue = { barcode: doc.barcode };
            throw err;
          }
        }
      }
      pendingReviews.set(idStr, {
        _id: doc._id,
        barcode: doc.barcode,
        suggestedNames: [...(doc.suggestedNames || [])],
        unit: doc.unit,
        category: doc.category,
        submittedByStores: [...(doc.submittedByStores || [])],
        submissionCount: doc.submissionCount,
        status: doc.status,
        resolvedMasterProductId: doc.resolvedMasterProductId,
        reviewedBy: doc.reviewedBy ?? null,
        reviewedAt: doc.reviewedAt ?? null,
        rejectionReason: doc.rejectionReason ?? null,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      });
      return doc;
    };
    return doc;
  }

  mock.method(mongoose, 'startSession', async () => {
    let snapshots = null;
    transactionAttempts += 1;
    return {
      async withTransaction(fn) {
        snapshots = {
          users: cloneMap(users),
          counters: cloneMap(counters),
          masterProducts: cloneMap(masterProducts),
          storeProducts: cloneMap(storeProducts),
          inventorySessions: cloneMap(inventorySessions),
          pendingReviews: cloneMap(pendingReviews),
        };
        try {
          await fn();
        } catch (err) {
          // Restore in place so references exposed to tests stay valid after rollback.
          restoreMap(users, snapshots.users);
          restoreMap(counters, snapshots.counters);
          restoreMap(masterProducts, snapshots.masterProducts);
          restoreMap(storeProducts, snapshots.storeProducts);
          restoreMap(inventorySessions, snapshots.inventorySessions);
          restoreMap(pendingReviews, snapshots.pendingReviews);
          if (err?._externalWinningSession) {
            const winning = err._externalWinningSession;
            inventorySessions.set(winning._id.toString(), winning);
          }
          throw err;
        }
      },
      async endSession() {},
    };
  });

  // User mocks
  mock.method(User, 'findById', (id) =>
    createQueryChain(async () => {
      const rec = users.get(id?.toString());
      return rec ? [wrapUser(rec)] : [];
    }, { single: true })
  );
  mock.method(User, 'find', (filter = {}) =>
    createQueryChain(async () =>
      [...users.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapUser)
    )
  );

  // Counter mocks
  mock.method(Counter, 'findById', (id) =>
    createQueryChain(async () => {
      const rec = counters.get(String(id));
      return rec ? [{ ...rec }] : [];
    }, { single: true })
  );

  mock.method(Counter, 'findOneAndUpdate', async (filter = {}, update = {}, options = {}) => {
    const id = String(filter._id);
    let rec = counters.get(id);

    if (!rec) {
      if (!options.upsert) {
        return null;
      }
      rec = {
        _id: id,
        seq: update?.$setOnInsert?.seq ?? 0,
      };
      if (update?.$inc?.seq) {
        rec.seq += update.$inc.seq;
      }
      counters.set(id, rec);
      return { ...rec };
    }

    if (update?.$inc?.seq) {
      rec.seq += update.$inc.seq;
      counters.set(id, rec);
    }

    return { ...rec };
  });

  // MasterProduct mocks
  mock.method(MasterProduct, 'find', (filter = {}) =>
    createQueryChain(async () =>
      [...masterProducts.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapMasterProduct)
    )
  );
  mock.method(MasterProduct, 'findOne', (filter = {}) =>
    createQueryChain(async () =>
      [...masterProducts.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapMasterProduct),
      { single: true }
    )
  );
  mock.method(MasterProduct, 'findById', (id) =>
    createQueryChain(async () => {
      const rec = masterProducts.get(id?.toString());
      return rec ? [wrapMasterProduct(rec)] : [];
    }, { single: true })
  );
  mock.method(MasterProduct.prototype, 'save', async function saveNewMaster() {
    return wrapMasterProduct({
      _id: this._id,
      name: this.name,
      category: this.category,
      unit: this.unit,
      barcodes: [...(this.barcodes || [])],
      catalogVersion: this.catalogVersion,
      isActive: this.isActive,
      createdAt: new Date(),
    }).save();
  });

  // StoreProduct mocks
  mock.method(StoreProduct, 'find', (filter = {}) =>
    createQueryChain(async () =>
      [...storeProducts.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapStoreProduct)
    )
  );
  mock.method(StoreProduct, 'findOne', (filter = {}) =>
    createQueryChain(async () =>
      [...storeProducts.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapStoreProduct),
      { single: true }
    )
  );
  mock.method(StoreProduct.prototype, 'save', async function saveNewStore() {
    return wrapStoreProduct({
      _id: this._id,
      storeId: this.storeId,
      masterProductId: this.masterProductId,
      name: this.name,
      category: this.category,
      unit: this.unit,
      barcodes: [...(this.barcodes || [])],
      costPricePiasters: this.costPricePiasters,
      sellingPricePiasters: this.sellingPricePiasters,
      isDeleted: this.isDeleted,
      createdAt: new Date(),
    }).save();
  });

  // InventorySession mocks
  mock.method(InventorySession, 'findOne', (filter = {}) =>
    createQueryChain(async () =>
      [...inventorySessions.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapInventorySession),
      { single: true }
    )
  );
  mock.method(InventorySession, 'find', (filter = {}) =>
    createQueryChain(async () =>
      [...inventorySessions.values()]
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapInventorySession)
    )
  );
  mock.method(InventorySession, 'countDocuments', async (filter = {}) => {
    return [...inventorySessions.values()].filter((rec) => matchesFilter(rec, filter)).length;
  });
  mock.method(InventorySession.prototype, 'save', async function saveNewSession() {
    return wrapInventorySession({
      _id: this._id,
      sessionUuid: this.sessionUuid,
      storeId: this.storeId,
      name: this.name,
      status: this.status,
      startedAt: this.startedAt,
      completedAt: this.completedAt,
      items: this.items,
      totalItemsCount: this.totalItemsCount,
      totalCostPiasters: this.totalCostPiasters,
      totalExpectedProfitPiasters: this.totalExpectedProfitPiasters,
      cashInDrawerPiasters: this.cashInDrawerPiasters,
      receivablesPiasters: this.receivablesPiasters,
      payablesPiasters: this.payablesPiasters,
      openingCapitalPiasters: this.openingCapitalPiasters,
      netCurrentCapitalPiasters: this.netCurrentCapitalPiasters,
      netProfitOrLossPiasters: this.netProfitOrLossPiasters,
      createdAt: new Date(),
    }).save();
  });

  // PendingReview mocks
  mock.method(PendingReview, 'find', (filter = {}) =>
    createQueryChain(
      async () =>
        [...pendingReviews.values()]
          .filter((rec) => matchesFilter(rec, filter))
          .map(wrapPendingReview),
      {
        resolvePopulate(doc, populateCalls) {
          for (const { path } of populateCalls) {
            if (path === 'submittedByStores' && Array.isArray(doc.submittedByStores)) {
              const plain = doc.toObject ? doc.toObject() : { ...doc };
              plain.submittedByStores = plain.submittedByStores.map((id) => {
                const u = users.get(String(id));
                if (!u) return id;
                return {
                  _id: u._id,
                  storeName: u.storeName,
                  ...(u.name !== undefined ? { name: u.name } : {}),
                  phone: u.phone,
                  email: u.email,
                };
              });
              return plain;
            }
          }
          return doc;
        },
      }
    )
  );

  // Notification mocks
  mock.method(Notification.prototype, 'save', async function saveNotification() {
    await this.validate();
    const idStr = this._id.toString();
    const stored = {
      _id: this._id,
      title: this.title,
      body: this.body,
      type: this.type,
      catalogVersion: this.catalogVersion,
      actionUrl: this.actionUrl,
      targetScope: this.targetScope,
      targetStoreId: this.targetStoreId,
      readByStores: [...(this.readByStores || [])],
      createdBy: this.createdBy,
      createdAt: this.createdAt || new Date(),
      updatedAt: new Date(),
    };
    notifications.set(idStr, stored);
    return this;
  });
  mock.method(PendingReview, 'findById', (id) =>
    createQueryChain(async () => {
      const rec = pendingReviews.get(id?.toString());
      return rec ? [wrapPendingReview(rec)] : [];
    }, { single: true })
  );
  mock.method(PendingReview, 'countDocuments', async (filter = {}) => {
    return [...pendingReviews.values()].filter((rec) => matchesFilter(rec, filter)).length;
  });
  mock.method(PendingReview, 'findOneAndUpdate', async (filter, update, options = {}) => {
    if (simulateNextPendingReviewDuplicateError || persistentPendingReviewDuplicateError) {
      simulateNextPendingReviewDuplicateError = false;
      const err = new Error('E11000 duplicate key error on PendingReview barcode');
      err.code = 11000;
      err.keyValue = { barcode: filter.barcode };
      throw err;
    }

    assert.equal(options.updatePipeline, true, 'Expected updatePipeline: true on PendingReview upsert');
    assert.ok(Array.isArray(update), 'Expected aggregation pipeline array on PendingReview upsert');

    let match = [...pendingReviews.values()].find((rec) => matchesFilter(rec, filter));
    if (!match) {
      if (!options.upsert) return null;
      match = {
        _id: new mongoose.Types.ObjectId(),
        createdAt: new Date(),
      };
    }

    let working = { ...match };
    for (const stage of update) {
      if (stage.$set) {
        for (const [k, expr] of Object.entries(stage.$set)) {
          working[k] = evalPipelineExpr(expr, working);
        }
      }
    }
    working.updatedAt = new Date();

    const wrapped = wrapPendingReview(working);
    await wrapped.save();
    return wrapped;
  });

  return {
    users,
    masterProducts,
    storeProducts,
    inventorySessions,
    pendingReviews,
    seedUser(overrides = {}) {
      const _id = overrides._id || new mongoose.Types.ObjectId();
      const record = {
        _id,
        googleId: overrides.googleId || `gid-${_id.toString()}`,
        email: overrides.email || `store-${_id.toString()}@example.com`,
        storeName: overrides.storeName || 'متجر النور',
        role: overrides.role || 'STORE',
        refreshTokenHash: null,
        lastSyncedCatalogVersion: overrides.lastSyncedCatalogVersion ?? 0,
        isActive: overrides.isActive ?? true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      users.set(_id.toString(), record);
      return record;
    },
    seedMasterProduct(overrides = {}) {
      const _id = overrides._id || new mongoose.Types.ObjectId();
      const record = {
        _id,
        name: overrides.name || 'لبن جهينة 1 لتر',
        category: overrides.category || 'ألبان',
        unit: overrides.unit || 'علبة',
        barcodes: overrides.barcodes || [],
        catalogVersion: overrides.catalogVersion ?? 1,
        isActive: overrides.isActive ?? true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      masterProducts.set(_id.toString(), record);
      return record;
    },
    seedStoreProduct(overrides = {}) {
      const _id = overrides._id || new mongoose.Types.ObjectId();
      const record = {
        _id,
        storeId: overrides.storeId,
        masterProductId: overrides.masterProductId ?? null,
        name: overrides.name || 'منتج محلي',
        category: overrides.category || 'عام',
        unit: overrides.unit || 'قطعة',
        barcodes: overrides.barcodes || [],
        costPricePiasters: overrides.costPricePiasters ?? 1000,
        sellingPricePiasters: overrides.sellingPricePiasters ?? null,
        isDeleted: overrides.isDeleted ?? false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      storeProducts.set(_id.toString(), record);
      return record;
    },
    triggerNextPendingReviewDuplicateError() {
      simulateNextPendingReviewDuplicateError = true;
    },
    setPersistentPendingReviewDuplicateError(enabled) {
      persistentPendingReviewDuplicateError = enabled;
    },
    triggerNextPendingReviewSaveError() {
      simulateNextPendingReviewSaveError = true;
    },
    get transactionAttempts() {
      return transactionAttempts;
    },
    counters,
    triggerNextSessionRaceError(winningSession) {
      simulateNextSessionRaceError = winningSession;
    },
  };
}

function signAccessToken(user) {
  return signTestAccessToken({ sub: user._id.toString(), role: user.role });
}

async function startTestServer() {
  const httpServer = app.listen(0);
  await new Promise((resolve) => httpServer.once('listening', resolve));
  const { port } = httpServer.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(resolve);
      }),
  };
}

describe('Sessions & Admin Modules', () => {
  let server;
  let db;

  afterEach(async () => {
    mock.restoreAll();
    if (server) {
      await server.close();
      server = null;
    }
  });

  after(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it('finalizes session atomically with exact integer piaster math, catalogUpdates, and supports 5MB payloads', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const store = db.seedUser({ role: 'STORE', storeName: 'سوبر ماركت الأمل' });
    const masterProd = db.seedMasterProduct({
      name: 'جبنة عبور لاند',
      barcodes: ['622100000001'],
      catalogVersion: 1,
    });

    const existingStoreProd = db.seedStoreProduct({
      storeId: store._id,
      masterProductId: masterProd._id,
      name: 'جبنة عبور لاند',
      unit: 'كيلو',
      barcodes: ['622100000001'],
      costPricePiasters: 8000,
      sellingPricePiasters: 10000,
    });

    const token = signAccessToken(store);

    // 1. Verify large payload > 1MB (4,500 items, names capped at 120 chars) succeeds without 413 Payload Too Large
    const bulkExtraItems = Array.from({ length: 4500 }, (_, idx) => ({
      storeProductId: existingStoreProd._id.toString(),
      name: `صنف جرد رقم ${idx} - ${'أ'.repeat(90)}`,
      category: 'ألبان',
      unit: 'قطعة',
      barcodes: ['622100000001'],
      quantity: 1,
      costPricePiasters: 100,
      sellingPricePiasters: 150,
    }));

    const largePayload = {
      sessionUuid: '550e8400-e29b-41d4-a716-446655440000',
      name: 'جرد كبير',
      startedAt: '2026-11-26T09:00:00.000Z',
      items: bulkExtraItems,
    };

    const largePayloadBytes = Buffer.byteLength(JSON.stringify(largePayload), 'utf8');
    assert.ok(largePayloadBytes > 1024 * 1024, `Expected >1MB payload, got ${largePayloadBytes}`);

    const largeRes = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(largePayload),
    });
    assert.equal(largeRes.status, 201);

    // 2. Verify fractional quantity (0.250 kg) * integer piasters, priceUpdates, newProducts, linkedBarcodes
    const finalizePayload = {
      sessionUuid: '550e8400-e29b-41d4-a716-446655440001',
      name: 'جرد شهر نوفمبر 2026',
      startedAt: '2026-11-26T10:00:00.000Z',
      items: [
        {
          storeProductId: existingStoreProd._id.toString(),
          name: 'جبنة عبور لاند',
          category: 'ألبان',
          unit: 'كيلو',
          barcodes: ['622100000001', '622100000099'],
          quantity: 0.25,
          costPricePiasters: 1050, // 0.250 * 1050 = 262.5 -> Math.round = 263
          sellingPricePiasters: 1450, // profit: 0.250 * 400 = 100
        },
        {
          tempId: 'tmp-new-1',
          name: 'شوكولاتة محلية',
          category: 'حلويات',
          unit: 'قطعة',
          barcodes: ['622999999001'],
          quantity: 3,
          costPricePiasters: 500, // 3 * 500 = 1500
          sellingPricePiasters: 700, // profit: 3 * 200 = 600
        },
      ],
      catalogUpdates: {
        priceUpdates: [
          {
            storeProductId: existingStoreProd._id.toString(),
            costPricePiasters: 1050,
            sellingPricePiasters: 1450,
          },
        ],
        newProducts: [
          {
            tempId: 'tmp-new-1',
            name: 'شوكولاتة محلية',
            category: 'حلويات',
            unit: 'قطعة',
            barcodes: ['622999999001'],
            costPricePiasters: 500,
            sellingPricePiasters: 700,
          },
        ],
        linkedBarcodes: [
          {
            storeProductId: existingStoreProd._id.toString(),
            barcodes: ['622100000099'],
          },
        ],
      },
    };

    const res = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(finalizePayload),
    });

    const body = await res.json();
    assert.equal(res.status, 201);
    assert.equal(body.success, true);
    assert.equal(body.data.totalItemsCount, 2);
    assert.equal(body.data.items[0].lineTotalCostPiasters, 263);
    assert.equal(body.data.items[1].lineTotalCostPiasters, 1500);
    assert.equal(body.data.totalCostPiasters, 1763);
    assert.equal(body.data.totalExpectedProfitPiasters, 700);

    // Verify StoreProduct updates persisted
    const updatedExisting = db.storeProducts.get(existingStoreProd._id.toString());
    assert.equal(updatedExisting.costPricePiasters, 1050);
    assert.equal(updatedExisting.sellingPricePiasters, 1450);
    assert.deepEqual(updatedExisting.barcodes, ['622100000001', '622100000099']);

    // Both the newly created barcode and newly linked unknown barcode (not in MasterProduct)
    // should create PENDING reviews, while the existing master barcode should NOT.
    const pendingBarcodes = [...db.pendingReviews.values()].map((r) => r.barcode).sort();
    assert.deepEqual(pendingBarcodes, ['622100000099', '622999999001']);

    await server.close();
    server = null;
  });

  it('enforces strict sessionUuid idempotency on replay and handles concurrent 11000 race gracefully', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const store = db.seedUser({ role: 'STORE' });
    const prod = db.seedStoreProduct({
      storeId: store._id,
      name: 'زيت ذرة',
      costPricePiasters: 5000,
    });
    const token = signAccessToken(store);

    const payload = {
      sessionUuid: 'idempotent-uuid-123',
      name: 'جرد أول',
      startedAt: '2026-11-26T11:00:00.000Z',
      items: [
        {
          storeProductId: prod._id.toString(),
          name: 'زيت ذرة',
          quantity: 2,
          costPricePiasters: 5500,
          sellingPricePiasters: 6500,
        },
      ],
      catalogUpdates: {
        priceUpdates: [{ storeProductId: prod._id.toString(), costPricePiasters: 5500 }],
      },
    };

    const first = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    assert.equal(first.status, 201);

    // Mutate price in DB externally to prove replay does NOT re-apply catalogUpdates
    db.storeProducts.get(prod._id.toString()).costPricePiasters = 9999;

    const replay = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    const replayBody = await replay.json();
    assert.equal(replay.status, 200);
    assert.equal(replayBody.data.sessionUuid, 'idempotent-uuid-123');
    assert.equal(db.storeProducts.get(prod._id.toString()).costPricePiasters, 9999);
    assert.equal(db.inventorySessions.size, 1);

    // Simulate concurrent race condition where second request passes initial check
    // and hits E11000 during save()
    const raceUuid = 'race-uuid-999';
    const winningId = new mongoose.Types.ObjectId();
    db.triggerNextSessionRaceError({
      _id: winningId,
      sessionUuid: raceUuid,
      storeId: store._id,
      name: 'جرد متزامن',
      status: 'COMPLETED',
      startedAt: new Date(),
      completedAt: new Date(),
      items: [
        {
          storeProductId: prod._id,
          name: 'زيت ذرة',
          category: 'عام',
          unit: 'قطعة',
          barcodes: [],
          quantity: 1,
          costPricePiasters: 5500,
          sellingPricePiasters: 6500,
          lineTotalCostPiasters: 5500,
        },
      ],
      totalItemsCount: 1,
      totalCostPiasters: 5500,
      totalExpectedProfitPiasters: 1000,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const raceRes = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ...payload,
        sessionUuid: raceUuid,
        catalogUpdates: { priceUpdates: [] },
      }),
    });
    const raceBody = await raceRes.json();
    assert.equal(raceRes.status, 200);
    assert.equal(raceBody.data._id, winningId.toString());

    await server.close();
    server = null;
  });

  it('deduplicates PendingReview across stores, computes exact unique submissionCount, and retries on 11000', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const storeA = db.seedUser({ role: 'STORE', storeName: 'متجر أ' });
    const storeB = db.seedUser({ role: 'STORE', storeName: 'متجر ب' });
    const tokenA = signAccessToken(storeA);
    const tokenB = signAccessToken(storeB);

    const sharedBarcode = '622555555555';

    // Store A submits twice (two different sessions) -> submissionCount must remain 1!
    const storeAProd1 = db.seedStoreProduct({ storeId: storeA._id, name: 'بسكويت ماري' });
    const storeAProd2 = db.seedStoreProduct({ storeId: storeA._id, name: 'بسكويت ماري أ' });

    const resA1 = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        sessionUuid: 's-a-1',
        name: 'جرد s-a-1',
        startedAt: '2026-11-26T12:00:00.000Z',
        items: [
          {
            storeProductId: storeAProd1._id.toString(),
            name: 'بسكويت ماري',
            unit: 'علبة',
            barcodes: [sharedBarcode],
            quantity: 5,
            costPricePiasters: 1000,
          },
        ],
        catalogUpdates: {
          linkedBarcodes: [
            {
              storeProductId: storeAProd1._id.toString(),
              barcodes: [sharedBarcode],
            },
          ],
        },
      }),
    });
    assert.equal(resA1.status, 201);

    // Soft-delete prod1 so Store A can submit sharedBarcode again on prod2 in a second session
    db.storeProducts.get(storeAProd1._id.toString()).isDeleted = true;

    const resA2 = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        sessionUuid: 's-a-2',
        name: 'جرد s-a-2',
        startedAt: '2026-11-26T12:10:00.000Z',
        items: [
          {
            storeProductId: storeAProd2._id.toString(),
            name: 'بسكويت ماري',
            unit: 'علبة',
            barcodes: [sharedBarcode],
            quantity: 2,
            costPricePiasters: 1000,
          },
        ],
        catalogUpdates: {
          linkedBarcodes: [
            {
              storeProductId: storeAProd2._id.toString(),
              barcodes: [sharedBarcode],
            },
          ],
        },
      }),
    });
    assert.equal(resA2.status, 201);
    assert.equal([...db.pendingReviews.values()][0].submissionCount, 1);

    // Simulate concurrent 11000 on PendingReview upsert when Store B submits the same barcode.
    // The whole transaction must be rolled back and retried (not just the upsert).
    db.triggerNextPendingReviewDuplicateError();
    const attemptsBeforeB = db.transactionAttempts;

    const resB = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({
        sessionUuid: 's-b-1',
        name: 'جرد ب',
        startedAt: '2026-11-26T12:30:00.000Z',
        items: [
          {
            tempId: 'new-b',
            name: 'بسكويت ماري السادة',
            unit: 'علبة',
            barcodes: [sharedBarcode],
            quantity: 4,
            costPricePiasters: 1000,
          },
        ],
        catalogUpdates: {
          newProducts: [
            {
              tempId: 'new-b',
              name: 'بسكويت ماري السادة',
              unit: 'علبة',
              barcodes: [sharedBarcode],
              costPricePiasters: 1000,
            },
          ],
        },
      }),
    });
    assert.equal(resB.status, 201);
    assert.equal(db.transactionAttempts - attemptsBeforeB, 2, 'Expected one whole-transaction retry');
    const storeBProducts = [...db.storeProducts.values()].filter(
      (p) => String(p.storeId) === String(storeB._id)
    );
    assert.equal(storeBProducts.length, 1, 'Rolled-back attempt must not leave duplicate products');
    assert.equal([...db.inventorySessions.values()].filter((s) => s.sessionUuid === 's-b-1').length, 1);
    assert.equal(db.pendingReviews.size, 1);
    const [review] = [...db.pendingReviews.values()];
    assert.equal(review.barcode, sharedBarcode);
    assert.equal(review.submissionCount, 2);
    assert.equal(review.submittedByStores.length, 2);
    assert.deepEqual(
      review.suggestedNames.sort(),
      ['بسكويت ماري', 'بسكويت ماري أ', 'بسكويت ماري السادة'].sort()
    );

    // Store A submits the same barcode again via a new product (after soft-deleting active prod2) -> count stays 2
    db.storeProducts.get(storeAProd2._id.toString()).isDeleted = true;
    const resA4 = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({
        sessionUuid: 's-a-4',
        name: 'جرد 4',
        startedAt: '2026-11-26T12:40:00.000Z',
        items: [
          {
            tempId: 'new-a4',
            name: 'بسكويت ماري',
            unit: 'علبة',
            barcodes: [sharedBarcode],
            quantity: 1,
            costPricePiasters: 1000,
          },
        ],
        catalogUpdates: {
          newProducts: [
            {
              tempId: 'new-a4',
              name: 'بسكويت ماري',
              unit: 'علبة',
              barcodes: [sharedBarcode],
              costPricePiasters: 1000,
            },
          ],
        },
      }),
    });
    assert.equal(resA4.status, 201);
    assert.equal([...db.pendingReviews.values()][0].submissionCount, 2);

    await server.close();
    server = null;
  });

  it('lists store sessions without heavy items array and retrieves single owned session', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const store1 = db.seedUser({ role: 'STORE' });
    const store2 = db.seedUser({ role: 'STORE' });
    const prod = db.seedStoreProduct({ storeId: store1._id, costPricePiasters: 500 });

    const token1 = signAccessToken(store1);
    const token2 = signAccessToken(store2);

    const createRes = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({
        sessionUuid: 'list-test-uuid',
        name: 'جرد القائمة',
        startedAt: '2026-11-26T13:00:00.000Z',
        items: [
          {
            storeProductId: prod._id.toString(),
            name: 'منتج',
            quantity: 2,
            costPricePiasters: 500,
          },
        ],
      }),
    });
    const created = await createRes.json();
    const sessionId = created.data._id;

    const listRes = await fetch(`${server.baseUrl}/api/sessions?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${token1}` },
    });
    const listBody = await listRes.json();
    assert.equal(listRes.status, 200);
    assert.equal(listBody.data.items.length, 1);
    assert.equal('items' in listBody.data.items[0], false);
    assert.equal(listBody.data.items[0].totalCostPiasters, 1000);

    const detailRes = await fetch(`${server.baseUrl}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${token1}` },
    });
    const detailBody = await detailRes.json();
    assert.equal(detailRes.status, 200);
    assert.equal(detailBody.data.items.length, 1);

    const forbiddenOwnerRes = await fetch(`${server.baseUrl}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    assert.equal(forbiddenOwnerRes.status, 404);

    await server.close();
    server = null;
  });

  it('handles Admin RBAC, pending-reviews sorting, approve (new & attach), reject, and FCM broadcast', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const storeUser = db.seedUser({ role: 'STORE' });
    const adminUser = db.seedUser({ role: 'ADMIN', email: 'admin@inventory.eg' });
    const storeToken = signAccessToken(storeUser);
    const adminToken = signAccessToken(adminUser);

    const existingMaster = db.seedMasterProduct({
      name: 'شاي ليبتون',
      barcodes: ['622000000100'],
      catalogVersion: 3,
    });

    const review1Id = new mongoose.Types.ObjectId();
    const review2Id = new mongoose.Types.ObjectId();
    const review3Id = new mongoose.Types.ObjectId();

    db.pendingReviews.set(review1Id.toString(), {
      _id: review1Id,
      barcode: '622111111111',
      suggestedNames: ['بيبسي كانز'],
      unit: 'علبة',
      category: 'مشروبات',
      submittedByStores: [storeUser._id],
      submissionCount: 1,
      status: 'PENDING',
      resolvedMasterProductId: null,
      createdAt: new Date('2026-11-26T08:00:00Z'),
    });
    db.pendingReviews.set(review2Id.toString(), {
      _id: review2Id,
      barcode: '622222222222',
      suggestedNames: ['شاي ليبتون 250 جم'],
      unit: 'علبة',
      category: 'مشروبات',
      submittedByStores: [storeUser._id, new mongoose.Types.ObjectId()],
      submissionCount: 2,
      status: 'PENDING',
      resolvedMasterProductId: null,
      createdAt: new Date('2026-11-26T09:00:00Z'),
    });
    db.pendingReviews.set(review3Id.toString(), {
      _id: review3Id,
      barcode: '622333333333',
      suggestedNames: ['باركود خاطئ'],
      unit: 'قطعة',
      category: 'عام',
      submittedByStores: [storeUser._id],
      submissionCount: 1,
      status: 'PENDING',
      resolvedMasterProductId: null,
      createdAt: new Date('2026-11-26T07:00:00Z'),
    });

    // Store role is rejected with 403
    const forbiddenRes = await fetch(`${server.baseUrl}/api/admin/pending-reviews`, {
      headers: { Authorization: `Bearer ${storeToken}` },
    });
    assert.equal(forbiddenRes.status, 403);

    // Admin fetches sorted pending reviews: submissionCount DESC, then createdAt ASC
    const listRes = await fetch(`${server.baseUrl}/api/admin/pending-reviews`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const listBody = await listRes.json();
    assert.equal(listRes.status, 200);
    assert.deepEqual(
      listBody.data.items.map((r) => r._id),
      [review2Id.toString(), review3Id.toString(), review1Id.toString()]
    );

    // Approve review1 by creating a new MasterProduct -> catalogVersion bumps from 3 to 4
    const approveNewRes = await fetch(
      `${server.baseUrl}/api/admin/pending-reviews/${review1Id.toString()}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          name: 'بيبسي كانز 330 مل',
          category: 'مشروبات غازية',
          unit: 'علبة',
        }),
      }
    );
    const approveNewBody = await approveNewRes.json();
    assert.equal(approveNewRes.status, 200);
    assert.equal(approveNewBody.data.review.status, 'APPROVED');
    assert.equal(approveNewBody.data.review.reviewedBy, adminUser._id.toString());
    assert.ok(approveNewBody.data.review.reviewedAt);
    assert.equal(approveNewBody.data.review.rejectionReason, null);
    assert.equal(
      approveNewBody.data.review.resolvedMasterProductId,
      approveNewBody.data.masterProduct._id
    );
    assert.equal(approveNewBody.data.masterProduct.catalogVersion, 4);
    assert.deepEqual(approveNewBody.data.masterProduct.barcodes, ['622111111111']);

    // Approve review2 by attaching barcode to existingMaster -> catalogVersion bumps from 4 to 5
    const approveAttachRes = await fetch(
      `${server.baseUrl}/api/admin/pending-reviews/${review2Id.toString()}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          targetMasterProductId: existingMaster._id.toString(),
        }),
      }
    );
    const approveAttachBody = await approveAttachRes.json();
    assert.equal(approveAttachRes.status, 200);
    assert.equal(approveAttachBody.data.review.status, 'APPROVED');
    assert.equal(
      approveAttachBody.data.review.resolvedMasterProductId,
      existingMaster._id.toString()
    );
    assert.equal(approveAttachBody.data.masterProduct.catalogVersion, 5);
    assert.deepEqual(approveAttachBody.data.masterProduct.barcodes, [
      '622000000100',
      '622222222222',
    ]);

    // Reject review3 with an audit reason
    const rejectRes = await fetch(
      `${server.baseUrl}/api/admin/pending-reviews/${review3Id.toString()}/reject`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ reason: '  باركود غير صالح  ' }),
      }
    );
    const rejectBody = await rejectRes.json();
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectBody.data.status, 'REJECTED');
    assert.equal(rejectBody.data.reviewedBy, adminUser._id.toString());
    assert.ok(rejectBody.data.reviewedAt);
    assert.equal(rejectBody.data.rejectionReason, 'باركود غير صالح');
    const storedRejected = db.pendingReviews.get(review3Id.toString());
    assert.equal(storedRejected.rejectionReason, 'باركود غير صالح');
    assert.equal(String(storedRejected.reviewedBy), adminUser._id.toString());

    // Re-rejecting an already resolved review is a 409
    const reRejectRes = await fetch(
      `${server.baseUrl}/api/admin/pending-reviews/${review3Id.toString()}/reject`,
      { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(reRejectRes.status, 409);

    // Simulated FCM broadcast when Firebase credentials are not configured (stubbed)
    const simBroadcastRes = await fetch(`${server.baseUrl}/api/admin/broadcast-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: 'تحديث الكتالوج',
        body: 'تمت إضافة منتجات جديدة',
      }),
    });
    const simBroadcastBody = await simBroadcastRes.json();
    assert.equal(simBroadcastRes.status, 200);
    assert.equal(simBroadcastBody.data.simulated, true);
    assert.equal(simBroadcastBody.data.topic, 'catalog_updates');
    assert.equal(simBroadcastBody.data.catalogVersion, 5);

    // Stubbed live FCM broadcast path (without touching real Firebase credentials)
    const sentMessages = [];
    mock.method(firebaseConfig, 'isFirebaseConfigured', () => true);
    mock.method(firebaseConfig, 'getFirebaseMessaging', () => ({
      send: async (msg) => {
        sentMessages.push(msg);
        return 'projects/test/messages/stub-123';
      },
    }));

    const liveBroadcastRes = await fetch(`${server.baseUrl}/api/admin/broadcast-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: 'تحديث مباشر',
        body: 'تمت إضافة أصناف جديدة',
      }),
    });
    const liveBroadcastBody = await liveBroadcastRes.json();
    assert.equal(liveBroadcastRes.status, 200);
    assert.equal(liveBroadcastBody.data.simulated, false);
    assert.equal(liveBroadcastBody.data.messageId, 'projects/test/messages/stub-123');
    assert.equal(liveBroadcastBody.data.catalogVersion, 5);
    assert.equal(sentMessages.length, 1);

    // Verify modular Firebase messaging integration is available
    assert.equal(typeof getMessaging, 'function');

    await server.close();
    server = null;
  });
  it('snapshots items strictly from DB prices (B3), records signed loss (H6), and enforces store ownership (M1)', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const store = db.seedUser({ role: 'STORE' });
    const otherStore = db.seedUser({ role: 'STORE' });
    const token = signAccessToken(store);

    const lossProd = db.seedStoreProduct({
      storeId: store._id,
      name: 'أرز مصري 1 كيلو',
      category: 'بقالة',
      unit: 'كيلو',
      barcodes: ['622700000001'],
      costPricePiasters: 1000,
      sellingPricePiasters: 1200,
    });
    const foreignProd = db.seedStoreProduct({
      storeId: otherStore._id,
      name: 'منتج متجر آخر',
      costPricePiasters: 1,
    });
    const deletedProd = db.seedStoreProduct({
      storeId: store._id,
      name: 'منتج محذوف',
      isDeleted: true,
    });

    const post = (body) =>
      fetch(`${server.baseUrl}/api/sessions/finalize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    // Client-submitted names/prices are tampered and must be ignored; DB values win.
    // The offline priceUpdate (sell 800 < cost 1000) is applied first inside the transaction.
    const okRes = await post({
      sessionUuid: 'db-pricing-uuid',
      name: 'جرد التسعير',
      startedAt: '2026-11-27T09:00:00.000Z',
      items: [
        {
          storeProductId: lossProd._id.toString(),
          name: 'اسم مزور',
          unit: 'قطعة',
          quantity: 2.5,
          costPricePiasters: 1,
          sellingPricePiasters: 999999,
        },
        {
          tempId: 'tmp-new',
          name: 'اسم مزور 2',
          quantity: 2,
          costPricePiasters: 1,
          sellingPricePiasters: 1,
        },
      ],
      catalogUpdates: {
        priceUpdates: [{ storeProductId: lossProd._id.toString(), sellingPricePiasters: 800 }],
        newProducts: [
          {
            tempId: 'tmp-new',
            name: 'عصير مانجو',
            category: 'مشروبات',
            unit: 'علبة',
            barcodes: ['622700000002'],
            costPricePiasters: 300,
            sellingPricePiasters: 450,
          },
        ],
      },
    });
    const okBody = await okRes.json();
    assert.equal(okRes.status, 201, JSON.stringify(okBody));

    const [lossItem, newItem] = okBody.data.items;
    assert.equal(lossItem.name, 'أرز مصري 1 كيلو');
    assert.equal(lossItem.category, 'بقالة');
    assert.equal(lossItem.unit, 'كيلو');
    assert.deepEqual(lossItem.barcodes, ['622700000001']);
    assert.equal(lossItem.costPricePiasters, 1000);
    assert.equal(lossItem.sellingPricePiasters, 800);
    assert.equal(lossItem.lineTotalCostPiasters, 2500); // 2.5 * 1000

    assert.equal(newItem.name, 'عصير مانجو');
    assert.equal(newItem.costPricePiasters, 300);
    assert.equal(newItem.sellingPricePiasters, 450);
    assert.equal(newItem.lineTotalCostPiasters, 600); // 2 * 300
    assert.ok(mongoose.isValidObjectId(newItem.storeProductId));

    assert.equal(okBody.data.totalCostPiasters, 3100);
    // 2.5 * (800 - 1000) = -500 ; 2 * (450 - 300) = 300 => signed total -200 (not clamped to 0)
    assert.equal(okBody.data.totalExpectedProfitPiasters, -200);
    assert.equal(db.inventorySessions.size, 1);

    // M1: product owned by another store -> 404, and the transaction (incl. priceUpdates) rolls back
    const foreignRes = await post({
      sessionUuid: 'foreign-uuid',
      name: 'جرد مرفوض',
      startedAt: '2026-11-27T10:00:00.000Z',
      items: [
        { storeProductId: lossProd._id.toString(), quantity: 1 },
        { storeProductId: foreignProd._id.toString(), quantity: 1 },
      ],
      catalogUpdates: {
        priceUpdates: [{ storeProductId: lossProd._id.toString(), costPricePiasters: 7777 }],
      },
    });
    assert.equal(foreignRes.status, 404);
    assert.equal(db.storeProducts.get(lossProd._id.toString()).costPricePiasters, 1000);
    assert.equal(db.inventorySessions.size, 1);

    // M1: soft-deleted product -> 404
    const deletedRes = await post({
      sessionUuid: 'deleted-uuid',
      name: 'جرد محذوف',
      startedAt: '2026-11-27T10:00:00.000Z',
      items: [{ storeProductId: deletedProd._id.toString(), quantity: 1 }],
    });
    assert.equal(deletedRes.status, 404);

    // Unresolvable tempId -> 400
    const unresolvedRes = await post({
      sessionUuid: 'unresolved-uuid',
      name: 'جرد',
      startedAt: '2026-11-27T10:00:00.000Z',
      items: [{ tempId: 'missing-temp', quantity: 1 }],
    });
    assert.equal(unresolvedRes.status, 400);

    // M7: client-supplied storeProductId / _id on newProducts are rejected
    for (const forbiddenField of ['storeProductId', '_id']) {
      const clientIdRes = await post({
        sessionUuid: `client-id-${forbiddenField}`,
        name: 'جرد',
        startedAt: '2026-11-27T10:00:00.000Z',
        items: [{ tempId: 'tmp-x', quantity: 1 }],
        catalogUpdates: {
          newProducts: [
            {
              tempId: 'tmp-x',
              [forbiddenField]: new mongoose.Types.ObjectId().toString(),
              name: 'منتج',
            },
          ],
        },
      });
      const clientIdBody = await clientIdRes.json();
      assert.equal(clientIdRes.status, 400);
      assert.ok(
        clientIdBody.errors.some((e) => e.field.endsWith(forbiddenField)),
        JSON.stringify(clientIdBody)
      );
    }

    // Duplicate tempIds in newProducts -> 400
    const dupTempRes = await post({
      sessionUuid: 'dup-temp-uuid',
      name: 'جرد',
      startedAt: '2026-11-27T10:00:00.000Z',
      items: [{ tempId: 'dup', quantity: 1 }],
      catalogUpdates: {
        newProducts: [
          { tempId: 'dup', name: 'أ' },
          { tempId: 'dup', name: 'ب' },
        ],
      },
    });
    assert.equal(dupTempRes.status, 400);

    assert.equal(db.inventorySessions.size, 1);

    await server.close();
    server = null;
  });

  it('retries the whole finalize transaction at most 3 times on persistent 11000 and leaves no partial writes', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const store = db.seedUser({ role: 'STORE' });
    const token = signAccessToken(store);
    const productsBefore = db.storeProducts.size;

    db.setPersistentPendingReviewDuplicateError(true);
    const attemptsBefore = db.transactionAttempts;

    const res = await fetch(`${server.baseUrl}/api/sessions/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        sessionUuid: 'persistent-dup-uuid',
        name: 'جرد متعارض',
        startedAt: '2026-11-27T11:00:00.000Z',
        items: [{ tempId: 'p1', quantity: 1 }],
        catalogUpdates: {
          newProducts: [{ tempId: 'p1', name: 'منتج جديد', barcodes: ['622800000001'] }],
        },
      }),
    });

    db.setPersistentPendingReviewDuplicateError(false);

    assert.equal(res.status, 409);
    assert.equal(db.transactionAttempts - attemptsBefore, 3);
    assert.equal(db.storeProducts.size, productsBefore);
    assert.equal(db.inventorySessions.size, 0);
    assert.equal(db.pendingReviews.size, 0);

    await server.close();
    server = null;
  });

  it('approves pending reviews atomically (H1) and records reject audit trail with optional reason (L2)', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const adminUser = db.seedUser({ role: 'ADMIN', email: 'admin@inventory.eg' });
    const adminToken = signAccessToken(adminUser);
    db.seedMasterProduct({ name: 'منتج قديم', barcodes: ['622900000000'], catalogVersion: 10 });

    const reviewId = new mongoose.Types.ObjectId();
    const rejectId = new mongoose.Types.ObjectId();
    const longReasonId = new mongoose.Types.ObjectId();
    for (const [id, barcode] of [
      [reviewId, '622900000001'],
      [rejectId, '622900000002'],
      [longReasonId, '622900000003'],
    ]) {
      db.pendingReviews.set(id.toString(), {
        _id: id,
        barcode,
        suggestedNames: ['اسم مقترح'],
        unit: 'قطعة',
        category: 'عام',
        submittedByStores: [new mongoose.Types.ObjectId()],
        submissionCount: 1,
        status: 'PENDING',
        resolvedMasterProductId: null,
        createdAt: new Date(),
      });
    }

    const approve = () =>
      fetch(`${server.baseUrl}/api/admin/pending-reviews/${reviewId.toString()}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name: 'منتج معتمد' }),
      });

    // Failure while marking the review APPROVED must roll back the MasterProduct + version bump.
    const masterCountBefore = db.masterProducts.size;
    db.triggerNextPendingReviewSaveError();
    const failedRes = await approve();
    assert.equal(failedRes.status, 500);
    assert.equal(db.masterProducts.size, masterCountBefore);
    const stillPending = db.pendingReviews.get(reviewId.toString());
    assert.equal(stillPending.status, 'PENDING');
    assert.equal(stillPending.reviewedBy ?? null, null);
    assert.equal(db.counters.size, 0, 'catalogVersion counter bump must roll back');

    const okRes = await approve();
    const okBody = await okRes.json();
    assert.equal(okRes.status, 200, JSON.stringify(okBody));
    assert.equal(okBody.data.masterProduct.catalogVersion, 11);
    assert.equal(db.masterProducts.size, masterCountBefore + 1);
    const approved = db.pendingReviews.get(reviewId.toString());
    assert.equal(approved.status, 'APPROVED');
    assert.equal(String(approved.reviewedBy), adminUser._id.toString());
    assert.ok(approved.reviewedAt instanceof Date);
    assert.equal(String(approved.resolvedMasterProductId), okBody.data.masterProduct._id);

    // Approving again is a 409
    const againRes = await approve();
    assert.equal(againRes.status, 409);

    // Reject with no body at all -> reason recorded as null
    const rejectRes = await fetch(
      `${server.baseUrl}/api/admin/pending-reviews/${rejectId.toString()}/reject`,
      { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const rejectBody = await rejectRes.json();
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectBody.data.status, 'REJECTED');
    assert.equal(rejectBody.data.reviewedBy, adminUser._id.toString());
    assert.ok(rejectBody.data.reviewedAt);
    assert.equal(rejectBody.data.rejectionReason, null);

    // Reason longer than 300 chars -> 400 and review untouched
    const longRes = await fetch(
      `${server.baseUrl}/api/admin/pending-reviews/${longReasonId.toString()}/reject`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ reason: 'x'.repeat(301) }),
      }
    );
    assert.equal(longRes.status, 400);
    assert.equal(db.pendingReviews.get(longReasonId.toString()).status, 'PENDING');

    await server.close();
    server = null;
  });

  it('computes and returns financial reconciliation & net capital fields with backward compatibility and idempotency', async () => {
    db = createInMemoryDatabase();
    server = await startTestServer();

    const store = db.seedUser({ role: 'STORE' });
    const prod = db.seedStoreProduct({
      storeId: store._id,
      name: 'سكر أبيض',
      costPricePiasters: 1000,
      sellingPricePiasters: 1200,
    });
    const token = signAccessToken(store);

    const post = (body) =>
      fetch(`${server.baseUrl}/api/sessions/finalize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    // 1. Legacy payload (no financial fields) -> 201 with backward-compatible defaults
    const legacyRes = await post({
      sessionUuid: 'fin-legacy-uuid',
      name: 'جرد قديم',
      startedAt: '2026-11-28T08:00:00.000Z',
      items: [{ storeProductId: prod._id.toString(), quantity: 3 }], // totalCost = 3000
    });
    const legacyBody = await legacyRes.json();
    assert.equal(legacyRes.status, 201);
    assert.equal(legacyBody.data.totalCostPiasters, 3000);
    assert.equal(legacyBody.data.totalExpectedProfitPiasters, 600);
    assert.equal(legacyBody.data.cashInDrawerPiasters, 0);
    assert.equal(legacyBody.data.receivablesPiasters, 0);
    assert.equal(legacyBody.data.payablesPiasters, 0);
    assert.equal(legacyBody.data.openingCapitalPiasters, null);
    assert.equal(legacyBody.data.netCurrentCapitalPiasters, 3000);
    assert.equal(legacyBody.data.netProfitOrLossPiasters, null);

    // 2. Full financial reconciliation payload (profit case) + tampered computed fields ignored
    const profitPayload = {
      sessionUuid: 'fin-profit-uuid',
      name: 'جرد ربح',
      startedAt: '2026-11-28T09:00:00.000Z',
      items: [{ storeProductId: prod._id.toString(), quantity: 10 }], // totalCost = 10000
      cashInDrawerPiasters: 2500,
      receivablesPiasters: 1500,
      payablesPiasters: 3000,
      openingCapitalPiasters: 9000,
      // Tampered values must be stripped by Zod and recomputed server-side
      netCurrentCapitalPiasters: 999999,
      netProfitOrLossPiasters: 999999,
    };
    const profitRes = await post(profitPayload);
    const profitBody = await profitRes.json();
    assert.equal(profitRes.status, 201);
    assert.equal(profitBody.data.totalCostPiasters, 10000);
    assert.equal(profitBody.data.cashInDrawerPiasters, 2500);
    assert.equal(profitBody.data.receivablesPiasters, 1500);
    assert.equal(profitBody.data.payablesPiasters, 3000);
    assert.equal(profitBody.data.openingCapitalPiasters, 9000);
    // 10000 + 2500 + 1500 - 3000 = 11000
    assert.equal(profitBody.data.netCurrentCapitalPiasters, 11000);
    // 11000 - 9000 = 2000
    assert.equal(profitBody.data.netProfitOrLossPiasters, 2000);

    // Idempotent replay returns 200 with exact persisted financial fields
    const replayRes = await post(profitPayload);
    const replayBody = await replayRes.json();
    assert.equal(replayRes.status, 200);
    assert.equal(replayBody.data._id, profitBody.data._id);
    assert.equal(replayBody.data.netCurrentCapitalPiasters, 11000);
    assert.equal(replayBody.data.netProfitOrLossPiasters, 2000);

    // 3. Negative netCurrentCapitalPiasters (debts exceed assets) & negative netProfitOrLossPiasters
    const debtRes = await post({
      sessionUuid: 'fin-debt-uuid',
      name: 'جرد مديونية',
      startedAt: '2026-11-28T10:00:00.000Z',
      items: [{ storeProductId: prod._id.toString(), quantity: 2 }], // totalCost = 2000
      cashInDrawerPiasters: 500,
      receivablesPiasters: 0,
      payablesPiasters: 6000,
      openingCapitalPiasters: 1000,
    });
    const debtBody = await debtRes.json();
    assert.equal(debtRes.status, 201);
    // 2000 + 500 + 0 - 6000 = -3500
    assert.equal(debtBody.data.netCurrentCapitalPiasters, -3500);
    // -3500 - 1000 = -4500
    assert.equal(debtBody.data.netProfitOrLossPiasters, -4500);

    // 4. openingCapitalPiasters = 0 is treated as a valid number (not null)
    const zeroOpeningRes = await post({
      sessionUuid: 'fin-zero-opening-uuid',
      name: 'جرد رأس مال صفر',
      startedAt: '2026-11-28T11:00:00.000Z',
      items: [{ storeProductId: prod._id.toString(), quantity: 1 }], // totalCost = 1000
      openingCapitalPiasters: 0,
    });
    const zeroOpeningBody = await zeroOpeningRes.json();
    assert.equal(zeroOpeningRes.status, 201);
    assert.equal(zeroOpeningBody.data.openingCapitalPiasters, 0);
    assert.equal(zeroOpeningBody.data.netCurrentCapitalPiasters, 1000);
    assert.equal(zeroOpeningBody.data.netProfitOrLossPiasters, 1000);

    // 5. Verify GET /api/sessions and GET /api/sessions/:id return all financial fields
    const listRes = await fetch(`${server.baseUrl}/api/sessions?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const listBody = await listRes.json();
    assert.equal(listRes.status, 200);
    const listedProfit = listBody.data.items.find((s) => s.sessionUuid === 'fin-profit-uuid');
    assert.ok(listedProfit);
    assert.equal('items' in listedProfit, false);
    assert.equal(listedProfit.cashInDrawerPiasters, 2500);
    assert.equal(listedProfit.receivablesPiasters, 1500);
    assert.equal(listedProfit.payablesPiasters, 3000);
    assert.equal(listedProfit.openingCapitalPiasters, 9000);
    assert.equal(listedProfit.netCurrentCapitalPiasters, 11000);
    assert.equal(listedProfit.netProfitOrLossPiasters, 2000);

    const detailRes = await fetch(`${server.baseUrl}/api/sessions/${debtBody.data._id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const detailBody = await detailRes.json();
    assert.equal(detailRes.status, 200);
    assert.equal(detailBody.data.cashInDrawerPiasters, 500);
    assert.equal(detailBody.data.receivablesPiasters, 0);
    assert.equal(detailBody.data.payablesPiasters, 6000);
    assert.equal(detailBody.data.openingCapitalPiasters, 1000);
    assert.equal(detailBody.data.netCurrentCapitalPiasters, -3500);
    assert.equal(detailBody.data.netProfitOrLossPiasters, -4500);

    // 6. Validation rejects negative numbers, floats, and null for non-nullable fields
    for (const badFields of [
      { cashInDrawerPiasters: -100 },
      { receivablesPiasters: 10.5 },
      { payablesPiasters: null },
      { openingCapitalPiasters: -1 },
      { openingCapitalPiasters: 12.34 },
    ]) {
      const badRes = await post({
        sessionUuid: `fin-bad-${Math.random()}`,
        name: 'جرد خاطئ',
        startedAt: '2026-11-28T12:00:00.000Z',
        items: [{ storeProductId: prod._id.toString(), quantity: 1 }],
        ...badFields,
      });
      assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(badFields)}`);
    }

    await server.close();
    server = null;
  });
});
