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
    .string({ required_error: 'Phone number is required' })
    .regex(
      EGYPTIAN_MOBILE_REGEX,
      'Phone number must be a valid Egyptian mobile number (e.g., 01012345678)'
    )
);

const idTokenSchema = z
  .string({ required_error: 'Google ID token is required' })
  .trim()
  .min(1, 'Google ID token is required');

export const googleSignupSchema = {
  body: z.object({
    idToken: idTokenSchema,
    storeName: z
      .string({ required_error: 'Store name is required' })
      .trim()
      .min(2, 'Store name must be at least 2 characters'),
    phone: egyptianPhoneSchema,
    password: z
      .string({ required_error: 'Password is required' })
      .min(6, 'Password must be at least 6 characters'),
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
      .string({ required_error: 'Password is required' })
      .min(1, 'Password is required'),
  }),
};

export const refreshSchema = {
  body: z.object({
    refreshToken: z
      .string({ required_error: 'Refresh token is required' })
      .trim()
      .min(1, 'Refresh token is required'),
  }),
};

export const resetPasswordSchema = {
  body: z.object({
    idToken: idTokenSchema,
    newPassword: z
      .string({ required_error: 'New password is required' })
      .min(6, 'New password must be at least 6 characters'),
  }),
};
