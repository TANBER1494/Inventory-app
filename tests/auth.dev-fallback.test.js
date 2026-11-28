import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// Configure development environment without GOOGLE_CLIENT_ID to verify DEV_MOCK fallback.
process.env.NODE_ENV = 'development';
process.env.GOOGLE_CLIENT_ID = '';
process.env.JWT_ACCESS_SECRET = 'dev_access_secret_1234567890_padded_32+';
process.env.JWT_REFRESH_SECRET = 'dev_refresh_secret_1234567890_padded_32+';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_dev';

const { verifyGoogleToken } = await import('../src/modules/auth/auth.service.js');

describe('Development DEV_MOCK Google token fallback', () => {
  it('parses DEV_MOCK:<googleId>:<email> and lowercases email when GOOGLE_CLIENT_ID is empty', async () => {
    const result = await verifyGoogleToken('DEV_MOCK:mock-google-123:Owner@Store.EG');
    assert.deepEqual(result, {
      googleId: 'mock-google-123',
      email: 'owner@store.eg',
    });
  });

  it('rejects malformed DEV_MOCK tokens with 401', async () => {
    await assert.rejects(
      () => verifyGoogleToken('DEV_MOCK:only-id-no-email'),
      (err) => err.statusCode === 401
    );
  });
});
