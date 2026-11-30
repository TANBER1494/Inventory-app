import assert from 'node:assert/strict';
import { after, afterEach, describe, it, mock } from 'node:test';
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
const { PendingReview } = await import('../src/modules/admin/pendingReview.model.js');
const { User } = await import('../src/modules/auth/user.model.js');
const { Notification } = await import('../src/modules/notifications/notification.model.js');
const { getNextCatalogVersion, reserveCatalogVersions } = await import(
  '../src/modules/catalog/catalog.service.js'
);
const { Counter } = await import('../src/modules/catalog/counter.model.js');
const { MasterProduct } = await import('../src/modules/catalog/masterProduct.model.js');
const { InventorySession } = await import('../src/modules/sessions/inventorySession.model.js');
const { StoreProduct } = await import('../src/modules/store/storeProduct.model.js');
const { seedValidatedEntries } = await import('../src/scripts/seedMasterCatalog.js');

/**
 * Evaluates a subset of MongoDB query operators used by catalog/store services.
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
      !(condition instanceof RegExp) &&
      !(condition instanceof Date)
    ) {
      if ('$exists' in condition) {
        if (key === 'barcodes.0') {
          const hasFirst = Array.isArray(record.barcodes) && record.barcodes.length > 0;
          if (Boolean(condition.$exists) !== hasFirst) return false;
          continue;
        }
      }
      if ('$in' in condition) {
        const candidates = condition.$in;
        if (Array.isArray(value)) {
          if (!value.some((item) => candidates.includes(item))) return false;
        } else if (!candidates.includes(value)) {
          return false;
        }
      }
      if ('$ne' in condition) {
        if (String(value) === String(condition.$ne)) return false;
      }
      if ('$gt' in condition) {
        const left = value instanceof Date ? value.getTime() : value;
        const right = condition.$gt instanceof Date ? condition.$gt.getTime() : condition.$gt;
        if (!(left > right)) return false;
      }
      continue;
    }

    if (condition instanceof RegExp) {
      if (Array.isArray(value)) {
        if (!value.some((item) => condition.test(String(item)))) return false;
      } else if (!condition.test(String(value ?? ''))) {
        return false;
      }
      continue;
    }

    if (Array.isArray(value)) {
      if (!value.includes(condition)) return false;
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
 * Builds a chainable Mongoose-like query wrapper over an array of documents.
 */
function createQueryChain(recordsProvider, { single = false } = {}) {
  let sortSpec = null;
  let skipCount = 0;
  let limitCount = null;
  let selectedFields = null;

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
      // Keep _id always available like Mongoose select
      void selectedFields;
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
    lean() {
      return chain;
    },
    then(onFulfilled, onRejected) {
      return execute().then(onFulfilled, onRejected);
    },
  };

  return chain;
}

/**
 * Creates in-memory Mongoose stores for User, MasterProduct, and StoreProduct,
 * enforcing Mongoose schema validation and partial unique barcode indexes.
 */
