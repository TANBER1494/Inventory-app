import assert from 'node:assert/strict';
import http from 'node:http';
import { after, afterEach, describe, it, mock } from 'node:test';
import bcrypt from 'bcryptjs';
import express from 'express';
import { OAuth2Client } from 'google-auth-library';
import mongoose from 'mongoose';

// Configure test environment before importing app/env so Zod env parsing freezes test values.
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test_access_secret_1234567890_padded_32+';
process.env.JWT_ACCESS_EXPIRES_IN = '15m';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_1234567890_padded_32+';
process.env.JWT_REFRESH_EXPIRES_IN = '90d';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_test';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.ADMIN_EMAIL = 'Admin@Inventory.eg';

const { default: app } = await import('../src/app.js');
const { env } = await import('../src/config/env.js');
const { signAccessToken: signTestAccessToken, verifyRefreshToken } = await import(
  '../src/shared/utils/jwt.js'
);
const { RefreshSession } = await import('../src/modules/auth/refreshSession.model.js');
const { User } = await import('../src/modules/auth/user.model.js');
const { auth, createUserRateLimiter } = await import('../src/shared/middlewares/auth.js');
const { requireRole } = await import('../src/shared/middlewares/rbac.js');
const authService = await import('../src/modules/auth/auth.service.js');
const {
  googleSignupSchema,
  normalizeEgyptianPhone,
  phoneLoginSchema,
  resetPasswordSchema,
} = await import('../src/modules/auth/auth.validation.js');

/**
 * Creates in-memory mock Mongoose User and RefreshSession stores for unit and HTTP integration tests.
 */
