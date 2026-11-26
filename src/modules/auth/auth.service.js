import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { User } from './user.model.js';

const BCRYPT_SALT_ROUNDS = 12;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Computes a SHA-256 hex digest for storing and verifying refresh tokens safely.
 *
 * @param {string} token
 * @returns {string}
 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Compares two hex-encoded digests in constant time.
 *
 * @param {string} expectedHash
 * @param {string} actualHash
 * @returns {boolean}
 */
function hashesMatch(expectedHash, actualHash) {
  const expectedBuf = Buffer.from(expectedHash, 'utf8');
  const actualBuf = Buffer.from(actualHash, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Issues signed Access and Refresh JWTs for a user.
 *
 * @param {import('mongoose').Document} user
 * @returns {{ accessToken: string, refreshToken: string }}
 */
function issueTokens(user) {
  const userId = user._id.toString();

  const accessToken = jwt.sign(
    { sub: userId, role: user.role },
    env.JWT_ACCESS_SECRET,
    { expiresIn: env.JWT_ACCESS_EXPIRES_IN }
  );

  const refreshToken = jwt.sign(
    { sub: userId, jti: crypto.randomUUID() },
    env.JWT_REFRESH_SECRET,
    { expiresIn: env.JWT_REFRESH_EXPIRES_IN }
  );

  return { accessToken, refreshToken };
}

/**
 * Issues rotated tokens, persists the refresh token hash on the user, and saves.
 *
 * @param {import('mongoose').Document} user
 * @returns {Promise<{ accessToken: string, refreshToken: string }>}
 */
async function rotateSessionTokens(user) {
  const tokens = issueTokens(user);
  user.refreshTokenHash = hashToken(tokens.refreshToken);
  await user.save();
  return tokens;
}

/**
 * Verifies a Google ID token via OAuth2Client, with an isolated development-only mock fallback.
 *
 * @param {string} idToken
 * @returns {Promise<{ googleId: string, email: string }>}
 */
export async function verifyGoogleToken(idToken) {
  if (!idToken || typeof idToken !== 'string') {
    throw new ApiError(401, 'Invalid Google token');
  }

  if (
    env.NODE_ENV === 'development' &&
    !env.GOOGLE_CLIENT_ID &&
    idToken.startsWith('DEV_MOCK:')
  ) {
    const parts = idToken.split(':');
    const googleId = parts[1]?.trim();
    const email = parts.slice(2).join(':').trim().toLowerCase();

    if (!googleId || !email || !EMAIL_REGEX.test(email)) {
      throw new ApiError(401, 'Invalid mock Google token format');
    }

    return { googleId, email };
  }

  if (!env.GOOGLE_CLIENT_ID) {
    throw new ApiError(500, 'Google OAuth is not configured');
  }

  let ticket;
  try {
    const client = new OAuth2Client(env.GOOGLE_CLIENT_ID);
    ticket = await client.verifyIdToken({
      idToken,
      audience: env.GOOGLE_CLIENT_ID,
    });
  } catch {
    throw new ApiError(401, 'Invalid or expired Google token');
  }

  const payload = ticket?.getPayload();
  if (!payload?.sub || !payload?.email || payload.email_verified === false) {
    throw new ApiError(401, 'Invalid or unverified Google account');
  }

  return {
    googleId: payload.sub,
    email: payload.email.trim().toLowerCase(),
  };
}

/**
 * Registers a new store owner (or bootstrap admin) using a verified Google token.
 *
 * @param {{ idToken: string, storeName: string, phone: string, password: string }} input
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function signupWithGoogle({ idToken, storeName, phone, password }) {
  const { googleId, email } = await verifyGoogleToken(idToken);

  const existingUser = await User.findOne({
    $or: [{ googleId }, { email }, { phone }],
  }).select('googleId email phone');

  if (existingUser) {
    throw new ApiError(
      409,
      'An account with this Google account, email, or phone number already exists'
    );
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
  const role = env.ADMIN_EMAIL && email === env.ADMIN_EMAIL ? 'ADMIN' : 'OWNER';

  const user = new User({
    googleId,
    email,
    phone,
    passwordHash,
    storeName,
    role,
  });

  const tokens = await rotateSessionTokens(user);
  return { user: user.toJSON(), tokens };
}

/**
 * Authenticates an existing user via Google ID token.
 *
 * @param {{ idToken: string }} input
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function loginWithGoogle({ idToken }) {
  const { googleId } = await verifyGoogleToken(idToken);

  const user = await User.findOne({ googleId });
  if (!user) {
    throw new ApiError(
      404,
      'Google account verified, but no store is registered yet. Please complete signup.'
    );
  }

  if (user.isActive !== true) {
    throw new ApiError(401, 'Account is deactivated');
  }

  const tokens = await rotateSessionTokens(user);
  return { user: user.toJSON(), tokens };
}

/**
 * Authenticates an existing active user via phone number and password.
 *
 * @param {{ phone: string, password: string }} input
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function loginWithPhone({ phone, password }) {
  const user = await User.findOne({ phone }).select('+passwordHash');
  if (!user) {
    throw new ApiError(401, 'Invalid phone number or password');
  }

  if (user.isActive !== true) {
    throw new ApiError(401, 'Account is deactivated');
  }

  const passwordMatches = await bcrypt.compare(password, user.passwordHash);
  if (!passwordMatches) {
    throw new ApiError(401, 'Invalid phone number or password');
  }

  const tokens = await rotateSessionTokens(user);
  return { user: user.toJSON(), tokens };
}

/**
 * Verifies a refresh token, checks against stored hash with reuse detection, and rotates tokens.
 *
 * @param {{ refreshToken: string }} input
 * @returns {Promise<{ accessToken: string, refreshToken: string }>}
 */
export async function refreshTokens({ refreshToken }) {
  let payload;
  try {
    payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET);
  } catch {
    throw new ApiError(401, 'Invalid or expired refresh token');
  }

  if (!payload?.sub) {
    throw new ApiError(401, 'Invalid refresh token payload');
  }

  const user = await User.findById(payload.sub).select('+refreshTokenHash');
  if (!user || user.isActive !== true) {
    throw new ApiError(401, 'User account is inactive or no longer exists');
  }

  const incomingHash = hashToken(refreshToken);
  if (!user.refreshTokenHash || !hashesMatch(user.refreshTokenHash, incomingHash)) {
    // Clear stored hash to revoke any active session when token reuse is detected.
    user.refreshTokenHash = undefined;
    await user.save();
    throw new ApiError(401, 'Invalid refresh token or token reuse detected');
  }

  return rotateSessionTokens(user);
}

/**
 * Resets password for an active user after verifying a live Google ID token.
 *
 * @param {{ idToken: string, newPassword: string }} input
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function resetPasswordWithGoogle({ idToken, newPassword }) {
  const { googleId } = await verifyGoogleToken(idToken);

  const user = await User.findOne({ googleId });
  if (!user) {
    throw new ApiError(404, 'No store account is registered with this Google account');
  }

  if (user.isActive !== true) {
    throw new ApiError(401, 'Account is deactivated');
  }

  user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
  const tokens = await rotateSessionTokens(user);
  return { user: user.toJSON(), tokens };
}

/**
 * Revokes the user's refresh token session.
 *
 * @param {string} userId
 * @returns {Promise<void>}
 */
export async function logout(userId) {
  await User.findByIdAndUpdate(userId, { $unset: { refreshTokenHash: 1 } });
}

/**
 * Fetches the authenticated user's profile.
 *
 * @param {string} userId
 * @returns {Promise<Record<string, unknown>>}
 */
export async function getMe(userId) {
  const user = await User.findById(userId);
  if (!user || user.isActive !== true) {
    throw new ApiError(401, 'User account is inactive or no longer exists');
  }

  return user.toJSON();
}
