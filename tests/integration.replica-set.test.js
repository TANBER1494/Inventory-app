import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test_access_secret_1234567890_padded_32+';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_1234567890_padded_32+';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_replset_test';

const { User } = await import('../src/modules/auth/user.model.js');
const { RefreshSession } = await import('../src/modules/auth/refreshSession.model.js');
const { MasterProduct } = await import('../src/modules/catalog/masterProduct.model.js');
const { Counter } = await import('../src/modules/catalog/counter.model.js');
const { StoreProduct } = await import('../src/modules/store/storeProduct.model.js');
const { InventorySession } = await import('../src/modules/sessions/inventorySession.model.js');
const { PendingReview } = await import('../src/modules/admin/pendingReview.model.js');

const { finalizeSession } = await import('../src/modules/sessions/sessions.service.js');
const { syncMasterCatalog } = await import('../src/modules/store/store.service.js');
const { approvePendingReview } = await import('../src/modules/admin/admin.service.js');
const { CATALOG_VERSION_COUNTER_ID } = await import('../src/modules/catalog/catalog.service.js');

const ALL_MODELS = [
  User,
  RefreshSession,
  MasterProduct,
  Counter,
  StoreProduct,
  InventorySession,
  PendingReview,
];

let userSeq = 0;
async function createStoreUser(overrides = {}) {
  userSeq += 1;
  const suffix = String(userSeq).padStart(4, '0');
  return User.create({
    googleId: `replset-google-${suffix}-${crypto.randomUUID()}`,
    email: `store${suffix}-${crypto.randomUUID().slice(0, 8)}@example.com`,
    phone: `010${String(10000000 + userSeq).slice(-8)}`,
    passwordHash: '$2b$12$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
    storeName: `متجر اختبار ${suffix}`,
    role: 'OWNER',
    lastSyncedCatalogVersion: 0,
    isActive: true,
    ...overrides,
  });
}

