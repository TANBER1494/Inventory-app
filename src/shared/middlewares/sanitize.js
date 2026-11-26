/**
 * Recursively strips keys starting with '$' or containing '.' from objects and arrays
 * to prevent MongoDB NoSQL operator injection.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function sanitizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }

  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const sanitized = {};

    for (const [key, nestedValue] of Object.entries(value)) {
      if (key.startsWith('$') || key.includes('.')) {
        continue;
      }

      sanitized[key] = sanitizeValue(nestedValue);
    }

    return sanitized;
  }

  return value;
}

/**
 * Express middleware that recursively sanitizes req.body and req.params against
 * NoSQL operator injection while remaining compatible with Express 5's read-only req.query getter.
 *
 * @type {import('express').RequestHandler}
 */
export function sanitize(req, _res, next) {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizeValue(req.body);
  }

  if (req.params && typeof req.params === 'object') {
    req.params = sanitizeValue(req.params);
  }

  next();
}

export default sanitize;
