import { z } from 'zod';

const EGYPTIAN_MOBILE_REGEX = /^01[0125][0-9]{8}$/;

/**
 * Normalizes Egyptian mobile numbers (e.g., +2010..., 002010..., 2010..., spaced)
 * into local 11-digit format (01[0125][0-9]{8}).
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function normalizeEgyptianPhone(value) {
  if (typeof value !== 'string') {
    return value;
  }

  let normalized = value.replace(/[\s\-()]/g, '');

  if (normalized.startsWith('+20')) {
    normalized = `0${normalized.slice(3)}`;
  } else if (normalized.startsWith('0020')) {
    normalized = `0${normalized.slice(4)}`;
  } else if (normalized.startsWith('20') && normalized.length === 12) {
    normalized = `0${normalized.slice(2)}`;
  }

  return normalized;
}

const egyptianPhoneSchema = z.preprocess(
  normalizeEgyptianPhone,
  z
    .string({ error: 'Phone number is required' })
    .regex(
      EGYPTIAN_MOBILE_REGEX,
      'Phone number must be a valid Egyptian mobile number (e.g., 01012345678)'
    )
);

const idTokenSchema = z
  .string({ error: 'Google ID token is required' })
  .trim()
  .min(1, 'Google ID token is required')
  .max(4096, 'Google ID token is too long');

export const googleSignupSchema = {
  body: z.object({
    idToken: idTokenSchema,
    storeName: z
      .string({ error: 'Store name is required' })
      .trim()
      .min(2, 'Store name must be at least 2 characters')
      .max(120, 'Store name must be at most 120 characters'),
    phone: egyptianPhoneSchema,
    password: z
      .string({ error: 'Password is required' })
      .min(6, 'Password must be at least 6 characters')
      .max(128, 'Password must be at most 128 characters'),
  }),
};

export const googleLoginSchema = {
  body: z.object({
    idToken: idTokenSchema,
  }),
};

export const phoneLoginSchema = {
  body: z.object({
    phone: egyptianPhoneSchema,
    password: z
      .string({ error: 'Password is required' })
      .min(1, 'Password is required')
      .max(128, 'Password must be at most 128 characters'),
  }),
};

export const refreshSchema = {
  body: z.object({
    refreshToken: z
      .string({ error: 'Refresh token is required' })
      .trim()
      .min(1, 'Refresh token is required')
      .max(2048, 'Refresh token is too long'),
  }),
};

export const resetPasswordSchema = {
  body: z.object({
    idToken: idTokenSchema,
    newPassword: z
      .string({ error: 'New password is required' })
      .min(6, 'New password must be at least 6 characters')
      .max(128, 'New password must be at most 128 characters'),
  }),
};

export const logoutSchema = {
  body: z
    .object({
      refreshToken: z
        .string()
        .trim()
        .min(1, 'Refresh token cannot be empty')
        .max(2048, 'Refresh token is too long')
        .optional(),
    })
    .optional()
    .default({}),
};