function createInMemoryUserStore() {
  const records = new Map();
  const refreshSessions = new Map();

  function matchesSessionFilter(rec, filter = {}) {
    for (const [k, v] of Object.entries(filter)) {
      if (v === null) {
        if (rec[k] !== null && rec[k] !== undefined) return false;
      } else if (rec[k] instanceof mongoose.Types.ObjectId || v instanceof mongoose.Types.ObjectId) {
        if (String(rec[k]) !== String(v)) return false;
      } else if (rec[k] !== v) {
        return false;
      }
    }
    return true;
  }

  function wrapSession(raw) {
    if (!raw) return null;
    const doc = new RefreshSession(raw);
    doc._id = raw._id;
    doc.isNew = false;
    doc.save = async function saveSessionMock() {
      const stored = {
        _id: doc._id,
        jti: doc.jti,
        familyId: doc.familyId,
        userId: doc.userId,
        expiresAt: doc.expiresAt,
        revokedAt: doc.revokedAt ?? null,
        userAgent: doc.userAgent ?? null,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      };
      refreshSessions.set(doc.jti, stored);
      return doc;
    };
    return doc;
  }

  function wrapDocument(raw) {
    if (!raw) return null;
    const doc = new User(raw);
    doc._id = raw._id;
    doc.isNew = false;

    doc.save = async function saveMock() {
      const stored = {
        _id: doc._id,
        googleId: doc.googleId,
        email: doc.email,
        phone: doc.phone,
        passwordHash: doc.passwordHash,
        storeName: doc.storeName,
        role: doc.role,
        lastSyncedCatalogVersion: doc.lastSyncedCatalogVersion,
        isActive: doc.isActive,
        createdAt: raw.createdAt || new Date(),
        updatedAt: new Date(),
      };
      records.set(doc._id.toString(), stored);
      return doc;
    };

    return doc;
  }

  function applyQuery(doc, projection = '') {
    if (!doc) return null;
    if (typeof projection === 'string') {
      if (!projection.includes('+passwordHash') && !projection.includes('passwordHash')) {
        // Keep passwordHash accessible only when explicitly selected if needed
      }
    }
    return doc;
  }

  function wrapFindResult(record) {
    const result = wrapDocument(record);
    return {
      select(fields) {
        return Promise.resolve(applyQuery(result, fields));
      },
      then(onFulfilled, onRejected) {
        return Promise.resolve(result).then(onFulfilled, onRejected);
      },
    };
  }

  mock.method(User, 'findOne', (filter) => {
    let found = null;
    for (const rec of records.values()) {
      if (filter.$or) {
        const matchesOr = filter.$or.some((cond) =>
          Object.entries(cond).every(([k, v]) => rec[k] === v)
        );
        if (matchesOr) {
          found = rec;
          break;
        }
      } else {
        const matches = Object.entries(filter).every(([k, v]) => rec[k] === v);
        if (matches) {
          found = rec;
          break;
        }
      }
    }
    return wrapFindResult(found);
  });

  mock.method(User, 'findById', (id) => {
    const found = records.get(id?.toString()) || null;
    return wrapFindResult(found);
  });

  mock.method(User.prototype, 'save', async function savePrototypeMock() {
    if (!this._id) {
      this._id = new mongoose.Types.ObjectId();
    }
    const stored = {
      _id: this._id,
      googleId: this.googleId,
      email: this.email,
      phone: this.phone,
      passwordHash: this.passwordHash,
      storeName: this.storeName,
      role: this.role,
      lastSyncedCatalogVersion: this.lastSyncedCatalogVersion,
      isActive: this.isActive,
      createdAt: this.createdAt || new Date(),
      updatedAt: new Date(),
    };
    records.set(this._id.toString(), stored);
    return this;
  });

  mock.method(RefreshSession, 'findOne', async (filter = {}) => {
    for (const rec of refreshSessions.values()) {
      if (matchesSessionFilter(rec, filter)) {
        return wrapSession(rec);
      }
    }
    return null;
  });

  mock.method(RefreshSession, 'findOneAndUpdate', async (filter = {}, update = {}) => {
    for (const rec of refreshSessions.values()) {
      if (matchesSessionFilter(rec, filter)) {
        if (update.$set) {
          Object.assign(rec, update.$set);
        }
        rec.updatedAt = new Date();
        return wrapSession(rec);
      }
    }
    return null;
  });

  mock.method(RefreshSession, 'updateOne', async (filter = {}, update = {}) => {
    for (const rec of refreshSessions.values()) {
      if (matchesSessionFilter(rec, filter)) {
        if (update.$set) {
          Object.assign(rec, update.$set);
        }
        rec.updatedAt = new Date();
        return { matchedCount: 1, modifiedCount: 1 };
      }
    }
    return { matchedCount: 0, modifiedCount: 0 };
  });

  mock.method(RefreshSession, 'updateMany', async (filter = {}, update = {}) => {
    let count = 0;
    for (const rec of refreshSessions.values()) {
      if (matchesSessionFilter(rec, filter)) {
        if (update.$set) {
          Object.assign(rec, update.$set);
        }
        rec.updatedAt = new Date();
        count += 1;
      }
    }
    return { matchedCount: count, modifiedCount: count };
  });

  mock.method(RefreshSession.prototype, 'save', async function saveRefreshProto() {
    if (!this._id) {
      this._id = new mongoose.Types.ObjectId();
    }
    if (refreshSessions.has(this.jti)) {
      const err = new Error('Duplicate jti');
      err.code = 11000;
      throw err;
    }
    const stored = {
      _id: this._id,
      jti: this.jti,
      familyId: this.familyId,
      userId: this.userId,
      expiresAt: this.expiresAt,
      revokedAt: this.revokedAt ?? null,
      userAgent: this.userAgent ?? null,
      createdAt: this.createdAt || new Date(),
      updatedAt: new Date(),
    };
    refreshSessions.set(this.jti, stored);
    return this;
  });

  records.refreshSessions = refreshSessions;
  return records;
}

/**
 * Sends an HTTP request to a running local test server.
 */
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

