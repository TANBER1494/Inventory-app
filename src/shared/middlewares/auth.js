import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { env } from '../../config/env.js';
import { User } from '../../modules/auth/user.model.js';
import { ApiError } from '../utils/ApiError.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

/**
 * Builds a user-keyed rate limiter so authenticated users do not share IP buckets.
 *
 * @param {{ windowMs?: number, limit?: number, skip?: (req: import('express').Request) => boolean }} [options]
 * @returns {import('express-rate-limit').RateLimitRequestHandler}
 */
export function createUserRateLimiter(options = {}) {
  return rateLimit({
    windowMs: options.windowMs ?? FIFTEEN_MINUTES_MS,
    limit: options.limit ?? 300,
    keyGenerator: (req) =>
      req.user?._id ? `user:${req.user._id.toString()}` : ipKeyGenerator(req.ip),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: options.skip ?? (() => env.NODE_ENV === 'test'),
    message: {
      success: false,
      message: 'Too many requests, please try again later.',
    },
  });
}

export const authenticatedUserLimiter = createUserRateLimiter();

/**
 * Authenticates requests using a Bearer JWT access token, attaches req.user,
 * and applies the per-user rate limiter keyed by req.user._id.
 */
export const auth = asyncHandler(async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new ApiError(401, 'Authentication token is missing');
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    throw new ApiError(401, 'Authentication token is missing');
  }

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    throw new ApiError(401, 'Invalid or expired access token');
  }

  if (!payload?.sub) {
    throw new ApiError(401, 'Invalid access token payload');
  }

  const user = await User.findById(payload.sub).select('role storeName isActive');
  if (!user || user.isActive !== true) {
    throw new ApiError(401, 'User account is inactive or no longer exists');
  }

  req.user = {
    _id: user._id,
    id: user._id.toString(),
    role: user.role,
    storeName: user.storeName,
  };

  return authenticatedUserLimiter(req, res, next);
});

export default auth;
