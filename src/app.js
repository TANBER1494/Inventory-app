import cors from 'cors';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import helmet from 'helmet';
import mongoose from 'mongoose';
import morgan from 'morgan';
import { env } from './config/env.js';
import authRoutes from './modules/auth/auth.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';
import catalogRoutes from './modules/catalog/catalog.routes.js';
import notificationsRoutes from './modules/notifications/notifications.routes.js';
import sessionsRoutes from './modules/sessions/sessions.routes.js';
import storeRoutes from './modules/store/store.routes.js';
import { errorHandler } from './shared/middlewares/errorHandler.js';
import { requestId } from './shared/middlewares/requestId.js';
import { sanitize } from './shared/middlewares/sanitize.js';
import { ApiError } from './shared/utils/ApiError.js';
import { verifyAccessToken } from './shared/utils/jwt.js';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

/**
 * Returns true if the request presents a syntactically valid, signed Bearer access token.
 * Authenticated traffic is rate-limited per user inside the auth middleware rather than
 * sharing an IP bucket on the global IP limiter.
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function hasValidAccessToken(req) {
  const authHeader = req.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return false;
  }

  try {
    const payload = verifyAccessToken(token);
    return Boolean(payload?.sub);
  } catch {
    return false;
  }
}

/**
 * Builds an IP-based rate limiter with standardized API error responses.
 *
 * @param {{ windowMs: number, limit: number, message: string, keyGenerator?: Function, skip?: Function }} options
 * @returns {import('express-rate-limit').RateLimitRequestHandler}
 */
function createRateLimiter({ windowMs, limit, message, keyGenerator, skip }) {
  return rateLimit({
    windowMs,
    limit,
    ...(keyGenerator ? { keyGenerator } : {}),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: skip ?? (() => env.NODE_ENV === 'test'),
    message: {
      success: false,
      message,
    },
  });
}

export const globalApiLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 300,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  skip: (req) => env.NODE_ENV === 'test' || hasValidAccessToken(req),
  message: 'Too many requests, please try again later.',
});

export const authRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 15,
  message: 'Too many authentication attempts, please try again later.',
});

const app = express();

app.set('trust proxy', 1);
app.use(requestId);

const corsOrigin =
  env.CORS_ORIGIN === '*'
    ? '*'
    : env.CORS_ORIGIN.split(',').map((origin) => origin.trim());

app.use(helmet());
// Credentials are never combined with a wildcard origin.
app.use(cors({ origin: corsOrigin, credentials: corsOrigin !== '*' }));

if (env.NODE_ENV !== 'test') {
  morgan.token('id', (req) => req.id);
  app.use(morgan(env.NODE_ENV === 'production' ? ':remote-addr :id :method :url :status :res[content-length] - :response-time ms' : 'dev'));
}

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(sanitize);

app.get('/api/health', (_req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  const payload = {
    status: dbConnected ? 'ok' : 'degraded',
    database: dbConnected ? 'connected' : 'disconnected',
    environment: env.NODE_ENV,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  };

  if (!dbConnected) {
    return res.status(503).json({ success: false, data: payload, message: 'Database is not connected' });
  }

  return res.status(200).json({ success: true, data: payload, message: 'Service is healthy' });
});
app.use('/api', globalApiLimiter);
app.use('/api/auth', authRateLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/catalog', catalogRoutes);
app.use('/api/store', storeRoutes);
app.use('/api/sessions', sessionsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/admin', adminRoutes);

app.use((req, _res, next) => {
  next(new ApiError(404, `Route not found: ${req.method} ${req.originalUrl}`));
});

app.use(errorHandler);

export default app;
