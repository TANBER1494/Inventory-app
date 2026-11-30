import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test_access_secret_1234567890_padded_32+';
process.env.JWT_ACCESS_EXPIRES_IN = '15m';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_1234567890_padded_32+';
process.env.JWT_REFRESH_EXPIRES_IN = '90d';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_admin_upgrade_test';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.ADMIN_EMAIL = 'admin@inventory.eg';

const { default: app } = await import('../src/app.js');
const { default: firebaseConfig } = await import('../src/config/firebase.js');
const { signAccessToken } = await import('../src/shared/utils/jwt.js');
const { User } = await import('../src/modules/auth/user.model.js');
const { RefreshSession } = await import('../src/modules/auth/refreshSession.model.js');
const { Counter } = await import('../src/modules/catalog/counter.model.js');
const { MasterProduct } = await import('../src/modules/catalog/masterProduct.model.js');
const { CATALOG_VERSION_COUNTER_ID } = await import('../src/modules/catalog/catalog.service.js');
const { StoreProduct } = await import('../src/modules/store/storeProduct.model.js');
const { InventorySession } = await import('../src/modules/sessions/inventorySession.model.js');
const { PendingReview } = await import('../src/modules/admin/pendingReview.model.js');
const { Notification } = await import('../src/modules/notifications/notification.model.js');

const ALL_MODELS = [
  User,
  RefreshSession,
  Counter,
  MasterProduct,
  StoreProduct,
  InventorySession,
  PendingReview,
  Notification,
];

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  const suffix = String(userSeq).padStart(4, '0');
  const user = await User.create({
    googleId: `upgrade-google-${suffix}-${crypto.randomUUID()}`,
    email: `store${suffix}@inventory.eg`,
    phone: `010${String(20000000 + userSeq).slice(-8)}`,
    passwordHash: '$2b$12$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
    storeName: `متجر اختبار ${suffix}`,
    role: 'OWNER',
    lastSyncedCatalogVersion: 0,
    isActive: true,
    ...overrides,
  });

  const token = signAccessToken({ sub: user._id.toString(), role: user.role });
  return { user, token };
}

