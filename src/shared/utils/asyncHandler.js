/**
 * Wraps an async Express route handler or middleware and forwards rejections to next().
 *
 * @param {Function} fn - Async Express handler (req, res, next) => Promise<void>
 * @returns {Function} Express middleware function
 */
export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export default asyncHandler;
