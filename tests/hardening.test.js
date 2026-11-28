import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test_access_secret_1234567890_padded_32+';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_1234567890_padded_32+';
process.env.MONGODB_URI = 'mongodb://localhost:27017/inventory_app_test';

const { default: app } = await import('../src/app.js');
const { egpToPiasters } = await import('../src/shared/utils/money.js');
const jwtUtil = await import('../src/shared/utils/jwt.js');

const BASE_ENV = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  MONGODB_URI: 'mongodb://localhost:27017/x',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

function loadEnv(overrides) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/config/env.js')"], {
    cwd: process.cwd(),
    env: { ...BASE_ENV, ...overrides },
    encoding: 'utf8',
  });
}

describe('Batch 1 hardening', () => {
  let server;
  after(() => server?.close());

  it('egpToPiasters rounds half-up using exact decimal parsing', () => {
    assert.equal(egpToPiasters(1.005), 101);
    assert.equal(egpToPiasters('1.005'), 101);
    assert.equal(egpToPiasters(10.5), 1050);
    assert.equal(egpToPiasters(0.1), 10);
    assert.equal(egpToPiasters(19.99), 1999);
    assert.equal(egpToPiasters(1.004), 100);
    assert.equal(egpToPiasters(0), 0);
    assert.throws(() => egpToPiasters(-1));
    assert.throws(() => egpToPiasters('abc'));
  });

  it('jwt helpers enforce typ, issuer, audience and algorithm', () => {
    const access = jwtUtil.signAccessToken({ sub: 'u1', role: 'OWNER' });
    const refresh = jwtUtil.signRefreshToken({ sub: 'u1' });
    assert.equal(jwtUtil.verifyAccessToken(access).typ, 'access');
    assert.equal(jwtUtil.verifyRefreshToken(refresh).typ, 'refresh');

    const wrongTyp = jwt.sign({ sub: 'u1', typ: 'refresh' }, process.env.JWT_ACCESS_SECRET, {
      issuer: jwtUtil.JWT_ISSUER,
      audience: jwtUtil.JWT_AUDIENCE,
    });
    assert.throws(() => jwtUtil.verifyAccessToken(wrongTyp));

    const wrongIss = jwt.sign({ sub: 'u1', typ: 'access' }, process.env.JWT_ACCESS_SECRET, {
      issuer: 'evil',
      audience: jwtUtil.JWT_AUDIENCE,
    });
    assert.throws(() => jwtUtil.verifyAccessToken(wrongIss));

    const hs512 = jwt.sign({ sub: 'u1', typ: 'access' }, process.env.JWT_ACCESS_SECRET, {
      algorithm: 'HS512',
      issuer: jwtUtil.JWT_ISSUER,
      audience: jwtUtil.JWT_AUDIENCE,
    });
    assert.throws(() => jwtUtil.verifyAccessToken(hs512));
  });

  it('env rejects short/equal JWT secrets and wildcard CORS in production', () => {
    assert.equal(loadEnv({}).status, 0);
    assert.notEqual(loadEnv({ JWT_ACCESS_SECRET: 'short' }).status, 0);
    assert.notEqual(loadEnv({ JWT_REFRESH_SECRET: 'a'.repeat(32) }).status, 0);
    assert.notEqual(loadEnv({ NODE_ENV: 'production', CORS_ORIGIN: '*' }).status, 0);
    assert.equal(loadEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://a.com' }).status, 0);
  });

  it('GET /api/health returns 503 when DB is disconnected and sets X-Request-Id', async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const res = await fetch(`${base}/api/health`, { headers: { 'X-Request-Id': 'req-123' } });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('x-request-id'), 'req-123');
    assert.equal((await res.json()).success, false);

    const generated = await fetch(`${base}/api/health`);
    assert.match(generated.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  });
});
