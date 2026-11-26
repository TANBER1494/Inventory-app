import { ZodError } from 'zod';
import { env } from '../../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Normalizes known error types (Zod, Mongoose, JWT, ApiError) into an ApiError instance.
 *
 * @param {unknown} err
 * @returns {ApiError}
 */
function normalizeError(err) {
  if (err instanceof ApiError) {
    return err;
  }

  if (err instanceof ZodError) {
    const errors = err.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    }));
    return new ApiError(400, 'Validation failed', errors, err.stack);
  }

  if (err?.name === 'ValidationError') {
    const errors = Object.values(err.errors || {}).map((item) => ({
      field: item.path,
      message: item.message,
    }));
    return new ApiError(400, 'Database validation failed', errors, err.stack);
  }

  if (err?.name === 'CastError') {
    return new ApiError(400, `Invalid value for ${err.path}`, [], err.stack);
  }

  if (err?.code === 11000) {
    const duplicateFields = Object.keys(err.keyValue || {});
    const fieldLabel = duplicateFields.length > 0 ? duplicateFields.join(', ') : 'resource';
    return new ApiError(409, `Duplicate value for ${fieldLabel}`, [], err.stack);
  }

  if (err?.name === 'JsonWebTokenError' || err?.name === 'TokenExpiredError') {
    return new ApiError(401, 'Invalid or expired token', [], err.stack);
  }

  const statusCode = err?.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const message =
    statusCode === 500 && env.NODE_ENV === 'production'
      ? 'Internal server error'
      : err?.message || 'Internal server error';

  const apiError = new ApiError(statusCode, message, [], err?.stack);
  apiError.isOperational = Boolean(err?.isOperational);
  return apiError;
}

/**
 * Global Express error-handling middleware.
 */
export function errorHandler(err, _req, res, _next) {
  const normalized = normalizeError(err);

  if (normalized.statusCode >= 500) {
    console.error('[Error]', err);
  }

  const response = {
    success: false,
    message: normalized.message,
  };

  if (normalized.errors.length > 0) {
    response.errors = normalized.errors;
  }

  if (env.NODE_ENV === 'development' && normalized.stack) {
    response.stack = normalized.stack;
  }

  res.status(normalized.statusCode).json(response);
}

export default errorHandler;