describe('Auth & RBAC verification suite', () => {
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

  describe('env & validation schemas', () => {
    it('normalizes ADMIN_EMAIL to lowercase trimmed', () => {
      assert.equal(env.ADMIN_EMAIL, 'admin@inventory.eg');
    });

    it('validates and normalizes Egyptian mobile numbers', () => {
      assert.equal(normalizeEgyptianPhone('+20 101-234-5678'), '01012345678');
      assert.equal(normalizeEgyptianPhone('00201112345678'), '01112345678');
      assert.equal(normalizeEgyptianPhone('201212345678'), '01212345678');

      const parsed = googleSignupSchema.body.parse({
        idToken: 'tok_123',
        storeName: '  Al-Nour Mart  ',
        phone: '+20 155 123 4567',
        password: 'secret12',
      });
      assert.equal(parsed.storeName, 'Al-Nour Mart');
      assert.equal(parsed.phone, '01551234567');
    });

    it('rejects invalid phone, short password, and short storeName', () => {
      assert.throws(() =>
        googleSignupSchema.body.parse({
          idToken: 'tok_123',
          storeName: 'A',
          phone: '01312345678',
          password: '123',
        })
      );

      assert.throws(() =>
        phoneLoginSchema.body.parse({ phone: '12345', password: 'secret' })
      );

      assert.throws(() =>
        resetPasswordSchema.body.parse({ idToken: 'tok', newPassword: '12345' })
      );
    });
  });

  describe('auth & rbac middlewares', () => {
    it('rejects missing, malformed, expired, and inactive tokens with 401', async () => {
      const runAuth = (headers) =>
        new Promise((resolve) => {
          const req = { headers };
          auth(req, {}, (err) => resolve({ req, err }));
        });

      const missing = await runAuth({});
      assert.equal(missing.err.statusCode, 401);

      const badPrefix = await runAuth({ authorization: 'Basic abc' });
      assert.equal(badPrefix.err.statusCode, 401);

      const invalidJwt = await runAuth({ authorization: 'Bearer not.a.jwt' });
      assert.equal(invalidJwt.err.statusCode, 401);

      const expiredJwt = signTestAccessToken({ sub: new mongoose.Types.ObjectId().toString() }, { expiresIn: -10 });
      const expired = await runAuth({ authorization: `Bearer ${expiredJwt}` });
      assert.equal(expired.err.statusCode, 401);

      const store = createInMemoryUserStore();
      const userId = new mongoose.Types.ObjectId();
      store.set(userId.toString(), {
        _id: userId,
        googleId: 'g-inactive',
        email: 'inactive@store.eg',
        phone: '01000000001',
        passwordHash: 'hash',
        storeName: 'Closed Store',
        role: 'OWNER',
        isActive: false,
      });

      const inactiveToken = signTestAccessToken({ sub: userId.toString() });
      const inactive = await runAuth({ authorization: `Bearer ${inactiveToken}` });
      assert.equal(inactive.err.statusCode, 401);
    });

    it('attaches req.user for active users and enforces requireRole with 403', async () => {
      const store = createInMemoryUserStore();
      const userId = new mongoose.Types.ObjectId();
      store.set(userId.toString(), {
        _id: userId,
        googleId: 'g-active',
        email: 'owner@store.eg',
        phone: '01000000002',
        passwordHash: 'hash',
        storeName: 'Sunrise Market',
        role: 'OWNER',
        isActive: true,
      });

      const token = signTestAccessToken({ sub: userId.toString(), role: 'OWNER' });
      const authResult = await new Promise((resolve) => {
        const req = { headers: { authorization: `Bearer ${token}` } };
        auth(req, {}, (err) => resolve({ req, err }));
      });

      assert.equal(authResult.err, undefined);
      assert.deepEqual(authResult.req.user, {
        _id: userId,
        id: userId.toString(),
        role: 'OWNER',
        storeName: 'Sunrise Market',
      });

      const forbiddenErr = await new Promise((resolve) => {
        requireRole('ADMIN')(authResult.req, {}, resolve);
      });
      assert.equal(forbiddenErr.statusCode, 403);

      const allowedErr = await new Promise((resolve) => {
        requireRole('OWNER', 'ADMIN')(authResult.req, {}, resolve);
      });
      assert.equal(allowedErr, undefined);
    });

    it('isolates authenticated rate limit buckets per req.user._id even on the same IP', async () => {
      const limiter = createUserRateLimiter({
        windowMs: 60_000,
        limit: 2,
        skip: () => false,
      });

      const user1Id = new mongoose.Types.ObjectId();
      const user2Id = new mongoose.Types.ObjectId();

      const testApp = express();
      testApp.use((req, _res, next) => {
        const uid = req.headers['x-test-user-id'];
        req.user = { _id: new mongoose.Types.ObjectId(uid), id: uid };
        next();
      });
      testApp.use(limiter);
      testApp.get('/ping', (_req, res) => res.status(200).json({ success: true }));

      const testServer = http.createServer(testApp);
      await new Promise((resolve) => testServer.listen(0, resolve));
      const testBaseUrl = `http://127.0.0.1:${testServer.address().port}`;

      try {
        const callAs = async (uid) => {
          const res = await fetch(`${testBaseUrl}/ping`, {
            headers: { 'x-test-user-id': uid.toString() },
          });
          return res.status;
        };

        assert.equal(await callAs(user1Id), 200);
        assert.equal(await callAs(user1Id), 200);
        assert.equal(await callAs(user1Id), 429);

        // Different user behind the exact same IP still has an independent rate-limit bucket
        assert.equal(await callAs(user2Id), 200);
        assert.equal(await callAs(user2Id), 200);
        assert.equal(await callAs(user2Id), 429);
      } finally {
        await new Promise((resolve) => testServer.close(resolve));
      }
    });
  });

  describe('RefreshSession schema indexes', () => {
    it('defines unique jti, indexed userId, and TTL index on expiresAt', () => {
      assert.equal(RefreshSession.schema.path('jti').options.unique, true);
      assert.equal(RefreshSession.schema.path('userId').options.index, true);

      const ttlIndex = RefreshSession.schema
        .indexes()
        .find(([fields, opts]) => fields.expiresAt === 1 && opts.expireAfterSeconds === 0);
      assert.ok(ttlIndex, 'Expected TTL index { expiresAt: 1 } with expireAfterSeconds: 0');
    });
  });

  describe('auth.service business logic', () => {
    it('rejects DEV_MOCK tokens outside development mode', async () => {
      mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => {
        throw new Error('Invalid token');
      });

      await assert.rejects(
        () => authService.verifyGoogleToken('DEV_MOCK:g123:user@example.com'),
        (err) => err.statusCode === 401
      );
    });

    it('assigns ADMIN role automatically when email matches ADMIN_EMAIL', async () => {
      const store = createInMemoryUserStore();
      mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
        getPayload: () => ({
          sub: 'google-admin-1',
          email: 'ADMIN@Inventory.eg',
          email_verified: true,
        }),
      }));

      const result = await authService.signupWithGoogle({
        idToken: 'valid-google-token',
        storeName: 'HQ Admin',
        phone: '01099999999',
        password: 'password123',
      });

      assert.equal(result.user.role, 'ADMIN');
      assert.equal(result.user.email, 'admin@inventory.eg');
      assert.equal(result.user.passwordHash, undefined);
      assert.equal(result.user.refreshTokenHash, undefined);

      const stored = Array.from(store.values())[0];
      assert.equal(await bcrypt.compare('password123', stored.passwordHash), true);
      assert.equal(store.refreshSessions.size, 1);
      const refreshPayload = verifyRefreshToken(result.tokens.refreshToken);
      const sessionRow = store.refreshSessions.get(refreshPayload.jti);
      assert.ok(sessionRow);
      assert.equal(sessionRow.userId.toString(), stored._id.toString());
      assert.equal(sessionRow.revokedAt, null);
    });

    it('returns 404 when Google user is verified but unregistered', async () => {
      createInMemoryUserStore();
      mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
        getPayload: () => ({
          sub: 'google-unregistered',
          email: 'newuser@store.eg',
          email_verified: true,
        }),
      }));

      await assert.rejects(
        () => authService.loginWithGoogle({ idToken: 'valid-token' }),
        (err) =>
          err.statusCode === 404 &&
          err.message ===
            'Google account verified, but no store is registered yet. Please complete signup.'
      );
    });

    it('detects refresh token reuse on one device token family without logging out other devices', async () => {
      const store = createInMemoryUserStore();
      mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
        getPayload: () => ({
          sub: 'google-owner-1',
          email: 'owner1@store.eg',
          email_verified: true,
        }),
      }));

      // Device A signs up
      const deviceA = await authService.signupWithGoogle(
        {
          idToken: 'valid-token',
          storeName: 'Owner Mart',
          phone: '01234567890',
          password: 'password123',
        },
        { userAgent: 'DeviceA/1.0' }
      );

      // Device B logs in concurrently
      const deviceB = await authService.loginWithPhone(
        { phone: '01234567890', password: 'password123' },
        { userAgent: 'DeviceB/2.0' }
      );

      const oldRefreshA = deviceA.tokens.refreshToken;
      const rotatedA = await authService.refreshTokens(
        { refreshToken: oldRefreshA },
        { userAgent: 'DeviceA/1.0' }
      );
      assert.notEqual(rotatedA.refreshToken, oldRefreshA);

      // Reusing oldRefreshA must trigger reuse detection and revoke Device A's token family
      await assert.rejects(
        () => authService.refreshTokens({ refreshToken: oldRefreshA }),
        (err) => err.statusCode === 401
      );

      // Even Device A's newer rotated token must now fail because Device A's family was revoked
      await assert.rejects(
        () => authService.refreshTokens({ refreshToken: rotatedA.refreshToken }),
        (err) => err.statusCode === 401
      );

      // Device B's session must remain active and refreshable
      const rotatedB = await authService.refreshTokens({
        refreshToken: deviceB.tokens.refreshToken,
      });
      assert.ok(rotatedB.accessToken);
      assert.ok(rotatedB.refreshToken);

      const activeSessions = Array.from(store.refreshSessions.values()).filter(
        (s) => s.revokedAt === null
      );
      assert.equal(activeSessions.length, 1);
      assert.equal(activeSessions[0].userAgent, 'DeviceB/2.0');
    });
  });

  describe('Express /api/auth HTTP integration (and test-safe rate limiter)', () => {
    it('completes full signup -> login -> refresh -> reset-password -> me -> logout flow without 429', async () => {
      const store = createInMemoryUserStore();
      mock.method(OAuth2Client.prototype, 'verifyIdToken', async (opts) => ({
        getPayload: () => {
          if (opts.idToken === 'google-unregistered') {
            return {
              sub: 'google-missing',
              email: 'missing@store.eg',
              email_verified: true,
            };
          }
          return {
            sub: 'google-http-1',
            email: 'ShopOwner@Store.EG',
            email_verified: true,
          };
        },
      }));

      server = app.listen(0);
      const address = server.address();
      baseUrl = `http://127.0.0.1:${address.port}`;

      // 1. Signup
      const signupRes = await requestJson(baseUrl, 'POST', '/api/auth/google/signup', {
        body: {
          idToken: 'google-http-token',
          storeName: 'Cairo Corner',
          phone: '+20 101 111 2222',
          password: 'password123',
        },
      });
      assert.equal(signupRes.status, 201);
      assert.equal(signupRes.body.success, true);
      assert.equal(signupRes.body.data.user.role, 'OWNER');
      assert.equal(signupRes.body.data.user.email, 'shopowner@store.eg');
      assert.equal(signupRes.body.data.user.phone, '01011112222');

      // 2. Duplicate signup -> 409
      const dupRes = await requestJson(baseUrl, 'POST', '/api/auth/google/signup', {
        body: {
          idToken: 'google-http-token',
          storeName: 'Cairo Corner 2',
          phone: '01011112222',
          password: 'password123',
        },
      });
      assert.equal(dupRes.status, 409);

      // 3. Unregistered Google login -> 404
      const missingGoogleRes = await requestJson(baseUrl, 'POST', '/api/auth/google/login', {
        body: { idToken: 'google-unregistered' },
      });
      assert.equal(missingGoogleRes.status, 404);

      // 4. Google login -> 200
      const googleLoginRes = await requestJson(baseUrl, 'POST', '/api/auth/google/login', {
        body: { idToken: 'google-http-token' },
      });
      assert.equal(googleLoginRes.status, 200);

      // 5. Phone login -> 200
      const phoneLoginRes = await requestJson(baseUrl, 'POST', '/api/auth/login', {
        body: { phone: '01011112222', password: 'password123' },
      });
      assert.equal(phoneLoginRes.status, 200);
      const { accessToken, refreshToken } = phoneLoginRes.body.data.tokens;

      // 6. Refresh -> 200
      const refreshRes = await requestJson(baseUrl, 'POST', '/api/auth/refresh', {
        body: { refreshToken },
      });
      assert.equal(refreshRes.status, 200);
      assert.ok(refreshRes.body.data.accessToken);
      assert.ok(refreshRes.body.data.refreshToken);

      // 7. Reset password -> 200, then verify new password works
      const resetRes = await requestJson(baseUrl, 'POST', '/api/auth/reset-password', {
        body: { idToken: 'google-http-token', newPassword: 'newpassword456' },
      });
      assert.equal(resetRes.status, 200);
      const latestAccess = resetRes.body.data.tokens.accessToken;

      const reloginRes = await requestJson(baseUrl, 'POST', '/api/auth/login', {
        body: { phone: '01011112222', password: 'newpassword456' },
      });
      assert.equal(reloginRes.status, 200);

      // 8. GET /me -> 200
      const meRes = await requestJson(baseUrl, 'GET', '/api/auth/me', {
        token: reloginRes.body.data.tokens.accessToken,
      });
      assert.equal(meRes.status, 200);
      assert.equal(meRes.body.data.storeName, 'Cairo Corner');

      // 9a. POST /logout with a specific refreshToken revokes only that session
      const singleLogoutRes = await requestJson(baseUrl, 'POST', '/api/auth/logout', {
        token: reloginRes.body.data.tokens.accessToken,
        body: { refreshToken: reloginRes.body.data.tokens.refreshToken },
      });
      assert.equal(singleLogoutRes.status, 200);

      // Revoked device's refreshToken now fails
      const failedRefreshRes = await requestJson(baseUrl, 'POST', '/api/auth/refresh', {
        body: { refreshToken: reloginRes.body.data.tokens.refreshToken },
      });
      assert.equal(failedRefreshRes.status, 401);

      // Reset-password session is still active until all-sessions logout
      const resetSessionRefreshRes = await requestJson(baseUrl, 'POST', '/api/auth/refresh', {
        body: { refreshToken: resetRes.body.data.tokens.refreshToken },
      });
      assert.equal(resetSessionRefreshRes.status, 200);

      // 9b. POST /logout without refreshToken revokes all active sessions for req.user._id
      const logoutAllRes = await requestJson(baseUrl, 'POST', '/api/auth/logout', {
        token: latestAccess,
      });
      assert.equal(logoutAllRes.status, 200);
      const remainingActive = Array.from(store.refreshSessions.values()).filter(
        (s) => s.revokedAt === null
      );
      assert.equal(remainingActive.length, 0);

      // 10. Confirm > 15 auth requests in test mode do not trigger 429 rate limiting
      for (let i = 0; i < 12; i += 1) {
        const res = await requestJson(baseUrl, 'POST', '/api/auth/login', {
          body: { phone: '01011112222', password: 'wrongpassword' },
        });
        assert.equal(res.status, 401);
      }
    });
  });
});
