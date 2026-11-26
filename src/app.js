import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './config/env.js';
import authRoutes from './modules/auth/auth.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';
import catalogRoutes from './modules/catalog/catalog.routes.js';
import sessionsRoutes from './modules/sessions/sessions.routes.js';
import storeRoutes from './modules/store/store.routes.js';
import { errorHandler } from './shared/middlewares/errorHandler.js';
import { sanitize } from './shared/middlewares/sanitize.js';
import { ApiError } from './shared/utils/ApiError.js';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

/**
 * Builds an IP-based rate limiter with standardized API error responses.
 *
 * @param {{ windowMs: number, limit: number, message: string }} options
 * @returns {import('express-rate-limit').RateLimitRequestHandler}
 */
function createRateLimiter({ windowMs, limit, message }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => env.NODE_ENV === 'test',
    message: {
      success: false,
      message,
    },
  });
}

export const globalApiLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 100,
  message: 'Too many requests from this IP, please try again later.',
});

export const authRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  limit: 15,
  message: 'Too many authentication attempts, please try again later.',
});

const app = express();

const corsOrigin =
  env.CORS_ORIGIN === '*'
    ? '*'
    : env.CORS_ORIGIN.split(',').map((origin) => origin.trim());

app.use(helmet());
app.use(cors({ origin: corsOrigin, credentials: true }));

if (env.NODE_ENV !== 'test') {
  app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(sanitize);

app.use('/api', globalApiLimiter);
app.use('/api/auth', authRateLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/catalog', catalogRoutes);
app.use('/api/store', storeRoutes);
app.use('/api/sessions', sessionsRoutes);
app.use('/api/admin', adminRoutes);

app.get('/api/health', (_req, res) => {
  res.status(200).json({
    success: true,
    data: {
      status: 'ok',
      environment: env.NODE_ENV,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    },
    message: 'Service is healthy',
  });
});

app.use((req, _res, next) => {
  next(new ApiError(404, `Route not found: ${req.method} ${req.originalUrl}`));
});

app.use(errorHandler);

export default app;
