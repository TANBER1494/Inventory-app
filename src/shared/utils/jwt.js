import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';

export const JWT_ISSUER = 'inventory-app-backend';
export const JWT_AUDIENCE = 'inventory-app';
const JWT_ALGORITHM = 'HS256';

/**
 * Signs a short-lived access token (typ: 'access').
 *
 * @param {{ sub: string, role?: string }} claims
 * @param {import('jsonwebtoken').SignOptions} [options]
 * @returns {string}
 */
export function signAccessToken(claims, options = {}) {
  return jwt.sign({ ...claims, typ: 'access' }, env.JWT_ACCESS_SECRET, {
    algorithm: JWT_ALGORITHM,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: env.JWT_ACCESS_EXPIRES_IN,
    ...options,
  });
}

/**
 * Signs a refresh token (typ: 'refresh') with a unique jti.
 *
 * @param {{ sub: string }} claims
 * @returns {string}
 */
export function signRefreshToken(claims) {
  return jwt.sign({ ...claims, typ: 'refresh', jti: crypto.randomUUID() }, env.JWT_REFRESH_SECRET, {
    algorithm: JWT_ALGORITHM,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: env.JWT_REFRESH_EXPIRES_IN,
  });
}

function verifyToken(token, secret, typ) {
  const payload = jwt.verify(token, secret, {
    algorithms: [JWT_ALGORITHM],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
  if (payload?.typ !== typ) {
    throw new jwt.JsonWebTokenError('invalid token type');
  }
  return payload;
}

export function verifyAccessToken(token) {
  return verifyToken(token, env.JWT_ACCESS_SECRET, 'access');
}

export function verifyRefreshToken(token) {
  return verifyToken(token, env.JWT_REFRESH_SECRET, 'refresh');
}
