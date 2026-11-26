import assert from 'node:assert/strict';
import http from 'node:http';
import { after, afterEach, describe, it, mock } from 'node:test';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

// Configure test environment before importing app/env so Zod env parsing freezes test values.
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test_access_secret_1234567890';
process.env.JWT_ACCESS_EXPIRES_IN = '15m';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_1234567890';
process.env.JWT_REFRESH_EXPIRES_IN = '90d';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_test';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.ADMIN_EMAIL = 'Admin@Inventory.eg';

const { default: app } = await import('../src/app.js');
const { env } = await import('../src/config/env.js');
const { User } = await import('../src/modules/auth/user.model.js');
const { auth } = await import('../src/shared/middlewares/auth.js');
const { requireRole } = await import('../src/shared/middlewares/rbac.js');
const authService = await import('../src/modules/auth/auth.service.js');
const {
  googleSignupSchema,
  normalizeEgyptianPhone,
  phoneLoginSchema,
  resetPasswordSchema,
} = await import('../src/modules/auth/auth.validation.js');

/**
 * Creates an in-memory mock Mongoose User store for unit and HTTP integration tests.
 */
function createInMemoryUserStore() {
  const records = new Map();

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
        refreshTokenHash: doc.refreshTokenHash,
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

  mock.method(User, 'findByIdAndUpdate', async (id, update) => {
    const rec = records.get(id?.toString());
    if (!rec) return null;
    if (update?.$unset?.refreshTokenHash) {
      delete rec.refreshTokenHash;
    }
    return wrapDocument(rec);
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
      refreshTokenHash: this.refreshTokenHash,
      lastSyncedCatalogVersion: this.lastSyncedCatalogVersion,
      isActive: this.isActive,
      createdAt: this.createdAt || new Date(),
      updatedAt: new Date(),
    };
    records.set(this._id.toString(), stored);
    return this;
  });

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

      const expiredJwt = jwt.sign(
        { sub: new mongoose.Types.ObjectId().toString() },
        env.JWT_ACCESS_SECRET,
        { expiresIn: -10 }
      );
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

      const inactiveToken = jwt.sign({ sub: userId.toString() }, env.JWT_ACCESS_SECRET);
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

      const token = jwt.sign({ sub: userId.toString(), role: 'OWNER' }, env.JWT_ACCESS_SECRET);
      const authResult = await new Promise((resolve) => {
        const req = { headers: { authorization: `Bearer ${token}` } };
        auth(req, {}, (err) => resolve({ req, err }));
      });

      assert.equal(authResult.err, undefined);
      assert.deepEqual(authResult.req.user, {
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
      assert.equal(stored.refreshTokenHash, authService.hashToken(result.tokens.refreshToken));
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

    it('detects refresh token reuse, clears refreshTokenHash, and throws 401', async () => {
      const store = createInMemoryUserStore();
      mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
        getPayload: () => ({
          sub: 'google-owner-1',
          email: 'owner1@store.eg',
          email_verified: true,
        }),
      }));

      const signup = await authService.signupWithGoogle({
        idToken: 'valid-token',
        storeName: 'Owner Mart',
        phone: '01234567890',
        password: 'password123',
      });

      const oldRefresh = signup.tokens.refreshToken;
      const rotated = await authService.refreshTokens({ refreshToken: oldRefresh });
      assert.notEqual(rotated.refreshToken, oldRefresh);

      // Reusing oldRefresh must trigger reuse detection and revoke session
      await assert.rejects(
        () => authService.refreshTokens({ refreshToken: oldRefresh }),
        (err) => err.statusCode === 401
      );

      const stored = Array.from(store.values())[0];
      assert.equal(stored.refreshTokenHash, undefined);

      // Even the newer rotated token should now fail because session was cleared
      await assert.rejects(
        () => authService.refreshTokens({ refreshToken: rotated.refreshToken }),
        (err) => err.statusCode === 401
      );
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

      // 9. POST /logout -> 200 and clears refreshTokenHash
      const logoutRes = await requestJson(baseUrl, 'POST', '/api/auth/logout', {
        token: latestAccess,
      });
      assert.equal(logoutRes.status, 200);
      const storedUser = Array.from(store.values())[0];
      assert.equal(storedUser.refreshTokenHash, undefined);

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