describe('Real MongoDB Replica Set Integration Tests (L8)', () => {
  let replSet;

  before(async () => {
    replSet = await MongoMemoryReplSet.create({
      replSet: {
        count: 1,
        storageEngine: 'wiredTiger',
      },
    });

    await mongoose.connect(replSet.getUri());

    // Ensure collections and real partial unique / TTL indexes exist prior to
    // multi-document transactions.
    await Promise.all(
      ALL_MODELS.map(async (model) => {
        await model.createCollection();
        await model.syncIndexes();
      })
    );
  });

  beforeEach(async () => {
    await Promise.all(ALL_MODELS.map((model) => model.deleteMany({})));
  });

  after(async () => {
    mock.restoreAll();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    if (replSet) {
      await replSet.stop();
    }
  });

  it('handles concurrent finalizeSession calls from two stores submitting the same unknown barcode with submissionCount: 2', async () => {
    const [storeA, storeB] = await Promise.all([
      createStoreUser({ storeName: 'سوبر ماركت أ' }),
      createStoreUser({ storeName: 'سوبر ماركت ب' }),
    ]);

    const sharedUnknownBarcode = '6229998887771';

    const payloadA = {
      sessionUuid: crypto.randomUUID(),
      name: 'جرد متجر أ',
      startedAt: new Date('2026-11-29T01:00:00.000Z'),
      items: [{ tempId: 'tmp-a-1', quantity: 2 }],
      catalogUpdates: {
        priceUpdates: [],
        newProducts: [
          {
            tempId: 'tmp-a-1',
            name: 'شاي العروسة جديد أ',
            category: 'مشروبات',
            unit: 'علبة',
            barcodes: [sharedUnknownBarcode],
            costPricePiasters: 1500,
            sellingPricePiasters: 2000,
          },
        ],
        linkedBarcodes: [],
      },
    };

    const payloadB = {
      sessionUuid: crypto.randomUUID(),
      name: 'جرد متجر ب',
      startedAt: new Date('2026-11-29T01:00:00.000Z'),
      items: [{ tempId: 'tmp-b-1', quantity: 3 }],
      catalogUpdates: {
        priceUpdates: [],
        newProducts: [
          {
            tempId: 'tmp-b-1',
            name: 'شاي العروسة جديد ب',
            category: 'مشروبات',
            unit: 'علبة',
            barcodes: [sharedUnknownBarcode],
            costPricePiasters: 1600,
            sellingPricePiasters: 2100,
          },
        ],
        linkedBarcodes: [],
      },
    };

    const [resA, resB] = await Promise.all([
      finalizeSession(storeA._id.toString(), payloadA),
      finalizeSession(storeB._id.toString(), payloadB),
    ]);

    assert.equal(resA.created, true);
    assert.equal(resB.created, true);
    assert.equal(resA.session.totalCostPiasters, 3000);
    assert.equal(resB.session.totalCostPiasters, 4800);

    const reviews = await PendingReview.find({
      barcode: sharedUnknownBarcode,
      status: 'PENDING',
    }).lean();

    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].submissionCount, 2);
    assert.equal(reviews[0].submittedByStores.length, 2);

    const submittedStoreIds = new Set(reviews[0].submittedByStores.map((id) => String(id)));
    assert.ok(submittedStoreIds.has(String(storeA._id)));
    assert.ok(submittedStoreIds.has(String(storeB._id)));

    const suggestedNames = new Set(reviews[0].suggestedNames);
    assert.ok(suggestedNames.has('شاي العروسة جديد أ'));
    assert.ok(suggestedNames.has('شاي العروسة جديد ب'));

    // Also verify real TTL index on RefreshSession and partial unique index on PendingReview exist.
    const [refreshIndexes, reviewIndexes] = await Promise.all([
      RefreshSession.collection.indexes(),
      PendingReview.collection.indexes(),
    ]);
    assert.ok(
      refreshIndexes.some((idx) => idx.key?.expiresAt === 1 && idx.expireAfterSeconds === 0),
      'RefreshSession TTL index should exist'
    );
    assert.ok(
      reviewIndexes.some(
        (idx) =>
          idx.key?.barcode === 1 &&
          idx.unique === true &&
          idx.partialFilterExpression?.status === 'PENDING'
      ),
      'PendingReview partial unique index should exist'
    );
  });

  it('handles concurrent syncMasterCatalog calls for the same store with zero duplicate StoreProducts', async () => {
    const store = await createStoreUser({ lastSyncedCatalogVersion: 0 });

    await Counter.create({ _id: CATALOG_VERSION_COUNTER_ID, seq: 3 });
    await MasterProduct.insertMany([
      {
        name: 'حليب جهينة 1 لتر',
        category: 'ألبان',
        unit: 'علبة',
        barcodes: ['6221000001001'],
        catalogVersion: 1,
        isActive: true,
      },
      {
        name: 'زيت عافية 1 لتر',
        category: 'زيوت',
        unit: 'لتر',
        barcodes: ['6221000001002'],
        catalogVersion: 2,
        isActive: true,
      },
      {
        name: 'سكر أبيض سايب',
        category: 'بقالة',
        unit: 'كيلو',
        barcodes: [],
        catalogVersion: 3,
        isActive: true,
      },
    ]);

    const storeId = store._id.toString();
    const results = await Promise.all([
      syncMasterCatalog(storeId),
      syncMasterCatalog(storeId),
      syncMasterCatalog(storeId),
    ]);

    const storeProducts = await StoreProduct.find({ storeId: store._id }).lean();
    assert.equal(storeProducts.length, 3);

    const uniqueMasterIds = new Set(storeProducts.map((p) => String(p.masterProductId)));
    assert.equal(uniqueMasterIds.size, 3);

    const totalAddedAcrossConcurrentCalls = results.reduce(
      (sum, r) => sum + r.summary.addedCount,
      0
    );
    assert.equal(totalAddedAcrossConcurrentCalls, 3);

    for (const r of results) {
      assert.equal(r.summary.catalogVersion, 3);
      assert.equal(r.products.length, 3);
    }

    const updatedUser = await User.findById(store._id).lean();
    assert.equal(updatedUser.lastSyncedCatalogVersion, 3);
  });

  it('computes DB-authoritative prices after offline priceUpdates and records negative totalExpectedProfitPiasters on a loss', async () => {
    const store = await createStoreUser();

    const product = await StoreProduct.create({
      storeId: store._id,
      masterProductId: null,
      name: 'جبنة بيضاء',
      category: 'ألبان',
      unit: 'كيلو',
      barcodes: ['6221000002001'],
      costPricePiasters: 1000,
      sellingPricePiasters: 1500,
      isDeleted: false,
    });

    const payload = {
      sessionUuid: crypto.randomUUID(),
      name: 'جرد خسارة تسعير',
      startedAt: new Date('2026-11-29T01:10:00.000Z'),
      items: [
        {
          storeProductId: product._id.toString(),
          quantity: 2.5,
          // Client-supplied prices must be ignored in favor of authoritative DB prices.
          costPricePiasters: 1,
          sellingPricePiasters: 999999,
        },
      ],
      catalogUpdates: {
        priceUpdates: [
          {
            storeProductId: product._id.toString(),
            costPricePiasters: 2000,
            sellingPricePiasters: 1500,
          },
        ],
        newProducts: [],
        linkedBarcodes: [],
      },
    };

    const { session, created } = await finalizeSession(store._id.toString(), payload);

    assert.equal(created, true);
    assert.equal(session.items.length, 1);
    assert.equal(session.items[0].costPricePiasters, 2000);
    assert.equal(session.items[0].sellingPricePiasters, 1500);
    assert.equal(session.items[0].lineTotalCostPiasters, 5000);
    assert.equal(session.totalCostPiasters, 5000);
    // 2.5 * (1500 - 2000) = -1250 piasters expected loss.
    assert.equal(session.totalExpectedProfitPiasters, -1250);

    const [persistedProduct, persistedSession] = await Promise.all([
      StoreProduct.findById(product._id).lean(),
      InventorySession.findById(session._id).lean(),
    ]);
    assert.equal(persistedProduct.costPricePiasters, 2000);
    assert.equal(persistedProduct.sellingPricePiasters, 1500);
    assert.equal(persistedSession.totalCostPiasters, 5000);
    assert.equal(persistedSession.totalExpectedProfitPiasters, -1250);
    assert.equal(persistedSession.cashInDrawerPiasters, 0);
    assert.equal(persistedSession.receivablesPiasters, 0);
    assert.equal(persistedSession.payablesPiasters, 0);
    assert.equal(persistedSession.openingCapitalPiasters, null);
    assert.equal(persistedSession.netCurrentCapitalPiasters, 5000);
    assert.equal(persistedSession.netProfitOrLossPiasters, null);
  });

  it('persists financial reconciliation and signed net capital fields in MongoDB and hydrates legacy sessions cleanly', async () => {
    const store = await createStoreUser();
    const product = await StoreProduct.create({
      storeId: store._id,
      masterProductId: null,
      name: 'زيت عباد الشمس',
      category: 'زيوت',
      unit: 'لتر',
      barcodes: ['6221000003001'],
      costPricePiasters: 1000,
      sellingPricePiasters: 1300,
      isDeleted: false,
    });

    const { session, created } = await finalizeSession(store._id.toString(), {
      sessionUuid: crypto.randomUUID(),
      name: 'جرد تسوية مالية',
      startedAt: new Date('2026-11-29T02:00:00.000Z'),
      items: [{ storeProductId: product._id.toString(), quantity: 4 }], // totalCost = 4000
      cashInDrawerPiasters: 1500,
      receivablesPiasters: 500,
      payablesPiasters: 8000,
      openingCapitalPiasters: 1000,
    });

    assert.equal(created, true);
    assert.equal(session.netCurrentCapitalPiasters, -2000); // 4000 + 1500 + 500 - 8000
    assert.equal(session.netProfitOrLossPiasters, -3000); // -2000 - 1000

    const persisted = await InventorySession.findById(session._id).lean();
    assert.equal(persisted.cashInDrawerPiasters, 1500);
    assert.equal(persisted.receivablesPiasters, 500);
    assert.equal(persisted.payablesPiasters, 8000);
    assert.equal(persisted.openingCapitalPiasters, 1000);
    assert.equal(persisted.netCurrentCapitalPiasters, -2000);
    assert.equal(persisted.netProfitOrLossPiasters, -3000);

    // Insert a legacy session directly in MongoDB without the new financial fields
    const legacyId = new mongoose.Types.ObjectId();
    await InventorySession.collection.insertOne({
      _id: legacyId,
      sessionUuid: crypto.randomUUID(),
      storeId: store._id,
      name: 'جرد قديم قبل التحديث',
      status: 'COMPLETED',
      startedAt: new Date('2026-11-20T00:00:00.000Z'),
      completedAt: new Date('2026-11-20T01:00:00.000Z'),
      items: [
        {
          storeProductId: product._id,
          name: product.name,
          category: product.category,
          unit: product.unit,
          barcodes: product.barcodes,
          quantity: 3,
          costPricePiasters: 1000,
          sellingPricePiasters: 1300,
          lineTotalCostPiasters: 3000,
        },
      ],
      totalItemsCount: 1,
      totalCostPiasters: 3000,
      totalExpectedProfitPiasters: 900,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const hydratedLegacy = await InventorySession.findById(legacyId);
    assert.equal(hydratedLegacy.cashInDrawerPiasters, 0);
    assert.equal(hydratedLegacy.receivablesPiasters, 0);
    assert.equal(hydratedLegacy.payablesPiasters, 0);
    assert.equal(hydratedLegacy.openingCapitalPiasters, null);
    assert.equal(hydratedLegacy.netCurrentCapitalPiasters, 3000);
    assert.equal(hydratedLegacy.netProfitOrLossPiasters, null);
  });

  it('rolls back MasterProduct, Counter, and PendingReview atomically when approvePendingReview fails mid-transaction', async () => {
    const [admin, store] = await Promise.all([
      createStoreUser({ role: 'ADMIN', storeName: 'إدارة النظام' }),
      createStoreUser({ role: 'OWNER', storeName: 'متجر الإرسال' }),
    ]);

    await Counter.create({ _id: CATALOG_VERSION_COUNTER_ID, seq: 10 });

    const review = await PendingReview.create({
      barcode: '6225554443331',
      suggestedNames: ['بسكويت اختبار'],
      unit: 'علبة',
      category: 'حلويات',
      submittedByStores: [store._id],
      submissionCount: 1,
      status: 'PENDING',
    });

    // Inject a failure on PendingReview.prototype.save AFTER Counter increment and MasterProduct insert
    // have already executed inside the same ACID transaction.
    const saveMock = mock.method(PendingReview.prototype, 'save', async () => {
      throw new Error('Simulated mid-transaction failure during review approval');
    });

    try {
      await assert.rejects(
        () =>
          approvePendingReview(
            review._id.toString(),
            { name: 'بسكويت اختبار معتمد', category: 'حلويات', unit: 'علبة' },
            admin._id
          ),
        /Simulated mid-transaction failure during review approval/
      );
    } finally {
      saveMock.mock.restore();
    }

    const [leakedMaster, counterAfter, reviewAfter] = await Promise.all([
      MasterProduct.findOne({ barcodes: '6225554443331' }).lean(),
      Counter.findById(CATALOG_VERSION_COUNTER_ID).lean(),
      PendingReview.findById(review._id).lean(),
    ]);

    assert.equal(leakedMaster, null, 'MasterProduct insert must be rolled back');
    assert.equal(counterAfter.seq, 10, 'Counter catalogVersion increment must be rolled back');
    assert.equal(reviewAfter.status, 'PENDING', 'PendingReview status must remain PENDING');
    assert.equal(reviewAfter.resolvedMasterProductId, null);
    assert.equal(reviewAfter.reviewedBy, null);
    assert.equal(reviewAfter.reviewedAt, null);
  });
});
