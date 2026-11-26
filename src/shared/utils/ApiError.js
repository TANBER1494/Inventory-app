/**
 * Operational HTTP error class for standardized API error responses.
 */
export class ApiError extends Error {
  /**
   * @param {number} statusCode - HTTP status code.
   * @param {string} message - Human-readable error message.
   * @param {Array<{field?: string, message: string}>} [errors=[]] - Optional field-level error details.
   * @param {string} [stack=''] - Optional custom stack trace.
   */
  constructor(statusCode, message, errors = [], stack = '') {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.errors = Array.isArray(errors) ? errors : [];
    this.isOperational = true;
    this.success = false;

    if (stack) {
      this.stack = stack;
    } else {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

export default ApiError;