function createInMemoryDatabase() {
  const users = new Map();
  const counters = new Map();
  const masterProducts = new Map();
  const storeProducts = new Map();
  const pendingReviews = new Map();
  const notifications = new Map();
  const storeFindSelectCalls = [];
  let simulateBulkWriteDuplicateIndices = null;

  mock.method(firebaseConfig, 'isFirebaseConfigured', () => false);
  mock.method(firebaseConfig, 'getFirebaseMessaging', () => null);

  function wrapUser(raw) {
    if (!raw) return null;
    const doc = new User(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveUser() {
      const stored = {
        _id: doc._id,
        googleId: doc.googleId,
        email: doc.email,
        phone: doc.phone,
        passwordHash: doc.passwordHash,
        storeName: doc.storeName,
        role: doc.role,
        refreshTokenHash: doc.refreshTokenHash,
        lastSyncedCatalogVersion: doc.lastSyncedCatalogVersion,
        isActive: doc.isActive,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      };
      users.set(doc._id.toString(), stored);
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

      const stored = {
        _id: doc._id,
        name: doc.name,
        category: doc.category,
        unit: doc.unit,
        barcodes: [...barcodes],
        catalogVersion: doc.catalogVersion,
        isActive: doc.isActive,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      };
      masterProducts.set(idStr, stored);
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

      const stored = {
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
      };
      storeProducts.set(idStr, stored);
      return doc;
    };
    return doc;
  }

  mock.method(User, 'findById', (id) =>
    createQueryChain(async () => {
      const rec = users.get(id?.toString());
      return rec ? [wrapUser(rec)] : [];
    }, { single: true })
  );

  mock.method(User, 'find', (filter = {}) =>
    createQueryChain(async () =>
      Array.from(users.values())
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapUser)
    )
  );

  mock.method(Notification.prototype, 'save', async function saveNotification() {
    await this.validate();
    const idStr = this._id.toString();
    notifications.set(idStr, {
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
    });
    return this;
  });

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

  mock.method(MasterProduct, 'findOne', (filter = {}) =>
    createQueryChain(
      async () =>
        Array.from(masterProducts.values())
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

  mock.method(MasterProduct, 'find', (filter = {}) =>
    createQueryChain(async () =>
      Array.from(masterProducts.values())
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapMasterProduct)
    )
  );

  mock.method(MasterProduct, 'countDocuments', async (filter = {}) =>
    Array.from(masterProducts.values()).filter((rec) => matchesFilter(rec, filter)).length
  );

  mock.method(MasterProduct, 'insertMany', async (docs = []) => {
    const inserted = [];
    for (const raw of docs) {
      const doc = new MasterProduct(raw);
      if (!doc._id) doc._id = new mongoose.Types.ObjectId();
      await wrapMasterProduct(doc).save();
      inserted.push(doc);
    }
    return inserted;
  });

  mock.method(MasterProduct.prototype, 'save', async function saveMasterProto() {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    return wrapMasterProduct(this).save();
  });

  mock.method(StoreProduct, 'findOne', (filter = {}) =>
    createQueryChain(
      async () =>
        Array.from(storeProducts.values())
          .filter((rec) => matchesFilter(rec, filter))
          .map(wrapStoreProduct),
      { single: true }
    )
  );

  mock.method(StoreProduct, 'find', (filter = {}) => {
    const chain = createQueryChain(async () =>
      Array.from(storeProducts.values())
        .filter((rec) => matchesFilter(rec, filter))
        .map(wrapStoreProduct)
    );
    const originalSelect = chain.select.bind(chain);
    chain.select = (fields) => {
      storeFindSelectCalls.push(fields);
      return originalSelect(fields);
    };
    return chain;
  });

  mock.method(StoreProduct, 'countDocuments', async (filter = {}) =>
    Array.from(storeProducts.values()).filter((rec) => matchesFilter(rec, filter)).length
  );

  mock.method(StoreProduct, 'bulkWrite', async (ops = [], _options = {}) => {
    const writeErrors = [];
    const forcedDupIndices = simulateBulkWriteDuplicateIndices;
    simulateBulkWriteDuplicateIndices = null;

    for (let index = 0; index < ops.length; index += 1) {
      const op = ops[index];

      if (forcedDupIndices && forcedDupIndices.includes(index)) {
        writeErrors.push({ index, code: 11000, errmsg: 'E11000 duplicate key race' });
        continue;
      }

      if (op.insertOne) {
        const doc = op.insertOne.document;
        const id = doc._id || new mongoose.Types.ObjectId();
        const barcodes = doc.barcodes || [];

        // Enforce partial unique index { storeId: 1, masterProductId: 1 }
        if (doc.masterProductId) {
          const dupMaster = Array.from(storeProducts.values()).some(
            (other) =>
              String(other.storeId) === String(doc.storeId) &&
              other.masterProductId &&
              String(other.masterProductId) === String(doc.masterProductId)
          );
          if (dupMaster) {
            writeErrors.push({ index, code: 11000, errmsg: 'Duplicate storeId + masterProductId' });
            continue;
          }
        }

        // Enforce partial unique index { storeId: 1, barcodes: 1 } when isDeleted: false
        if (barcodes.length > 0 && doc.isDeleted === false) {
          const dupBarcode = Array.from(storeProducts.values()).some(
            (other) =>
              other.isDeleted === false &&
              String(other.storeId) === String(doc.storeId) &&
              other.barcodes.some((bc) => barcodes.includes(bc))
          );
          if (dupBarcode) {
            writeErrors.push({ index, code: 11000, errmsg: 'Duplicate storeId + barcodes' });
            continue;
          }
        }

        storeProducts.set(id.toString(), {
          _id: id,
          storeId: doc.storeId,
          masterProductId: doc.masterProductId ?? null,
          name: doc.name,
          category: doc.category ?? 'عام',
          unit: doc.unit ?? 'قطعة',
          barcodes: [...barcodes],
          costPricePiasters: doc.costPricePiasters ?? 0,
          sellingPricePiasters: doc.sellingPricePiasters ?? null,
          isDeleted: doc.isDeleted ?? false,
          createdAt: doc.createdAt || new Date(),
          updatedAt: doc.updatedAt || new Date(),
        });
      } else if (op.updateOne) {
        const { filter, update } = op.updateOne;
        const target = Array.from(storeProducts.values()).find((rec) => matchesFilter(rec, filter));
        if (!target) continue;

        const toAdd = update?.$addToSet?.barcodes?.$each || [];
        const merged = [...new Set([...(target.barcodes || []), ...toAdd])];
        target.barcodes = merged;
        target.updatedAt = new Date();
      }
    }

    if (writeErrors.length > 0) {
      const err = new Error('Bulk write duplicate key error');
      err.code = 11000;
      err.writeErrors = writeErrors;
      throw err;
    }

    return { ok: 1 };
  });

  mock.method(StoreProduct.prototype, 'save', async function saveStoreProto() {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    return wrapStoreProduct(this).save();
  });

  mock.method(PendingReview, 'findOneAndUpdate', async (filter = {}, pipeline = [], options = {}) => {
    const existing = Array.from(pendingReviews.values()).find((rec) => matchesFilter(rec, filter));
    const base = existing || {
      _id: new mongoose.Types.ObjectId(),
      barcode: filter.barcode,
      status: filter.status || 'PENDING',
      unit: 'قطعة',
      category: 'عام',
      submittedByStores: [],
      suggestedNames: [],
      submissionCount: 0,
      createdAt: new Date(),
    };

    const firstStage = Array.isArray(pipeline) ? pipeline[0]?.$set || {} : {};
    const incomingStores = firstStage.submittedByStores?.$setUnion?.[1] || [];
    const incomingNames = firstStage.suggestedNames?.$setUnion?.[1] || [];

    const storeSet = new Map((base.submittedByStores || []).map((id) => [String(id), id]));
    for (const id of incomingStores) {
      storeSet.set(String(id), id);
    }

    const nameSet = new Set(base.suggestedNames || []);
    for (const name of incomingNames) {
      if (name) nameSet.add(name);
    }

    const updated = {
      ...base,
      barcode: firstStage.barcode ?? base.barcode,
      status: firstStage.status ?? base.status,
      unit: base.unit || firstStage.unit?.$ifNull?.[1] || 'قطعة',
      category: base.category || firstStage.category?.$ifNull?.[1] || 'عام',
      submittedByStores: Array.from(storeSet.values()),
      suggestedNames: Array.from(nameSet),
      submissionCount: storeSet.size,
      updatedAt: new Date(),
    };

    if (options.upsert || existing) {
      pendingReviews.set(updated._id.toString(), updated);
    }

    return updated;
  });

  function seedUser({ role = 'OWNER', storeName = 'Test Store', email, phone }) {
    const id = new mongoose.Types.ObjectId();
    const record = {
      _id: id,
      googleId: `google-${id.toString()}`,
      email: email || `${id.toString()}@store.eg`,
      phone: phone || `010${String(users.size).padStart(8, '0')}`,
      passwordHash: 'hashed',
      storeName,
      role,
      lastSyncedCatalogVersion: 0,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    users.set(id.toString(), record);
    const token = signTestAccessToken({ sub: id.toString(), role });
    return { id: id.toString(), token, record };
  }

  return {
    users,
    counters,
    masterProducts,
    storeProducts,
    pendingReviews,
    storeFindSelectCalls,
    setSimulateBulkWriteDuplicateIndices(indices) {
      simulateBulkWriteDuplicateIndices = indices;
    },
    seedUser,
  };
}

async function requestJson(baseUrl, method, path, { body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json();
  return { status: res.status, body: data };
}

describe('Master Catalog, Store Catalog, and Non-Destructive Sync Engine', () => {
  let server;
  let baseUrl;

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  function startServer() {
    if (server) return baseUrl;
    server = app.listen(0);
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
    return baseUrl;
  }

  describe('StoreProduct model schema, indexes, and deduplicated schema indexes', () => {
    it('defines partial unique indexes on barcodes and masterProductId, plus { storeId, isDeleted, name }', () => {
      const indexes = StoreProduct.schema.indexes();
      const barcodeIndex = indexes.find(
        ([fields]) => fields.storeId === 1 && fields.barcodes === 1
      );

      assert.ok(barcodeIndex, 'Expected compound index on { storeId: 1, barcodes: 1 }');
      assert.equal(barcodeIndex[1].unique, true);
      assert.deepEqual(barcodeIndex[1].partialFilterExpression, {
        'barcodes.0': { $exists: true },
        isDeleted: false,
      });

      const masterLinkIndex = indexes.find(
        ([fields]) => fields.storeId === 1 && fields.masterProductId === 1
      );
      assert.ok(masterLinkIndex, 'Expected partial unique index on { storeId: 1, masterProductId: 1 }');
      assert.equal(masterLinkIndex[1].unique, true);
      assert.deepEqual(masterLinkIndex[1].partialFilterExpression, {
        masterProductId: { $type: 'objectId' },
      });

      const sortedListIndex = indexes.find(
        ([fields]) => fields.storeId === 1 && fields.isDeleted === 1 && fields.name === 1
      );
      assert.ok(sortedListIndex, 'Expected compound index on { storeId: 1, isDeleted: 1, name: 1 }');

      // Verify duplicate index: true declarations were removed (M10)
      assert.equal(User.schema.path('googleId').options.index, undefined);
      assert.equal(InventorySession.schema.path('sessionUuid').options.index, undefined);
      assert.equal(InventorySession.schema.path('storeId').options.index, undefined);
      assert.equal(PendingReview.schema.path('barcode').options.index, undefined);
    });

    it('enforces integer piasters and normalizes barcodes', async () => {
      const storeId = new mongoose.Types.ObjectId();

      const valid = new StoreProduct({
        storeId,
        name: '  Loose Sugar  ',
        unit: 'كيلو',
        barcodes: [' 123 ', '', '123', '456'],
        costPricePiasters: 2500,
        sellingPricePiasters: null,
      });
      await valid.validate();
      assert.deepEqual(valid.barcodes, ['123', '456']);

      const floatCost = new StoreProduct({
        storeId,
        name: 'Bad Cost',
        costPricePiasters: 10.5,
      });
      await assert.rejects(
        () => floatCost.validate(),
        (err) => Boolean(err?.errors?.costPricePiasters)
      );

      const negativeSell = new StoreProduct({
        storeId,
        name: 'Bad Sell',
        sellingPricePiasters: -1,
      });
      await assert.rejects(
        () => negativeSell.validate(),
        (err) => Boolean(err?.errors?.sellingPricePiasters)
      );
    });
  });

  describe('Master Catalog endpoints (/api/catalog/master)', () => {
    it('restricts POST and PATCH to ADMIN, increments catalogVersion, and rejects 409 barcode conflicts', async () => {
      const db = createInMemoryDatabase();
      const admin = db.seedUser({ role: 'ADMIN', storeName: 'HQ Admin' });
      const owner = db.seedUser({ role: 'OWNER', storeName: 'Al-Nour Mart' });
      const url = startServer();

      // OWNER cannot create master product
      const forbiddenCreate = await requestJson(url, 'POST', '/api/catalog/master', {
        token: owner.token,
        body: { name: 'Pepsi 330ml', barcodes: ['6221111'] },
      });
      assert.equal(forbiddenCreate.status, 403);

      // ADMIN creates first master product -> catalogVersion 1
      const create1 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: {
          name: 'بيبسي كانز 330 مل',
          category: 'مشروبات',
          unit: 'علبة',
          barcodes: [' 6221001 ', '6221001', '6221002'],
        },
      });
      assert.equal(create1.status, 201);
      assert.equal(create1.body.data.catalogVersion, 1);
      assert.deepEqual(create1.body.data.barcodes, ['6221001', '6221002']);

      // ADMIN creates second master product with conflicting barcode -> 409
      const conflictCreate = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'Duplicate Barcode Item', barcodes: ['6221002'] },
      });
      assert.equal(conflictCreate.status, 409);

      // ADMIN creates second non-conflicting master product -> catalogVersion 2
      const create2 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'شاي العروسة 250 جم', category: 'بقالة', unit: 'علبة', barcodes: ['6222001'] },
      });
      assert.equal(create2.status, 201);
      assert.equal(create2.body.data.catalogVersion, 2);

      // OWNER cannot patch master product
      const forbiddenPatch = await requestJson(
        url,
        'PATCH',
        `/api/catalog/master/${create1.body.data._id}`,
        {
          token: owner.token,
          body: { addBarcodes: ['6221003'] },
        }
      );
      assert.equal(forbiddenPatch.status, 403);

      // ADMIN cannot append a barcode owned by another master product -> 409
      const conflictPatch = await requestJson(
        url,
        'PATCH',
        `/api/catalog/master/${create1.body.data._id}`,
        {
          token: admin.token,
          body: { addBarcodes: ['6222001'] },
        }
      );
      assert.equal(conflictPatch.status, 409);

      // ADMIN appends new barcode -> catalogVersion bumps to 3
      const validPatch = await requestJson(
        url,
        'PATCH',
        `/api/catalog/master/${create1.body.data._id}`,
        {
          token: admin.token,
          body: { addBarcodes: ['6221003', '6221001'] },
        }
      );
      assert.equal(validPatch.status, 200);
      assert.equal(validPatch.body.data.catalogVersion, 3);
      assert.deepEqual(validPatch.body.data.barcodes, ['6221001', '6221002', '6221003']);

      // Authenticated OWNER can search/list active master products
      const listRes = await requestJson(url, 'GET', '/api/catalog/master?search=6221003', {
        token: owner.token,
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.data.items.length, 1);
      assert.equal(listRes.body.data.items[0]._id, create1.body.data._id);
    });

    it('initializes atomic Counter above existing MasterProduct versions and seeds in bulk without N+1 queries', async () => {
      const db = createInMemoryDatabase();

      // Pre-existing Atlas master product at catalogVersion 10 before Counter doc exists
      const existingId = new mongoose.Types.ObjectId();
      db.masterProducts.set(existingId.toString(), {
        _id: existingId,
        name: 'Existing Atlas Product',
        category: 'عام',
        unit: 'قطعة',
        barcodes: ['6229990001'],
        catalogVersion: 10,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const nextVer = await getNextCatalogVersion();
      assert.equal(nextVer, 11);
      assert.equal(db.counters.get('catalogVersion').seq, 11);

      const batch = await reserveCatalogVersions(3);
      assert.deepEqual(batch, { startVersion: 12, endVersion: 14 });

      // Seed 3 entries (1 duplicate barcode + 2 fresh) in bulk without N+1 queries
      const findCallsBefore = MasterProduct.find.mock.callCount();
      const counterCallsBefore = Counter.findOneAndUpdate.mock.callCount();
      const insertManyCallsBefore = MasterProduct.insertMany.mock.callCount();

      const seedResult = await seedValidatedEntries([
        { name: 'Dup Item', category: 'عام', unit: 'قطعة', barcodes: ['6229990001'] },
        { name: 'Fresh Item 1', category: 'عام', unit: 'قطعة', barcodes: ['6229990002'] },
        { name: 'Fresh Loose Item', category: 'بقالة', unit: 'كيلو', barcodes: [] },
      ]);

      assert.deepEqual(seedResult, { inserted: 2, skipped: 1 });
      assert.equal(MasterProduct.find.mock.callCount() - findCallsBefore, 1);
      assert.equal(Counter.findOneAndUpdate.mock.callCount() - counterCallsBefore, 1);
      assert.equal(MasterProduct.insertMany.mock.callCount() - insertManyCallsBefore, 1);
      assert.equal(db.counters.get('catalogVersion').seq, 16);

      const versions = Array.from(db.masterProducts.values())
        .map((p) => p.catalogVersion)
        .sort((a, b) => a - b);
      assert.deepEqual(versions, [10, 15, 16]);
    });
  });

  describe('Store Catalog CRUD & Multi-Barcode Uniqueness (/api/store/products)', () => {
    it('converts EGP to integer piasters, isolates barcodes per store, supports loose products and soft delete reuse', async () => {
      const db = createInMemoryDatabase();
      const storeA = db.seedUser({ role: 'OWNER', storeName: 'Store A' });
      const storeB = db.seedUser({ role: 'OWNER', storeName: 'Store B' });
      const url = startServer();

      // Create product in Store A using EGP prices
      const createA1 = await requestJson(url, 'POST', '/api/store/products', {
        token: storeA.token,
        body: {
          name: 'جبنة بيضاء',
          unit: 'علبة',
          barcodes: ['888001', '888002'],
          costPriceEgp: 10.5,
          sellingPriceEgp: 14.25,
        },
      });
      assert.equal(createA1.status, 201);
      assert.equal(createA1.body.data.costPricePiasters, 1050);
      assert.equal(createA1.body.data.sellingPricePiasters, 1425);

      // Duplicate barcode in Store A -> 409
      const dupInStoreA = await requestJson(url, 'POST', '/api/store/products', {
        token: storeA.token,
        body: { name: 'Another Cheese', barcodes: ['888002'] },
      });
      assert.equal(dupInStoreA.status, 409);

      // Same barcode in Store B -> 201 (cross-store uniqueness isolation)
      const createB1 = await requestJson(url, 'POST', '/api/store/products', {
        token: storeB.token,
        body: {
          name: 'جبنة بيضاء - فرع ب',
          barcodes: ['888002'],
          costPricePiasters: 1100,
        },
      });
      assert.equal(createB1.status, 201);
      assert.equal(createB1.body.data.costPricePiasters, 1100);
      assert.equal(createB1.body.data.sellingPricePiasters, null);

      // Multiple loose products (barcodes: []) allowed in Store A
      const loose1 = await requestJson(url, 'POST', '/api/store/products', {
        token: storeA.token,
        body: { name: 'سكر سايب', unit: 'كيلو', barcodes: [], costPriceEgp: 30 },
      });
      const loose2 = await requestJson(url, 'POST', '/api/store/products', {
        token: storeA.token,
        body: { name: 'أرز سايب', unit: 'كيلو', barcodes: [], costPriceEgp: 32 },
      });
      assert.equal(loose1.status, 201);
      assert.equal(loose2.status, 201);

      // On-the-fly barcode linking via PATCH
      const patchA1 = await requestJson(
        url,
        'PATCH',
        `/api/store/products/${createA1.body.data._id}`,
        {
          token: storeA.token,
          body: { addBarcodes: ['888003'], sellingPriceEgp: 15 },
        }
      );
      assert.equal(patchA1.status, 200);
      assert.deepEqual(patchA1.body.data.barcodes, ['888001', '888002', '888003']);
      assert.equal(patchA1.body.data.sellingPricePiasters, 1500);

      // Store B cannot edit Store A's product
      const crossStorePatch = await requestJson(
        url,
        'PATCH',
        `/api/store/products/${createA1.body.data._id}`,
        {
          token: storeB.token,
          body: { name: 'Hacked' },
        }
      );
      assert.equal(crossStorePatch.status, 404);

      // Soft delete Store A product -> releases barcode '888001'
      const deleteA1 = await requestJson(
        url,
        'DELETE',
        `/api/store/products/${createA1.body.data._id}`,
        { token: storeA.token }
      );
      assert.equal(deleteA1.status, 200);
      assert.equal(deleteA1.body.data.isDeleted, true);
      assert.deepEqual(deleteA1.body.data.barcodes, []);

      // Barcode '888001' can now be reused in Store A
      const reuseRes = await requestJson(url, 'POST', '/api/store/products', {
        token: storeA.token,
        body: { name: 'منتج جديد بنفس الباركود', barcodes: ['888001'] },
      });
      assert.equal(reuseRes.status, 201);

      // GET /api/store/products returns paginated { items, pagination } for active items in Store A
      const listA = await requestJson(url, 'GET', '/api/store/products', { token: storeA.token });
      assert.equal(listA.status, 200);
      assert.equal(listA.body.data.items.length, 3);
      assert.deepEqual(listA.body.data.pagination, {
        page: 1,
        limit: 100,
        total: 3,
        totalPages: 1,
      });

      // Pagination with page & limit
      const page2 = await requestJson(url, 'GET', '/api/store/products?page=2&limit=2', {
        token: storeA.token,
      });
      assert.equal(page2.status, 200);
      assert.equal(page2.body.data.items.length, 1);
      assert.deepEqual(page2.body.data.pagination, {
        page: 2,
        limit: 2,
        total: 3,
        totalPages: 2,
      });

      // Limit > 500 rejected with 400
      const badLimit = await requestJson(url, 'GET', '/api/store/products?limit=501', {
        token: storeA.token,
      });
      assert.equal(badLimit.status, 400);

      // updatedAfter ISO date filter
      const cutoff = new Date(Date.now() - 60_000);
      const olderTime = new Date(Date.now() - 120_000);
      const newerTime = new Date(Date.now() - 10_000);
      db.storeProducts.get(loose1.body.data._id).updatedAt = olderTime;
      db.storeProducts.get(loose2.body.data._id).updatedAt = olderTime;
      db.storeProducts.get(reuseRes.body.data._id).updatedAt = newerTime;

      const incremental = await requestJson(
        url,
        'GET',
        `/api/store/products?updatedAfter=${encodeURIComponent(cutoff.toISOString())}`,
        { token: storeA.token }
      );
      assert.equal(incremental.status, 200);
      assert.equal(incremental.body.data.items.length, 1);
      assert.equal(incremental.body.data.items[0]._id, reuseRes.body.data._id);
      assert.equal(incremental.body.data.pagination.total, 1);
    });
  });

  describe('Non-Destructive Sync Engine (POST /api/store/sync-master)', () => {
    it('resolves barcode conflicts, preserves merchant prices/names, and never revives soft-deleted items', async () => {
      const db = createInMemoryDatabase();
      const admin = db.seedUser({ role: 'ADMIN', storeName: 'HQ Admin' });
      const owner = db.seedUser({ role: 'OWNER', storeName: 'El-Baraka Store' });
      const url = startServer();

      // Store owner already has custom products with barcodes 'CONFLICT-ALL', 'OWNER-ONLY-CONFLICT', and 'CONFLICT-PARTIAL'
      const custom1 = await requestJson(url, 'POST', '/api/store/products', {
        token: owner.token,
        body: {
          name: 'منتج المحل الخاص 1',
          barcodes: ['CONFLICT-ALL', 'OWNER-ONLY-CONFLICT'],
          costPricePiasters: 500,
          sellingPricePiasters: 700,
        },
      });
      const custom2 = await requestJson(url, 'POST', '/api/store/products', {
        token: owner.token,
        body: {
          name: 'منتج المحل الخاص 2',
          barcodes: ['CONFLICT-PARTIAL'],
          costPricePiasters: 800,
          sellingPricePiasters: 1000,
        },
      });
      assert.equal(custom1.status, 201);
      assert.equal(custom2.status, 201);

      // Admin seeds master products:
      // M1: all barcodes conflict -> should be skipped
      const m1 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'Master All Conflict', barcodes: ['CONFLICT-ALL'] },
      });
      // M2: partial conflict -> should be created with only 'M2-SAFE'
      const m2 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'شاي ليبتون', barcodes: ['CONFLICT-PARTIAL', 'M2-SAFE'] },
      });
      // M3: clean barcodes -> created normally with costPricePiasters: 0
      const m3 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'لبن جهينة 1 لتر', unit: 'لتر', barcodes: ['M3-MILK-1'] },
      });
      // M4: loose product (barcodes: []) -> created normally
      const m4 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'دقيق سايب', unit: 'كيلو', barcodes: [] },
      });
      assert.equal(m1.status, 201);
      assert.equal(m2.status, 201);
      assert.equal(m3.status, 201);
      assert.equal(m4.status, 201);

      // Sync #1
      const sync1 = await requestJson(url, 'POST', '/api/store/sync-master', {
        token: owner.token,
      });
      assert.equal(sync1.status, 200);
      assert.deepEqual(sync1.body.data.summary, {
        addedCount: 3, // M2, M3, M4 (M1 skipped)
        updatedBarcodesCount: 0,
        catalogVersion: 4,
        deactivatedMasterProductIds: [],
      });
      assert.equal(db.users.get(owner.id).lastSyncedCatalogVersion, 4);
      assert.ok(
        db.storeFindSelectCalls.includes('_id masterProductId barcodes isDeleted'),
        'Expected syncMasterCatalog to project minimal StoreProduct fields'
      );

      const syncedM2 = sync1.body.data.products.find(
        (p) => p.masterProductId === m2.body.data._id
      );
      const syncedM3 = sync1.body.data.products.find(
        (p) => p.masterProductId === m3.body.data._id
      );
      const syncedM4 = sync1.body.data.products.find(
        (p) => p.masterProductId === m4.body.data._id
      );
      assert.ok(syncedM2);
      assert.ok(syncedM3);
      assert.ok(syncedM4);
      assert.deepEqual(syncedM2.barcodes, ['M2-SAFE']);
      assert.equal(syncedM2.costPricePiasters, 0);
      assert.equal(syncedM2.sellingPricePiasters, null);

      // Merchant customizes syncedM2's name & prices
      const customizeM2 = await requestJson(url, 'PATCH', `/api/store/products/${syncedM2._id}`, {
        token: owner.token,
        body: {
          name: 'شاي ليبتون - عرض المحل',
          costPricePiasters: 1850,
          sellingPricePiasters: 2200,
        },
      });
      assert.equal(customizeM2.status, 200);

      // Merchant soft-deletes syncedM3
      const deleteM3 = await requestJson(url, 'DELETE', `/api/store/products/${syncedM3._id}`, {
        token: owner.token,
      });
      assert.equal(deleteM3.status, 200);

      // Admin updates M2 (changes name + adds one store-conflicting barcode & one fresh barcode)
      const patchM2 = await requestJson(url, 'PATCH', `/api/catalog/master/${m2.body.data._id}`, {
        token: admin.token,
        body: {
          name: 'شاي ليبتون الاسم الرسمي الجديد',
          addBarcodes: ['M2-NEW-PACK', 'OWNER-ONLY-CONFLICT'],
        },
      });
      assert.equal(patchM2.status, 200);
      assert.equal(patchM2.body.data.catalogVersion, 5);

      // Admin also updates M3 (which store soft-deleted) bumping version to 6
      const patchM3 = await requestJson(url, 'PATCH', `/api/catalog/master/${m3.body.data._id}`, {
        token: admin.token,
        body: { addBarcodes: ['M3-MILK-2'] },
      });
      assert.equal(patchM3.status, 200);
      assert.equal(patchM3.body.data.catalogVersion, 6);

      // Admin deactivates M4 -> bumps version to 7 and should appear in deactivatedMasterProductIds
      const deactivateM4 = await requestJson(
        url,
        'PATCH',
        `/api/catalog/master/${m4.body.data._id}`,
        {
          token: admin.token,
          body: { isActive: false },
        }
      );
      assert.equal(deactivateM4.status, 200);
      assert.equal(deactivateM4.body.data.catalogVersion, 7);

      // Sync #2
      const sync2 = await requestJson(url, 'POST', '/api/store/sync-master', {
        token: owner.token,
      });
      assert.equal(sync2.status, 200);
      assert.deepEqual(sync2.body.data.summary, {
        addedCount: 0,
        updatedBarcodesCount: 1, // Only M2-NEW-PACK appended; CONFLICT-ALL ignored; deleted M3 skipped
        catalogVersion: 7,
        deactivatedMasterProductIds: [m4.body.data._id],
      });
      assert.equal(db.users.get(owner.id).lastSyncedCatalogVersion, 7);

      // Verify M2 kept merchant's custom name & prices, and appended only 'M2-NEW-PACK'
      const updatedM2 = sync2.body.data.products.find(
        (p) => p.masterProductId === m2.body.data._id
      );
      assert.equal(updatedM2.name, 'شاي ليبتون - عرض المحل');
      assert.equal(updatedM2.costPricePiasters, 1850);
      assert.equal(updatedM2.sellingPricePiasters, 2200);
      assert.deepEqual(updatedM2.barcodes, ['M2-SAFE', 'M2-NEW-PACK']);

      // Verify soft-deleted M3 did NOT reappear
      const revivedM3 = sync2.body.data.products.find(
        (p) => p.masterProductId === m3.body.data._id
      );
      assert.equal(revivedM3, undefined);

      // Sync #3: simulate concurrent 11000 duplicate-key race during bulkWrite
      const m5 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'منتج سباق 1', barcodes: ['RACE-1'] },
      });
      const m6 = await requestJson(url, 'POST', '/api/catalog/master', {
        token: admin.token,
        body: { name: 'منتج سباق 2', barcodes: ['RACE-2'] },
      });
      assert.equal(m5.status, 201);
      assert.equal(m6.status, 201);

      // Force op 0 (m5) to hit a concurrent 11000 error while op 1 (m6) succeeds
      db.setSimulateBulkWriteDuplicateIndices([0]);
      const sync3 = await requestJson(url, 'POST', '/api/store/sync-master', {
        token: owner.token,
      });
      assert.equal(sync3.status, 200);
      assert.deepEqual(sync3.body.data.summary, {
        addedCount: 1,
        updatedBarcodesCount: 0,
        catalogVersion: 9,
        deactivatedMasterProductIds: [],
      });
      assert.ok(
        sync3.body.data.products.some((p) => p.masterProductId === m6.body.data._id),
        'Expected non-conflicting item to be inserted despite concurrent 11000 error on sibling op'
      );
    });
  });
});
