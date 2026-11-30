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

      // Seed active + soft-deleted products, sessions, and pending/resolved reviews for storeA
      const prod1 = await StoreProduct.create({
        storeId: storeA.user._id,
        name: 'لبن 1 لتر',
        barcodes: ['622000111'],
        costPricePiasters: 3000,
        isDeleted: false,
      });
      await StoreProduct.create({
        storeId: storeA.user._id,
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
});