async function requestJson(baseUrl, method, path, { token, body } = {}) {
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

describe('Admin Stores Directory, Store-Attributed Pending Reviews & Persistent Multi-Type Notifications', () => {
  let replSet;
  let server;
  let baseUrl;

  before(async () => {
    replSet = await MongoMemoryReplSet.create({
      replSet: {
        count: 1,
        storageEngine: 'wiredTiger',
      },
    });

    await mongoose.connect(replSet.getUri());

    await Promise.all(
      ALL_MODELS.map(async (model) => {
        await model.createCollection();
        await model.syncIndexes();
      })
    );

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    await Promise.all(ALL_MODELS.map((model) => model.deleteMany({})));
    mock.method(firebaseConfig, 'isFirebaseConfigured', () => false);
    mock.method(firebaseConfig, 'getFirebaseMessaging', () => null);
  });

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    mock.restoreAll();
    if (server) {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      });
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    if (replSet) {
      await replSet.stop();
    }
  });

  describe('Multi-type Admin Broadcast Persistence & FCM Payload (POST /api/admin/broadcast-update)', () => {
    it('persists CATALOG_UPDATE, APP_UPDATE, and SINGLE_STORE GENERAL notifications and sends expected FCM data', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'admin@inventory.eg',
        storeName: 'الإدارة المركزية',
      });
      const storeA = await createUser({ storeName: 'سوبر ماركت النور' });
      const storeB = await createUser({ storeName: 'بقالة السلام' });

      await Counter.create({ _id: CATALOG_VERSION_COUNTER_ID, seq: 12 });

      // Non-admin is forbidden
      const forbidden = await requestJson(baseUrl, 'POST', '/api/admin/broadcast-update', {
        token: storeA.token,
        body: { title: 'Test', body: 'Blocked' },
      });
      assert.equal(forbidden.status, 403);

      // 1. Backward-compatible CATALOG_UPDATE (simulated FCM when Firebase unconfigured)
      const catalogRes = await requestJson(baseUrl, 'POST', '/api/admin/broadcast-update', {
        token: admin.token,
        body: {
          title: 'تحديث كتالوج المنتجات',
          body: 'تمت إضافة 25 منتج جديد',
        },
      });
      assert.equal(catalogRes.status, 200);
      assert.equal(catalogRes.body.data.simulated, true);
      assert.equal(catalogRes.body.data.topic, 'catalog_updates');
      assert.equal(catalogRes.body.data.type, 'CATALOG_UPDATE');
      assert.equal(catalogRes.body.data.targetScope, 'ALL_STORES');
      assert.equal(catalogRes.body.data.targetStoreId, null);
      assert.equal(catalogRes.body.data.catalogVersion, 12);
      assert.equal(catalogRes.body.data.actionUrl, null);
      assert.ok(catalogRes.body.data.notificationId);

      // Stub live FCM messaging to inspect sent payloads
      const sentMessages = [];
      mock.method(firebaseConfig, 'isFirebaseConfigured', () => true);
      mock.method(firebaseConfig, 'getFirebaseMessaging', () => ({
        send: async (msg) => {
          sentMessages.push(msg);
          return `projects/test/messages/${sentMessages.length}`;
        },
      }));

      // 2. APP_UPDATE with actionUrl for ALL_STORES
      const appUpdateRes = await requestJson(baseUrl, 'POST', '/api/admin/broadcast-update', {
        token: admin.token,
        body: {
          type: 'APP_UPDATE',
          title: 'إصدار جديد للتطبيق v2.5',
          body: 'يرجى تحديث التطبيق للحصول على أحدث المزايا',
          actionUrl: 'https://play.google.com/store/apps/details?id=eg.inventory.app',
        },
      });
      assert.equal(appUpdateRes.status, 200);
      assert.equal(appUpdateRes.body.data.simulated, false);
      assert.equal(appUpdateRes.body.data.type, 'APP_UPDATE');
      assert.equal(appUpdateRes.body.data.catalogVersion, null);
      assert.equal(
        appUpdateRes.body.data.actionUrl,
        'https://play.google.com/store/apps/details?id=eg.inventory.app'
      );
      assert.equal(appUpdateRes.body.data.messageId, 'projects/test/messages/1');

      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].topic, 'catalog_updates');
      assert.deepEqual(sentMessages[0].data, {
        type: 'APP_UPDATE',
        notificationId: appUpdateRes.body.data.notificationId,
        catalogVersion: '',
        actionUrl: 'https://play.google.com/store/apps/details?id=eg.inventory.app',
      });

      // 3. GENERAL notification targeted to a SINGLE_STORE (storeA)
      const targetedRes = await requestJson(baseUrl, 'POST', '/api/admin/broadcast-update', {
        token: admin.token,
        body: {
          type: 'GENERAL',
          title: 'تنبيه خاص لمتجر النور',
          body: 'تمت مراجعة باركوداتك بنجاح',
          targetStoreId: storeA.user._id.toString(),
        },
      });
      assert.equal(targetedRes.status, 200);
      assert.equal(targetedRes.body.data.targetScope, 'SINGLE_STORE');
      assert.equal(targetedRes.body.data.targetStoreId, storeA.user._id.toString());
      assert.equal(targetedRes.body.data.topic, `store_${storeA.user._id.toString()}`);
      assert.equal(sentMessages.length, 2);
      assert.equal(sentMessages[1].topic, `store_${storeA.user._id.toString()}`);
      assert.deepEqual(sentMessages[1].data, {
        type: 'GENERAL',
        notificationId: targetedRes.body.data.notificationId,
        catalogVersion: '',
        actionUrl: '',
      });

      // 4. Rejects non-existent targetStoreId (404) and invalid actionUrl (400)
      const missingTarget = await requestJson(baseUrl, 'POST', '/api/admin/broadcast-update', {
        token: admin.token,
        body: {
          type: 'GENERAL',
          title: 'تنبيه',
          body: 'رسالة',
          targetStoreId: new mongoose.Types.ObjectId().toString(),
        },
      });
      assert.equal(missingTarget.status, 404);

      const badUrl = await requestJson(baseUrl, 'POST', '/api/admin/broadcast-update', {
        token: admin.token,
        body: {
          type: 'APP_UPDATE',
          title: 'تحديث',
          body: 'رابط غير صالح',
          actionUrl: 'javascript:alert(1)',
        },
      });
      assert.equal(badUrl.status, 400);

      // Verify all 3 valid notifications are persisted in MongoDB with createdBy = admin
      const persisted = await Notification.find({}).sort({ createdAt: 1 }).lean();
      assert.equal(persisted.length, 3);
      assert.equal(String(persisted[0].createdBy), admin.user._id.toString());
      assert.equal(persisted[0].type, 'CATALOG_UPDATE');
      assert.equal(persisted[0].catalogVersion, 12);
      assert.equal(persisted[1].type, 'APP_UPDATE');
      assert.equal(persisted[2].targetScope, 'SINGLE_STORE');
      assert.equal(String(persisted[2].targetStoreId), storeA.user._id.toString());
      assert.notEqual(String(persisted[2].targetStoreId), storeB.user._id.toString());
    });
  });

  describe('Authenticated User Notifications (/api/notifications)', () => {
    it('filters visibility per store, computes isRead & unreadCount, and supports read and read-all flows', async () => {
      const admin = await createUser({ role: 'ADMIN', email: 'admin2@inventory.eg' });
      const storeA = await createUser({ storeName: 'متجر أ' });
      const storeB = await createUser({ storeName: 'متجر ب' });

      // Create 3 notifications with distinct timestamps:
      // 1) ALL_STORES catalog update
      // 2) SINGLE_STORE for storeA
      // 3) SINGLE_STORE for storeB
      const notifAll = await Notification.create({
        title: 'تحديث عام',
        body: 'متاح للجميع',
        type: 'CATALOG_UPDATE',
        catalogVersion: 4,
        targetScope: 'ALL_STORES',
        targetStoreId: null,
        createdBy: admin.user._id,
        createdAt: new Date('2026-11-29T08:00:00Z'),
      });
      const notifStoreA = await Notification.create({
        title: 'رسالة خاصة أ',
        body: 'لمتجر أ فقط',
        type: 'GENERAL',
        targetScope: 'SINGLE_STORE',
        targetStoreId: storeA.user._id,
        createdBy: admin.user._id,
        createdAt: new Date('2026-11-29T09:00:00Z'),
      });
      const notifStoreB = await Notification.create({
        title: 'رسالة خاصة ب',
        body: 'لمتجر ب فقط',
        type: 'GENERAL',
        targetScope: 'SINGLE_STORE',
        targetStoreId: storeB.user._id,
        createdBy: admin.user._id,
        createdAt: new Date('2026-11-29T10:00:00Z'),
      });

      // Unauthenticated request -> 401
      const unauth = await requestJson(baseUrl, 'GET', '/api/notifications');
      assert.equal(unauth.status, 401);

      // storeA sees notifStoreA (newest) and notifAll, NOT notifStoreB
      const listA1 = await requestJson(baseUrl, 'GET', '/api/notifications?page=1&limit=20', {
        token: storeA.token,
      });
      assert.equal(listA1.status, 200);
      assert.equal(listA1.body.data.unreadCount, 2);
      assert.equal(listA1.body.data.pagination.total, 2);
      assert.deepEqual(
        listA1.body.data.items.map((n) => n._id),
        [notifStoreA._id.toString(), notifAll._id.toString()]
      );
      assert.equal(listA1.body.data.items[0].isRead, false);
      assert.equal(listA1.body.data.items[1].isRead, false);
      assert.equal('readByStores' in listA1.body.data.items[0], false);

      // storeA cannot mark storeB's private notification as read -> 404
      const foreignRead = await requestJson(
        baseUrl,
        'PATCH',
        `/api/notifications/${notifStoreB._id.toString()}/read`,
        { token: storeA.token }
      );
      assert.equal(foreignRead.status, 404);

      // storeA marks notifAll as read (and repeating is idempotent via $addToSet)
      const readOne = await requestJson(
        baseUrl,
        'PATCH',
        `/api/notifications/${notifAll._id.toString()}/read`,
        { token: storeA.token }
      );
      assert.equal(readOne.status, 200);
      assert.equal(readOne.body.data.isRead, true);
      assert.equal('readByStores' in readOne.body.data, false);

      const readOneRepeat = await requestJson(
        baseUrl,
        'PATCH',
        `/api/notifications/${notifAll._id.toString()}/read`,
        { token: storeA.token }
      );
      assert.equal(readOneRepeat.status, 200);

      const rawNotifAll = await Notification.findById(notifAll._id).lean();
      assert.equal(rawNotifAll.readByStores.length, 1);

      // storeA now has unreadCount 1; storeB still has unreadCount 2
      const listA2 = await requestJson(baseUrl, 'GET', '/api/notifications', {
        token: storeA.token,
      });
      assert.equal(listA2.body.data.unreadCount, 1);
      assert.equal(
        listA2.body.data.items.find((n) => n._id === notifAll._id.toString()).isRead,
        true
      );
      assert.equal(
        listA2.body.data.items.find((n) => n._id === notifStoreA._id.toString()).isRead,
        false
      );

      const listB1 = await requestJson(baseUrl, 'GET', '/api/notifications', {
        token: storeB.token,
      });
      assert.equal(listB1.body.data.unreadCount, 2);
      assert.deepEqual(
        listB1.body.data.items.map((n) => n._id),
        [notifStoreB._id.toString(), notifAll._id.toString()]
      );

      // storeA calls PATCH /api/notifications/read-all
      const readAllA = await requestJson(baseUrl, 'PATCH', '/api/notifications/read-all', {
        token: storeA.token,
      });
      assert.equal(readAllA.status, 200);
      assert.equal(readAllA.body.data.modifiedCount, 1);
      assert.equal(readAllA.body.data.unreadCount, 0);

      const listA3 = await requestJson(baseUrl, 'GET', '/api/notifications', {
        token: storeA.token,
      });
      assert.equal(listA3.body.data.unreadCount, 0);
      assert.ok(listA3.body.data.items.every((n) => n.isRead === true));

      // storeB's unreadCount remains 2 (storeA's read-all did not affect storeB)
      const listB2 = await requestJson(baseUrl, 'GET', '/api/notifications', {
        token: storeB.token,
      });
      assert.equal(listB2.body.data.unreadCount, 2);
    });
  });

  describe('Admin Stores Directory & Account Status Toggle (/api/admin/stores)', () => {
    it('lists stores with search, role filtering, accurate enriched counts, and toggles isActive safely', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'hq-admin@inventory.eg',
        phone: '01000000001',
        storeName: 'الإدارة',
      });
      const storeA = await createUser({
        role: 'OWNER',
        email: 'alnour@shop.eg',
        phone: '01112345678',
        storeName: 'سوبر ماركت النور',
        lastSyncedCatalogVersion: 7,
      });
      const storeB = await createUser({
        role: 'OWNER',
        email: 'elsalam@shop.eg',
        phone: '01298765432',
        storeName: 'بقالة السلام',
        lastSyncedCatalogVersion: 2,
      });

      // Seed active + soft-deleted products (linked to master catalog), sessions, and pending/resolved reviews for storeA
      const prod1 = await StoreProduct.create({
        storeId: storeA.user._id,
        masterProductId: new mongoose.Types.ObjectId(),
        name: 'لبن 1 لتر',
        barcodes: ['622000111'],
        costPricePiasters: 3000,
        isDeleted: false,
      });
      await StoreProduct.create({
        storeId: storeA.user._id,
        masterProductId: new mongoose.Types.ObjectId(),
        name: 'منتج ثاني',
        barcodes: ['622000222'],
        costPricePiasters: 1500,
        isDeleted: false,
      });
      await StoreProduct.create({
        storeId: storeA.user._id,
        name: 'منتج محذوف لا يحسب',
        barcodes: [],
        costPricePiasters: 500,
        isDeleted: true,
      });

      await InventorySession.create({
        sessionUuid: crypto.randomUUID(),
        storeId: storeA.user._id,
        name: 'جرد 1',
        startedAt: new Date(),
        items: [
          {
            storeProductId: prod1._id,
            name: prod1.name,
            quantity: 2,
            costPricePiasters: 3000,
            lineTotalCostPiasters: 6000,
          },
        ],
        totalItemsCount: 1,
        totalCostPiasters: 6000,
      });

      await PendingReview.create([
        {
          barcode: '622555111',
          suggestedNames: ['منتج قيد المراجعة 1'],
          submittedByStores: [storeA.user._id, storeB.user._id],
          submissionCount: 2,
          status: 'PENDING',
        },
        {
          barcode: '622555222',
          suggestedNames: ['منتج قيد المراجعة 2'],
          submittedByStores: [storeA.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622555333',
          suggestedNames: ['منتج مرفوض لا يحسب'],
          submittedByStores: [storeA.user._id],
          submissionCount: 1,
          status: 'REJECTED',
        },
      ]);

      // Non-admin is forbidden
      const forbidden = await requestJson(baseUrl, 'GET', '/api/admin/stores', {
        token: storeA.token,
      });
      assert.equal(forbidden.status, 403);

      // Default query returns OWNER accounts with enriched metrics
      const listRes = await requestJson(baseUrl, 'GET', '/api/admin/stores?page=1&limit=20&role=OWNER', {
        token: admin.token,
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.data.pagination.total, 2);
      assert.equal(listRes.body.data.items.length, 2);

      const enrichedA = listRes.body.data.items.find(
        (s) => s._id === storeA.user._id.toString()
      );
      const enrichedB = listRes.body.data.items.find(
        (s) => s._id === storeB.user._id.toString()
      );
      assert.ok(enrichedA);
      assert.ok(enrichedB);
      assert.equal(enrichedA.productsCount, 2);
      assert.equal(enrichedA.sessionsCount, 1);
      assert.equal(enrichedA.pendingReviewsCount, 2);
      assert.equal(enrichedA.lastSyncedCatalogVersion, 7);
      assert.equal(enrichedA.isActive, true);
      assert.ok(enrichedA.createdAt);
      assert.equal('passwordHash' in enrichedA, false);

      assert.equal(enrichedB.productsCount, 0);
      assert.equal(enrichedB.sessionsCount, 0);
      assert.equal(enrichedB.pendingReviewsCount, 1);
      assert.equal(enrichedB.lastSyncedCatalogVersion, 2);

      // Search by storeName, phone, and email
      const byName = await requestJson(
        baseUrl,
        'GET',
        `/api/admin/stores?search=${encodeURIComponent('النور')}`,
        { token: admin.token }
      );
      assert.equal(byName.status, 200);
      assert.equal(byName.body.data.items.length, 1);
      assert.equal(byName.body.data.items[0]._id, storeA.user._id.toString());

      const byPhone = await requestJson(baseUrl, 'GET', '/api/admin/stores?search=01298765432', {
        token: admin.token,
      });
      assert.equal(byPhone.status, 200);
      assert.equal(byPhone.body.data.items.length, 1);
      assert.equal(byPhone.body.data.items[0]._id, storeB.user._id.toString());

      const byEmail = await requestJson(baseUrl, 'GET', '/api/admin/stores?search=elsalam@shop.eg', {
        token: admin.token,
      });
      assert.equal(byEmail.status, 200);
      assert.equal(byEmail.body.data.items.length, 1);
      assert.equal(byEmail.body.data.items[0]._id, storeB.user._id.toString());

      // role=ALL includes ADMIN account too
      const allRoles = await requestJson(baseUrl, 'GET', '/api/admin/stores?role=ALL', {
        token: admin.token,
      });
      assert.equal(allRoles.status, 200);
      assert.equal(allRoles.body.data.pagination.total, 3);

      // Admin cannot self-deactivate -> 400
      const selfDeactivate = await requestJson(
        baseUrl,
        'PATCH',
        `/api/admin/stores/${admin.user._id.toString()}/status`,
        {
          token: admin.token,
          body: { isActive: false },
        }
      );
      assert.equal(selfDeactivate.status, 400);

      // Seed active RefreshSession for storeB and suspend storeB
      await RefreshSession.create({
        jti: crypto.randomUUID(),
        familyId: crypto.randomUUID(),
        userId: storeB.user._id,
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      });

      const suspendRes = await requestJson(
        baseUrl,
        'PATCH',
        `/api/admin/stores/${storeB.user._id.toString()}/status`,
        {
          token: admin.token,
          body: { isActive: false },
        }
      );
      assert.equal(suspendRes.status, 200);
      assert.equal(suspendRes.body.data.isActive, false);

      // Active RefreshSession was revoked and storeB is blocked from authenticated endpoints
      const revokedSessions = await RefreshSession.find({
        userId: storeB.user._id,
        revokedAt: { $ne: null },
      }).lean();
      assert.equal(revokedSessions.length, 1);

      const blockedMe = await requestJson(baseUrl, 'GET', '/api/auth/me', {
        token: storeB.token,
      });
      assert.equal(blockedMe.status, 401);

      // Reactivate storeB -> authenticated endpoints work again
      const reactivateRes = await requestJson(
        baseUrl,
        'PATCH',
        `/api/admin/stores/${storeB.user._id.toString()}/status`,
        {
          token: admin.token,
          body: { isActive: true },
        }
      );
      assert.equal(reactivateRes.status, 200);
      assert.equal(reactivateRes.body.data.isActive, true);

      const restoredMe = await requestJson(baseUrl, 'GET', '/api/auth/me', {
        token: storeB.token,
      });
      assert.equal(restoredMe.status, 200);

      // Unknown storeId -> 404
      const missingStore = await requestJson(
        baseUrl,
        'PATCH',
        `/api/admin/stores/${new mongoose.Types.ObjectId().toString()}/status`,
        {
          token: admin.token,
          body: { isActive: false },
        }
      );
      assert.equal(missingStore.status, 404);
    });
  });

  describe('Store-Attributed & Filterable Pending Reviews + POST /api/store/products Auto-Submission', () => {
    it('submits unknown barcodes from POST /api/store/products for OWNERs, skips ADMIN & known MasterProduct barcodes, and populates/filters pending reviews', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'admin3@inventory.eg',
        storeName: 'حساب الإدارة',
      });
      const storeA = await createUser({
        role: 'OWNER',
        email: 'store-a@shop.eg',
        phone: '01011112222',
        storeName: 'ماركت الأمل',
      });
      const storeB = await createUser({
        role: 'OWNER',
        email: 'store-b@shop.eg',
        phone: '01033334444',
        storeName: 'ماركت الخير',
      });

      await MasterProduct.create({
        name: 'منتج موجود بالماستر',
        category: 'مشروبات',
        unit: 'علبة',
        barcodes: ['622999000111'],
        catalogVersion: 1,
        isActive: true,
      });

      // 1. StoreA adds a product with 1 known master barcode + 1 unknown barcode
      const createA = await requestJson(baseUrl, 'POST', '/api/store/products', {
        token: storeA.token,
        body: {
          name: 'عصير تفاح طبيعي',
          category: 'مشروبات',
          unit: 'علبة',
          barcodes: ['622999000111', '622888000111'],
          costPricePiasters: 1000,
        },
      });
      assert.equal(createA.status, 201);

      // 2. StoreA adds a loose product (no barcodes) -> no PendingReview
      const createLoose = await requestJson(baseUrl, 'POST', '/api/store/products', {
        token: storeA.token,
        body: {
          name: 'سكر سايب',
          unit: 'كيلو',
          barcodes: [],
          costPricePiasters: 2500,
        },
      });
      assert.equal(createLoose.status, 201);

      // 3. StoreB adds the same unknown barcode + a second unique unknown barcode
      const createB = await requestJson(baseUrl, 'POST', '/api/store/products', {
        token: storeB.token,
        body: {
          name: 'عصير تفاح 1 لتر',
          category: 'مشروبات',
          unit: 'علبة',
          barcodes: ['622888000111', '622888000222'],
          costPricePiasters: 1100,
        },
      });
      assert.equal(createB.status, 201);

      // 4. ADMIN adds a product with an unknown barcode -> MUST NOT create PendingReview
      const createAdmin = await requestJson(baseUrl, 'POST', '/api/store/products', {
        token: admin.token,
        body: {
          name: 'منتج تجريبي للأدمن',
          barcodes: ['622777000999'],
          costPricePiasters: 500,
        },
      });
      assert.equal(createAdmin.status, 201);

      // Verify Admin GET /api/admin/pending-reviews returns populated store details
      const allPendingRes = await requestJson(baseUrl, 'GET', '/api/admin/pending-reviews', {
        token: admin.token,
      });
      assert.equal(allPendingRes.status, 200);
      assert.equal(allPendingRes.body.data.pagination.total, 2);

      // Sorted by submissionCount DESC: 622888000111 (2 stores) first, then 622888000222 (1 store)
      const [sharedReview, storeBOnlyReview] = allPendingRes.body.data.items;
      assert.equal(sharedReview.barcode, '622888000111');
      assert.equal(sharedReview.submissionCount, 2);
      assert.equal(sharedReview.submittedByStores.length, 2);

      // Populated store fields are present (storeName, phone, email) and sensitive fields absent
      const populatedStoreA = sharedReview.submittedByStores.find(
        (s) => s._id === storeA.user._id.toString()
      );
      const populatedStoreB = sharedReview.submittedByStores.find(
        (s) => s._id === storeB.user._id.toString()
      );
      assert.ok(populatedStoreA);
      assert.equal(populatedStoreA.storeName, 'ماركت الأمل');
      assert.equal(populatedStoreA.phone, '01011112222');
      assert.equal(populatedStoreA.email, 'store-a@shop.eg');
      assert.equal('passwordHash' in populatedStoreA, false);

      assert.ok(populatedStoreB);
      assert.equal(populatedStoreB.storeName, 'ماركت الخير');
      assert.equal(populatedStoreB.phone, '01033334444');
      assert.equal(populatedStoreB.email, 'store-b@shop.eg');

      assert.equal(storeBOnlyReview.barcode, '622888000222');
      assert.equal(storeBOnlyReview.submissionCount, 1);

      // Verify neither known master barcode nor admin-submitted barcode created a PendingReview
      const adminBarcodeReview = await PendingReview.findOne({ barcode: '622777000999' }).lean();
      const masterBarcodeReview = await PendingReview.findOne({ barcode: '622999000111' }).lean();
      assert.equal(adminBarcodeReview, null);
      assert.equal(masterBarcodeReview, null);

      // Filter GET /api/admin/pending-reviews?storeId=<storeA> -> only sharedReview (1 item)
      const filteredARes = await requestJson(
        baseUrl,
        'GET',
        `/api/admin/pending-reviews?storeId=${storeA.user._id.toString()}`,
        { token: admin.token }
      );
      assert.equal(filteredARes.status, 200);
      assert.equal(filteredARes.body.data.pagination.total, 1);
      assert.equal(filteredARes.body.data.items[0].barcode, '622888000111');

      // Filter GET /api/admin/pending-reviews?storeId=<storeB> -> both reviews (2 items)
      const filteredBRes = await requestJson(
        baseUrl,
        'GET',
        `/api/admin/pending-reviews?storeId=${storeB.user._id.toString()}`,
        { token: admin.token }
      );
      assert.equal(filteredBRes.status, 200);
      assert.equal(filteredBRes.body.data.pagination.total, 2);

      // Invalid storeId query param -> 400
      const invalidStoreIdRes = await requestJson(
        baseUrl,
        'GET',
        '/api/admin/pending-reviews?storeId=not-an-objectid',
        { token: admin.token }
      );
      assert.equal(invalidStoreIdRes.status, 400);
    });
  });

  describe('Pending Reviews Backfill & Bulk Approve (/api/admin/pending-reviews)', () => {
    it('backfills unlinked OWNER StoreProducts on GET /api/admin/pending-reviews and GET /api/admin/stores while skipping masters, rejected, deleted, loose, linked, and ADMIN products', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'backfill-admin@inventory.eg',
        storeName: 'الإدارة',
      });
      const storeA = await createUser({ role: 'OWNER', storeName: 'سوبر ماركت الأقصى' });
      const storeB = await createUser({ role: 'OWNER', storeName: 'بقالة التوحيد' });

      const knownMaster = await MasterProduct.create({
        name: 'منتج ماستر معروف',
        category: 'بقالة',
        unit: 'قطعة',
        barcodes: ['622100100100'],
        catalogVersion: 1,
        isActive: true,
      });

      // Previously rejected barcode must NOT be resurrected by backfill
      await PendingReview.create({
        barcode: '622999888777',
        suggestedNames: ['باركود مرفوض سابقاً'],
        submittedByStores: [storeA.user._id],
        submissionCount: 1,
        status: 'REJECTED',
      });

      // Directly seed legacy StoreProducts bypassing POST /api/store/products
      await StoreProduct.create([
        // 1. Eligible unlinked product in storeA (shared barcode with storeB + unique barcode)
        {
          storeId: storeA.user._id,
          masterProductId: null,
          name: 'شيبسي جبنة 10 جم',
          category: 'سناكس',
          unit: 'علبة',
          barcodes: ['622444000001', '622444000002'],
          costPricePiasters: 500,
          isDeleted: false,
        },
        // 2. Eligible unlinked product in storeB sharing 622444000001
        {
          storeId: storeB.user._id,
          masterProductId: null,
          name: 'شيبسي عائلي',
          category: 'سناكس',
          unit: 'علبة',
          barcodes: ['622444000001'],
          costPricePiasters: 550,
          isDeleted: false,
        },
        // 3. Unlinked product whose barcode already exists in MasterProduct -> skip
        {
          storeId: storeA.user._id,
          masterProductId: null,
          name: 'نسخة محلية لماستر',
          barcodes: ['622100100100'],
          costPricePiasters: 1000,
          isDeleted: false,
        },
        // 4. Unlinked product whose barcode was already REJECTED -> skip
        {
          storeId: storeA.user._id,
          masterProductId: null,
          name: 'باركود مرفوض',
          barcodes: ['622999888777'],
          costPricePiasters: 200,
          isDeleted: false,
        },
        // 5. Linked product (masterProductId != null) -> skip
        {
          storeId: storeA.user._id,
          masterProductId: knownMaster._id,
          name: 'منتج مربوط',
          barcodes: ['622444000099'],
          costPricePiasters: 900,
          isDeleted: false,
        },
        // 6. Soft-deleted product -> skip
        {
          storeId: storeA.user._id,
          masterProductId: null,
          name: 'منتج محذوف',
          barcodes: ['622444000088'],
          costPricePiasters: 400,
          isDeleted: true,
        },
        // 7. Loose product (empty barcodes) -> skip
        {
          storeId: storeA.user._id,
          masterProductId: null,
          name: 'سكر سايب',
          barcodes: [],
          costPricePiasters: 2500,
          isDeleted: false,
        },
        // 8. ADMIN-owned unlinked product -> skip
        {
          storeId: admin.user._id,
          masterProductId: null,
          name: 'منتج أدمن',
          barcodes: ['622444000077'],
          costPricePiasters: 100,
          isDeleted: false,
        },
      ]);

      // Calling GET /api/admin/stores first triggers automatic backfill and updates pendingReviewsCount
      const storesRes = await requestJson(baseUrl, 'GET', '/api/admin/stores?role=OWNER', {
        token: admin.token,
      });
      assert.equal(storesRes.status, 200);
      const storeARow = storesRes.body.data.items.find((s) => s._id === storeA.user._id.toString());
      const storeBRow = storesRes.body.data.items.find((s) => s._id === storeB.user._id.toString());
      assert.equal(storeARow.pendingReviewsCount, 2); // 622444000001 and 622444000002
      assert.equal(storeBRow.pendingReviewsCount, 1); // 622444000001

      // Add another legacy unlinked product after GET /api/admin/stores to also verify backfill on GET /api/admin/pending-reviews
      await StoreProduct.create({
        storeId: storeB.user._id,
        masterProductId: null,
        name: 'عصير مانجو قديم',
        category: 'مشروبات',
        unit: 'علبة',
        barcodes: ['622444000003'],
        costPricePiasters: 700,
        isDeleted: false,
      });

      const pendingRes = await requestJson(baseUrl, 'GET', '/api/admin/pending-reviews', {
        token: admin.token,
      });
      assert.equal(pendingRes.status, 200);
      assert.equal(pendingRes.body.data.pagination.total, 3);

      const barcodes = pendingRes.body.data.items.map((r) => r.barcode);
      assert.equal(barcodes[0], '622444000001');
      assert.equal(pendingRes.body.data.items[0].submissionCount, 2);
      assert.deepEqual(
        barcodes.slice(1).sort(),
        ['622444000002', '622444000003']
      );

      // Verify skipped barcodes did NOT become PENDING reviews
      const skippedPending = await PendingReview.find({
        status: 'PENDING',
        barcode: {
          $in: ['622100100100', '622999888777', '622444000099', '622444000088', '622444000077'],
        },
      }).lean();
      assert.equal(skippedPending.length, 0);
    });

    it('bulk-approves selected pending reviews inside a single transaction, increments catalogVersion once, and rolls back on failure', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'bulk-admin@inventory.eg',
        storeName: 'الإدارة',
      });
      const owner = await createUser({ role: 'OWNER', storeName: 'متجر السلام' });

      await Counter.create({ _id: CATALOG_VERSION_COUNTER_ID, seq: 10 });

      const [r1, r2, rRejected] = await PendingReview.create([
        {
          barcode: '622666000001',
          suggestedNames: ['مكرونة الملكة 400 جم'],
          category: 'بقالة',
          unit: 'علبة',
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622666000002',
          suggestedNames: ['صلصة هاينز 300 جم'],
          category: 'بقالة',
          unit: 'علبة',
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622666000003',
          suggestedNames: ['منتج مرفوض'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'REJECTED',
        },
      ]);

      // OWNER is forbidden (403)
      const forbidden = await requestJson(baseUrl, 'POST', '/api/admin/pending-reviews/bulk-approve', {
        token: owner.token,
        body: { reviewIds: [r1._id.toString()] },
      });
      assert.equal(forbidden.status, 403);

      // Empty reviewIds rejected with 400
      const emptyReq = await requestJson(baseUrl, 'POST', '/api/admin/pending-reviews/bulk-approve', {
        token: admin.token,
        body: { reviewIds: [] },
      });
      assert.equal(emptyReq.status, 400);

      // Simulate mid-transaction failure on second review save -> entire batch + counter rolls back
      let saveCalls = 0;
      const origReviewSave = PendingReview.prototype.save;
      const failSecondSave = mock.method(PendingReview.prototype, 'save', async function (...args) {
        saveCalls += 1;
        if (saveCalls === 2) {
          throw new Error('Simulated bulk approve mid-tx failure');
        }
        return origReviewSave.apply(this, args);
      });

      const failedBulk = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-approve',
        {
          token: admin.token,
          body: { reviewIds: [r1._id.toString(), r2._id.toString()] },
        }
      );
      failSecondSave.mock.restore();
      assert.equal(failedBulk.status, 500);

      // Verify full atomic rollback
      assert.equal(await MasterProduct.countDocuments({}), 0);
      assert.equal((await Counter.findById(CATALOG_VERSION_COUNTER_ID).lean()).seq, 10);
      assert.equal((await PendingReview.findById(r1._id).lean()).status, 'PENDING');
      assert.equal((await PendingReview.findById(r2._id).lean()).status, 'PENDING');

      // Now run bulk-approve with r1, r2, already-rejected rRejected, and a missing ID
      const missingId = new mongoose.Types.ObjectId().toString();
      const bulkRes = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-approve',
        {
          token: admin.token,
          body: {
            reviewIds: [
              r1._id.toString(),
              r2._id.toString(),
              rRejected._id.toString(),
              missingId,
            ],
          },
        }
      );
      assert.equal(bulkRes.status, 200);
      assert.equal(bulkRes.body.data.approvedCount, 2);
      assert.equal(bulkRes.body.data.skippedCount, 2);
      assert.equal(bulkRes.body.data.catalogVersion, 11); // Incremented ONCE from 10 to 11
      assert.equal(bulkRes.body.data.masterProducts.length, 2);
      assert.ok(bulkRes.body.data.masterProducts.every((m) => m.catalogVersion === 11));

      const counterAfter = await Counter.findById(CATALOG_VERSION_COUNTER_ID).lean();
      assert.equal(counterAfter.seq, 11);

      const [updatedR1, updatedR2] = await Promise.all([
        PendingReview.findById(r1._id).lean(),
        PendingReview.findById(r2._id).lean(),
      ]);
      assert.equal(updatedR1.status, 'APPROVED');
      assert.equal(updatedR2.status, 'APPROVED');
      assert.equal(String(updatedR1.reviewedBy), admin.user._id.toString());
      assert.equal(String(updatedR2.reviewedBy), admin.user._id.toString());
      assert.ok(updatedR1.resolvedMasterProductId);
      assert.ok(updatedR2.resolvedMasterProductId);
    });

    it('auto-resolves duplicate barcodes against MasterProduct during list, single approve, and bulk-approve', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'autoresolve-admin@inventory.eg',
        storeName: 'الإدارة',
      });
      const owner = await createUser({ role: 'OWNER', storeName: 'متجر الوفاء' });

      await Counter.create({ _id: CATALOG_VERSION_COUNTER_ID, seq: 20 });

      const existingMaster1 = await MasterProduct.create({
        name: 'بيبسي 1 لتر',
        category: 'مشروبات',
        unit: 'لتر',
        barcodes: ['622500100100'],
        catalogVersion: 20,
        isActive: true,
      });
      const existingMaster2 = await MasterProduct.create({
        name: 'جهينة مانجو',
        category: 'مشروبات',
        unit: 'علبة',
        barcodes: ['622500100200'],
        catalogVersion: 20,
        isActive: true,
      });
      const existingMaster3 = await MasterProduct.create({
        name: 'أرز الضحى 1 كجم',
        category: 'بقالة',
        unit: 'كيلو',
        barcodes: ['622500100300'],
        catalogVersion: 20,
        isActive: true,
      });

      // 1. listPendingReviews auto-resolves PENDING review whose barcode already exists in MasterProduct
      const [dupForList, freshForList] = await PendingReview.create([
        {
          barcode: '622500100100',
          suggestedNames: ['بيبسي قديم'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622500100999',
          suggestedNames: ['منتج جديد تماماً'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
      ]);

      const listRes = await requestJson(baseUrl, 'GET', '/api/admin/pending-reviews', {
        token: admin.token,
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.data.pagination.total, 1);
      assert.equal(listRes.body.data.items[0]._id, freshForList._id.toString());

      const resolvedByList = await PendingReview.findById(dupForList._id).lean();
      assert.equal(resolvedByList.status, 'APPROVED');
      assert.equal(
        String(resolvedByList.resolvedMasterProductId),
        existingMaster1._id.toString()
      );
      assert.ok(resolvedByList.reviewedAt);

      // 2. Single approvePendingReview auto-resolves when barcode already exists in MasterProduct
      const dupForSingleApprove = await PendingReview.create({
        barcode: '622500100200',
        suggestedNames: ['عصير مانجو'],
        submittedByStores: [owner.user._id],
        submissionCount: 1,
        status: 'PENDING',
      });

      const singleApproveRes = await requestJson(
        baseUrl,
        'POST',
        `/api/admin/pending-reviews/${dupForSingleApprove._id.toString()}/approve`,
        {
          token: admin.token,
          body: { name: 'اسم مقترح مكرر' },
        }
      );
      assert.equal(singleApproveRes.status, 200);
      assert.equal(singleApproveRes.body.data.review.status, 'APPROVED');
      assert.equal(
        singleApproveRes.body.data.review.resolvedMasterProductId,
        existingMaster2._id.toString()
      );
      assert.equal(singleApproveRes.body.data.masterProduct._id, existingMaster2._id.toString());
      // catalogVersion was NOT bumped because no new MasterProduct was created
      assert.equal((await Counter.findById(CATALOG_VERSION_COUNTER_ID).lean()).seq, 20);
      assert.equal(await MasterProduct.countDocuments({}), 3);

      // 3. bulkApprovePendingReviews auto-resolves both pre-existing MasterProduct barcodes
      //    AND duplicate barcodes created earlier inside the same bulk transaction
      const dupForBulkExisting = await PendingReview.create({
        barcode: '622500100300',
        suggestedNames: ['أرز الضحى'],
        submittedByStores: [owner.user._id],
        submissionCount: 1,
        status: 'PENDING',
      });

      // Simulate legacy duplicate PENDING reviews sharing the same new barcode inside one batch
      await PendingReview.collection.dropIndex('barcode_1');
      let sameBatchA;
      let sameBatchB;
      try {
        [sameBatchA, sameBatchB] = await PendingReview.create([
          {
            barcode: '622500100777',
            suggestedNames: ['بسكويت أهلاوي'],
            category: 'سناكس',
            unit: 'علبة',
            submittedByStores: [owner.user._id],
            submissionCount: 1,
            status: 'PENDING',
          },
          {
            barcode: '622500100777',
            suggestedNames: ['بسكويت أهلاوي مكرر'],
            category: 'سناكس',
            unit: 'علبة',
            submittedByStores: [owner.user._id],
            submissionCount: 1,
            status: 'PENDING',
          },
        ]);

        const bulkRes = await requestJson(
          baseUrl,
          'POST',
          '/api/admin/pending-reviews/bulk-approve',
          {
            token: admin.token,
            body: {
              reviewIds: [
                dupForBulkExisting._id.toString(),
                sameBatchA._id.toString(),
                sameBatchB._id.toString(),
              ],
            },
          }
        );

        assert.equal(bulkRes.status, 200);
        assert.equal(bulkRes.body.data.approvedCount, 3);
        assert.equal(bulkRes.body.data.skippedCount, 0);
        assert.equal(bulkRes.body.data.masterProducts.length, 1);
        assert.equal(bulkRes.body.data.catalogVersion, 21);

        const createdMasterId = bulkRes.body.data.masterProducts[0]._id;
        const [uExisting, uBatchA, uBatchB] = await Promise.all([
          PendingReview.findById(dupForBulkExisting._id).lean(),
          PendingReview.findById(sameBatchA._id).lean(),
          PendingReview.findById(sameBatchB._id).lean(),
        ]);

        assert.equal(uExisting.status, 'APPROVED');
        assert.equal(String(uExisting.resolvedMasterProductId), existingMaster3._id.toString());
        assert.equal(String(uExisting.reviewedBy), admin.user._id.toString());

        assert.equal(uBatchA.status, 'APPROVED');
        assert.equal(String(uBatchA.resolvedMasterProductId), createdMasterId);
        assert.equal(uBatchB.status, 'APPROVED');
        assert.equal(String(uBatchB.resolvedMasterProductId), createdMasterId);
        assert.equal(await MasterProduct.countDocuments({ barcodes: '622500100777' }), 1);
      } finally {
        await PendingReview.syncIndexes();
      }
    });

    it('bulk-rejects matching PENDING reviews atomically via POST /api/admin/pending-reviews/bulk-reject', async () => {
      const admin = await createUser({
        role: 'ADMIN',
        email: 'bulk-reject-admin@inventory.eg',
        storeName: 'الإدارة',
      });
      const owner = await createUser({ role: 'OWNER', storeName: 'متجر البركة' });

      const [p1, p2, p3, alreadyApproved, alreadyRejected] = await PendingReview.create([
        {
          barcode: '622800000001',
          suggestedNames: ['منتج غير صالح 1'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622800000002',
          suggestedNames: ['منتج غير صالح 2'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622800000003',
          suggestedNames: ['منتج غير صالح 3'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'PENDING',
        },
        {
          barcode: '622800000004',
          suggestedNames: ['منتج موافق عليه'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'APPROVED',
          resolvedMasterProductId: new mongoose.Types.ObjectId(),
        },
        {
          barcode: '622800000005',
          suggestedNames: ['منتج مرفوض سابقاً'],
          submittedByStores: [owner.user._id],
          submissionCount: 1,
          status: 'REJECTED',
          rejectionReason: 'سبب قديم',
        },
      ]);

      // OWNER is forbidden (403)
      const forbidden = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-reject',
        {
          token: owner.token,
          body: { reviewIds: [p1._id.toString()] },
        }
      );
      assert.equal(forbidden.status, 403);

      // Validation errors: empty array, > 100 items, and reason > 300 chars -> 400
      const emptyRes = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-reject',
        {
          token: admin.token,
          body: { reviewIds: [] },
        }
      );
      assert.equal(emptyRes.status, 400);

      const tooManyIds = Array.from({ length: 101 }, () =>
        new mongoose.Types.ObjectId().toString()
      );
      const tooManyRes = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-reject',
        {
          token: admin.token,
          body: { reviewIds: tooManyIds },
        }
      );
      assert.equal(tooManyRes.status, 400);

      const longReasonRes = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-reject',
        {
          token: admin.token,
          body: { reviewIds: [p1._id.toString()], reason: 'x'.repeat(301) },
        }
      );
      assert.equal(longReasonRes.status, 400);

      // Bulk reject p1, p2, alreadyApproved, alreadyRejected, and a missing ID with reason
      const missingId = new mongoose.Types.ObjectId().toString();
      const rejectWithReasonRes = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-reject',
        {
          token: admin.token,
          body: {
            reviewIds: [
              p1._id.toString(),
              p1._id.toString(),
              p2._id.toString(),
              alreadyApproved._id.toString(),
              alreadyRejected._id.toString(),
              missingId,
            ],
            reason: '  باركود غير صحيح  ',
          },
        }
      );
      assert.equal(rejectWithReasonRes.status, 200);
      assert.equal(rejectWithReasonRes.body.data.rejectedCount, 2);

      const [updatedP1, updatedP2, untouchedApproved, untouchedRejected] = await Promise.all([
        PendingReview.findById(p1._id).lean(),
        PendingReview.findById(p2._id).lean(),
        PendingReview.findById(alreadyApproved._id).lean(),
        PendingReview.findById(alreadyRejected._id).lean(),
      ]);

      assert.equal(updatedP1.status, 'REJECTED');
      assert.equal(String(updatedP1.reviewedBy), admin.user._id.toString());
      assert.ok(updatedP1.reviewedAt);
      assert.equal(updatedP1.rejectionReason, 'باركود غير صحيح');

      assert.equal(updatedP2.status, 'REJECTED');
      assert.equal(String(updatedP2.reviewedBy), admin.user._id.toString());
      assert.ok(updatedP2.reviewedAt);
      assert.equal(updatedP2.rejectionReason, 'باركود غير صحيح');

      // Already-resolved reviews remain untouched
      assert.equal(untouchedApproved.status, 'APPROVED');
      assert.equal(untouchedRejected.status, 'REJECTED');
      assert.equal(untouchedRejected.rejectionReason, 'سبب قديم');

      // Bulk reject p3 with omitted reason -> rejectionReason is null
      const rejectNoReasonRes = await requestJson(
        baseUrl,
        'POST',
        '/api/admin/pending-reviews/bulk-reject',
        {
          token: admin.token,
          body: { reviewIds: [p3._id.toString()] },
        }
      );
      assert.equal(rejectNoReasonRes.status, 200);
      assert.equal(rejectNoReasonRes.body.data.rejectedCount, 1);

      const updatedP3 = await PendingReview.findById(p3._id).lean();
      assert.equal(updatedP3.status, 'REJECTED');
      assert.equal(String(updatedP3.reviewedBy), admin.user._id.toString());
      assert.ok(updatedP3.reviewedAt);
      assert.equal(updatedP3.rejectionReason, null);
    });
  });

  describe('Catalog Sync Preview, Selective Sync & Admin Sync Notifications', () => {
    it('previews unlinked/new active MasterProducts without mutation, supports selective sync (including empty []), preserves store prices on link, and notifies active ADMINs', async () => {
      const admin1 = await createUser({
        role: 'ADMIN',
        email: 'sync-admin-1@inventory.eg',
        storeName: 'الأدمن الأول',
        isActive: true,
      });
      const admin2 = await createUser({
        role: 'ADMIN',
        email: 'sync-admin-2@inventory.eg',
        storeName: 'الأدمن الثاني',
        isActive: true,
      });
      const inactiveAdmin = await createUser({
        role: 'ADMIN',
        email: 'sync-admin-inactive@inventory.eg',
        storeName: 'أدمن غير نشط',
        isActive: false,
      });
      const storeA = await createUser({
        role: 'OWNER',
        storeName: 'سوبر ماركت الفجر',
        lastSyncedCatalogVersion: 0,
      });

      // Seed an ALL_STORES broadcast so we can verify ADMIN GET /api/notifications excludes it
      await Notification.create({
        title: 'إعلان لكل المتاجر',
        body: 'متاح للمتاجر فقط',
        type: 'CATALOG_UPDATE',
        catalogVersion: 1,
        targetScope: 'ALL_STORES',
        targetStoreId: null,
        createdBy: admin1.user._id,
      });

      // Seed master catalog products (3 active + 1 inactive)
      await Counter.create({ _id: CATALOG_VERSION_COUNTER_ID, seq: 4 });
      const [m1, m2, m3] = await MasterProduct.create([
        {
          name: 'لبن جهينة 1 لتر',
          category: 'ألبان',
          unit: 'لتر',
          barcodes: ['6227001001'],
          catalogVersion: 1,
          isActive: true,
        },
        {
          name: 'شاي العروسة 250 جم',
          category: 'بقالة',
          unit: 'علبة',
          barcodes: ['6227002001', '6227002002'],
          catalogVersion: 2,
          isActive: true,
        },
        {
          name: 'زيت ذرة عافية 1 لتر',
          category: 'زيوت',
          unit: 'لتر',
          barcodes: ['6227003001'],
          catalogVersion: 3,
          isActive: true,
        },
        {
          name: 'منتج موقوف',
          category: 'عام',
          unit: 'قطعة',
          barcodes: ['6227004001'],
          catalogVersion: 4,
          isActive: false,
        },
      ]);

      // StoreA already has a local unlinked product sharing barcode '6227002001' with custom prices
      const localTea = await StoreProduct.create({
        storeId: storeA.user._id,
        masterProductId: null,
        name: 'شاي العروسة - سعر المحل',
        category: 'مشروبات ساخنة',
        unit: 'علبة',
        barcodes: ['6227002001'],
        costPricePiasters: 4200,
        sellingPricePiasters: 4800,
        isDeleted: false,
      });

      // 1. GET /api/store/sync-master/preview returns all 3 active master products without mutating DB
      const preview1 = await requestJson(baseUrl, 'GET', '/api/store/sync-master/preview', {
        token: storeA.token,
      });
      assert.equal(preview1.status, 200);
      assert.equal(preview1.body.data.currentStoreVersion, 0);
      assert.equal(preview1.body.data.latestCatalogVersion, 4);
      assert.equal(preview1.body.data.items.length, 3);
      assert.deepEqual(
        preview1.body.data.items.map((p) => p._id).sort(),
        [m1._id.toString(), m2._id.toString(), m3._id.toString()].sort()
      );
      // Verify no mutation occurred
      assert.equal(await StoreProduct.countDocuments({ storeId: storeA.user._id }), 1);
      assert.equal((await User.findById(storeA.user._id).lean()).lastSyncedCatalogVersion, 0);

      // Stub live FCM messaging to verify admin topic pushes
      const sentFcmMessages = [];
      mock.method(firebaseConfig, 'isFirebaseConfigured', () => true);
      mock.method(firebaseConfig, 'getFirebaseMessaging', () => ({
        send: async (msg) => {
          sentFcmMessages.push(msg);
          return `projects/test/messages/${sentFcmMessages.length}`;
        },
      }));

      // 2. Selective sync selecting ONLY m1 (new insert) and m2 (link to existing localTea without overwriting prices)
      const syncSelective = await requestJson(baseUrl, 'POST', '/api/store/sync-master', {
        token: storeA.token,
        body: {
          selectedMasterProductIds: [m1._id.toString(), m2._id.toString()],
        },
      });
      assert.equal(syncSelective.status, 200);
      assert.equal(syncSelective.body.data.summary.addedCount, 1); // m1 inserted
      assert.equal(syncSelective.body.data.summary.updatedBarcodesCount, 1); // 6227002002 appended to localTea
      assert.equal(syncSelective.body.data.summary.catalogVersion, 4);

      // Store version updated to latestCatalogVersion (4)
      assert.equal((await User.findById(storeA.user._id).lean()).lastSyncedCatalogVersion, 4);

      // Verify localTea was linked to m2 WITHOUT overwriting custom name or prices, and gained barcode 6227002002
      const updatedLocalTea = await StoreProduct.findById(localTea._id).lean();
      assert.equal(String(updatedLocalTea.masterProductId), m2._id.toString());
      assert.equal(updatedLocalTea.name, 'شاي العروسة - سعر المحل');
      assert.equal(updatedLocalTea.costPricePiasters, 4200);
      assert.equal(updatedLocalTea.sellingPricePiasters, 4800);
      assert.deepEqual(updatedLocalTea.barcodes.sort(), ['6227002001', '6227002002']);

      // Verify m3 was NOT inserted
      const m3Store = await StoreProduct.findOne({
        storeId: storeA.user._id,
        masterProductId: m3._id,
      }).lean();
      assert.equal(m3Store, null);

      // 3. Verify STORE_SYNCED notifications & FCM pushes were created ONLY for active ADMINs (admin1 & admin2)
      assert.equal(sentFcmMessages.length, 2);
      const sentTopics = sentFcmMessages.map((m) => m.topic).sort();
      assert.deepEqual(
        sentTopics,
        [`store_${admin1.user._id.toString()}`, `store_${admin2.user._id.toString()}`].sort()
      );
      assert.equal(sentFcmMessages[0].notification.title, 'مزامنة كتالوج جديدة');
      assert.equal(
        sentFcmMessages[0].notification.body,
        'قام متجر سوبر ماركت الفجر بمزامنة الكتالوج (نسخة #4)'
      );
      assert.equal(sentFcmMessages[0].data.type, 'STORE_SYNCED');

      // Inactive admin did NOT receive a notification
      const inactiveAdminNotifs = await Notification.find({
        targetStoreId: inactiveAdmin.user._id,
      }).lean();
      assert.equal(inactiveAdminNotifs.length, 0);

      // 4. GET /api/notifications for ADMIN returns ONLY admin's SINGLE_STORE notifications (NOT ALL_STORES broadcast)
      const admin1NotifsRes = await requestJson(baseUrl, 'GET', '/api/notifications', {
        token: admin1.token,
      });
      assert.equal(admin1NotifsRes.status, 200);
      assert.equal(admin1NotifsRes.body.data.unreadCount, 1);
      assert.equal(admin1NotifsRes.body.data.items.length, 1);
      assert.equal(admin1NotifsRes.body.data.items[0].type, 'STORE_SYNCED');
      assert.equal(admin1NotifsRes.body.data.items[0].targetScope, 'SINGLE_STORE');
      assert.equal(admin1NotifsRes.body.data.items[0].targetStoreId, admin1.user._id.toString());
      assert.equal(admin1NotifsRes.body.data.items[0].title, 'مزامنة كتالوج جديدة');
      assert.equal(
        admin1NotifsRes.body.data.items[0].body,
        'قام متجر سوبر ماركت الفجر بمزامنة الكتالوج (نسخة #4)'
      );

      // StoreA calling GET /api/notifications still sees ALL_STORES broadcast and NOT admin1's STORE_SYNCED
      const storeANotifsRes = await requestJson(baseUrl, 'GET', '/api/notifications', {
        token: storeA.token,
      });
      assert.equal(storeANotifsRes.status, 200);
      assert.equal(storeANotifsRes.body.data.items.length, 1);
      assert.equal(storeANotifsRes.body.data.items[0].type, 'CATALOG_UPDATE');

      // 5. Subsequent full sync (no selectedMasterProductIds) does NOT force unselected m3 in because lastSyncedCatalogVersion == 4
      const syncNoOp = await requestJson(baseUrl, 'POST', '/api/store/sync-master', {
        token: storeA.token,
      });
      assert.equal(syncNoOp.status, 200);
      assert.equal(syncNoOp.body.data.summary.addedCount, 0);
      assert.equal(
        await StoreProduct.findOne({ storeId: storeA.user._id, masterProductId: m3._id }).lean(),
        null
      );

      // 6. Preview STILL shows m3 because m3 is not yet linked to storeA!
      const preview2 = await requestJson(baseUrl, 'GET', '/api/store/sync-master/preview', {
        token: storeA.token,
      });
      assert.equal(preview2.status, 200);
      assert.equal(preview2.body.data.currentStoreVersion, 4);
      assert.equal(preview2.body.data.latestCatalogVersion, 4);
      assert.equal(preview2.body.data.items.length, 1);
      assert.equal(preview2.body.data.items[0]._id, m3._id.toString());

      // 7. Admin adds a new MasterProduct m5 (catalogVersion: 5) -> store calls selective sync with empty []
      const m5Res = await requestJson(baseUrl, 'POST', '/api/catalog/master', {
        token: admin1.token,
        body: { name: 'نسكافيه كلاسيك', barcodes: ['6227005001'] },
      });
      assert.equal(m5Res.status, 201);
      assert.equal(m5Res.body.data.catalogVersion, 5);

      const syncEmpty = await requestJson(baseUrl, 'POST', '/api/store/sync-master', {
        token: storeA.token,
        body: { selectedMasterProductIds: [] },
      });
      assert.equal(syncEmpty.status, 200);
      assert.equal(syncEmpty.body.data.summary.addedCount, 0);
      assert.equal(syncEmpty.body.data.summary.catalogVersion, 5);
      assert.equal((await User.findById(storeA.user._id).lean()).lastSyncedCatalogVersion, 5);
      assert.equal(
        await StoreProduct.findOne({ storeId: storeA.user._id, masterProductId: m5Res.body.data._id }).lean(),
        null
      );

      // 8. Store explicitly selects m3 (even though m3.catalogVersion 3 <= lastSyncedCatalogVersion 5) -> m3 IS imported!
      const syncSelectM3 = await requestJson(baseUrl, 'POST', '/api/store/sync-master', {
        token: storeA.token,
        body: { selectedMasterProductIds: [m3._id.toString()] },
      });
      assert.equal(syncSelectM3.status, 200);
      assert.equal(syncSelectM3.body.data.summary.addedCount, 1);
      assert.ok(
        await StoreProduct.findOne({ storeId: storeA.user._id, masterProductId: m3._id }).lean()
      );

      // 9. ADMIN calling POST /api/store/sync-master does NOT trigger STORE_SYNCED notifications
      const notifCountBeforeAdminSync = await Notification.countDocuments({ type: 'STORE_SYNCED' });
      const adminSyncRes = await requestJson(baseUrl, 'POST', '/api/store/sync-master', {
        token: admin1.token,
        body: { selectedMasterProductIds: [] },
      });
      assert.equal(adminSyncRes.status, 200);
      assert.equal(
        await Notification.countDocuments({ type: 'STORE_SYNCED' }),
        notifCountBeforeAdminSync
      );

      // 10. Future-ready Notification.type enum values persist cleanly (SUBSCRIPTION_ALERT & ACCOUNT_ACTIVATION)
      const subAlert = await Notification.create({
        title: 'تنبيه اشتراك',
        body: 'ينتهي اشتراكك قريباً',
        type: 'SUBSCRIPTION_ALERT',
        targetScope: 'SINGLE_STORE',
        targetStoreId: storeA.user._id,
        createdBy: admin1.user._id,
      });
      const activationAlert = await Notification.create({
        title: 'تفعيل الحساب',
        body: 'تم تفعيل حساب متجرك بنجاح',
        type: 'ACCOUNT_ACTIVATION',
        targetScope: 'SINGLE_STORE',
        targetStoreId: storeA.user._id,
        createdBy: admin1.user._id,
      });
      assert.equal(subAlert.type, 'SUBSCRIPTION_ALERT');
      assert.equal(activationAlert.type, 'ACCOUNT_ACTIVATION');
    });
  });
});
