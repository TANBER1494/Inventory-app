import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../../shared/utils/jwt.js';
import { RefreshSession } from './refreshSession.model.js';
import { User } from './user.model.js';

const BCRYPT_SALT_ROUNDS = 12;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_USER_AGENT_LENGTH = 512;

/**
 * Computes a SHA-256 hex digest for a token string.
 *
 * @param {string} token
 * @returns {string}
 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Sanitizes an optional User-Agent header string for session storage.
 *
 * @param {unknown} userAgent
 * @returns {string | null}
 */
function normalizeUserAgent(userAgent) {
  if (typeof userAgent !== 'string') {
    return null;
  }
  const trimmed = userAgent.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.slice(0, MAX_USER_AGENT_LENGTH);
}

/**
 * Issues signed Access and Refresh JWTs for a user.
 *
 * @param {import('mongoose').Document} user
 * @returns {{ accessToken: string, refreshToken: string }}
 */
function issueTokens(user) {
  const userId = user._id.toString();

  const accessToken = signAccessToken({ sub: userId, role: user.role });
  const refreshToken = signRefreshToken({ sub: userId });

  return { accessToken, refreshToken };
}

/**
 * Issues a new token pair and persists a dedicated RefreshSession document for the device.
 *
 * @param {import('mongoose').Document} user
 * @param {{ familyId?: string, userAgent?: string | null }} [options]
 * @returns {Promise<{ accessToken: string, refreshToken: string }>}
 */
async function createRefreshSession(user, { familyId, userAgent = null } = {}) {
  const tokens = issueTokens(user);
  const payload = verifyRefreshToken(tokens.refreshToken);

  const session = new RefreshSession({
    jti: payload.jti,
    familyId: familyId || crypto.randomUUID(),
    userId: user._id,
    expiresAt: new Date(payload.exp * 1000),
    revokedAt: null,
    userAgent: normalizeUserAgent(userAgent),
  });

  await session.save();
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
 * Registers a new store owner (or bootstrap admin) using a verified Google token
 * and opens an initial device RefreshSession.
 *
 * @param {{ idToken: string, storeName: string, phone: string, password: string }} input
 * @param {{ userAgent?: string | null }} [context]
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function signupWithGoogle({ idToken, storeName, phone, password }, context = {}) {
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

  await user.save();
  const tokens = await createRefreshSession(user, { userAgent: context.userAgent });
  return { user: user.toJSON(), tokens };
}

/**
 * Authenticates an existing user via Google ID token and opens a new device RefreshSession.
 *
 * @param {{ idToken: string }} input
 * @param {{ userAgent?: string | null }} [context]
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function loginWithGoogle({ idToken }, context = {}) {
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

  const tokens = await createRefreshSession(user, { userAgent: context.userAgent });
  return { user: user.toJSON(), tokens };
}

/**
 * Authenticates an existing active user via phone number and password
 * and opens a new device RefreshSession.
 *
 * @param {{ phone: string, password: string }} input
 * @param {{ userAgent?: string | null }} [context]
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function loginWithPhone({ phone, password }, context = {}) {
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

  const tokens = await createRefreshSession(user, { userAgent: context.userAgent });
  return { user: user.toJSON(), tokens };
}

/**
 * Verifies a refresh token, rotates the matching RefreshSession by jti, and detects token reuse
 * on that token family without logging out the user's other active devices.
 *
 * @param {{ refreshToken: string }} input
 * @param {{ userAgent?: string | null }} [context]
 * @returns {Promise<{ accessToken: string, refreshToken: string }>}
 */
export async function refreshTokens({ refreshToken }, context = {}) {
  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    throw new ApiError(401, 'Invalid or expired refresh token');
  }

  if (!payload?.sub || !payload?.jti) {
    throw new ApiError(401, 'Invalid refresh token payload');
  }

  const user = await User.findById(payload.sub);
  if (!user || user.isActive !== true) {
    throw new ApiError(401, 'User account is inactive or no longer exists');
  }

  const session = await RefreshSession.findOne({ jti: payload.jti });
  if (!session || session.userId.toString() !== user._id.toString()) {
    throw new ApiError(401, 'Invalid refresh token');
  }

  const now = new Date();

  if (session.revokedAt) {
    // Reuse detected: revoke only this token family so other active devices stay logged in.
    await RefreshSession.updateMany(
      { userId: user._id, familyId: session.familyId, revokedAt: null },
      { $set: { revokedAt: now } }
    );
    throw new ApiError(401, 'Invalid refresh token or token reuse detected');
  }

  if (session.expiresAt && session.expiresAt <= now) {
    throw new ApiError(401, 'Refresh session has expired');
  }

  const rotated = await RefreshSession.findOneAndUpdate(
    { _id: session._id, revokedAt: null },
    { $set: { revokedAt: now } },
    { new: true }
  );

  if (!rotated) {
    await RefreshSession.updateMany(
      { userId: user._id, familyId: session.familyId, revokedAt: null },
      { $set: { revokedAt: now } }
    );
    throw new ApiError(401, 'Invalid refresh token or token reuse detected');
  }

  return createRefreshSession(user, {
    familyId: session.familyId,
    userAgent: context.userAgent ?? session.userAgent,
  });
}

/**
 * Resets password for an active user after verifying a live Google ID token,
 * revokes previous active refresh sessions, and issues a new RefreshSession.
 *
 * @param {{ idToken: string, newPassword: string }} input
 * @param {{ userAgent?: string | null }} [context]
 * @returns {Promise<{ user: Record<string, unknown>, tokens: { accessToken: string, refreshToken: string } }>}
 */
export async function resetPasswordWithGoogle({ idToken, newPassword }, context = {}) {
  const { googleId } = await verifyGoogleToken(idToken);

  const user = await User.findOne({ googleId });
  if (!user) {
    throw new ApiError(404, 'No store account is registered with this Google account');
  }

  if (user.isActive !== true) {
    throw new ApiError(401, 'Account is deactivated');
  }

  user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
  await user.save();

  await RefreshSession.updateMany(
    { userId: user._id, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );

  const tokens = await createRefreshSession(user, { userAgent: context.userAgent });
  return { user: user.toJSON(), tokens };
}

/**
 * Revokes a specific refresh token session if refreshToken is provided,
 * or all active refresh sessions for the authenticated user if omitted.
 *
 * @param {string | import('mongoose').Types.ObjectId} userId
 * @param {{ refreshToken?: string }} [options]
 * @returns {Promise<void>}
 */
export async function logout(userId, { refreshToken } = {}) {
  const now = new Date();

  if (refreshToken) {
    let payload;
    try {
      payload = verifyRefreshToken(refreshToken);
    } catch {
      throw new ApiError(401, 'Invalid or expired refresh token');
    }

    if (!payload?.sub || !payload?.jti || payload.sub !== userId.toString()) {
      throw new ApiError(401, 'Invalid refresh token for authenticated user');
    }

    await RefreshSession.updateOne(
      { jti: payload.jti, userId, revokedAt: null },
      { $set: { revokedAt: now } }
    );
    return;
  }

  await RefreshSession.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: now } }
  );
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
