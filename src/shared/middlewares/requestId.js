import crypto from 'node:crypto';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Assigns a request ID (reusing a safe inbound X-Request-Id or generating one),
 * exposes it as req.id, and echoes it in the X-Request-Id response header.
 */
export function requestId(req, res, next) {
  const inbound = req.get('x-request-id');
  req.id = inbound && SAFE_REQUEST_ID.test(inbound) ? inbound : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
}

export default requestId;
