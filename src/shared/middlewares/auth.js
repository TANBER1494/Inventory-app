import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { User } from '../../modules/auth/user.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * Authenticates requests using a Bearer JWT access token and attaches req.user.
 */
export const auth = asyncHandler(async (req, _res, next) => {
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
    payload = jwt.verify(token, env.JWT_ACCESS_SECRET);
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
    id: user._id.toString(),
    role: user.role,
    storeName: user.storeName,
  };

  next();
});

export default auth;
