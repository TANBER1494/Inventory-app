import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const optionalNonEmptyString = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  z.string().trim().optional()
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  CORS_ORIGIN: z.string().trim().min(1).default('*'),

  MONGODB_URI: z.string().trim().min(1, 'MONGODB_URI is required'),

  JWT_ACCESS_SECRET: z.string().trim().min(1, 'JWT_ACCESS_SECRET is required'),
  JWT_ACCESS_EXPIRES_IN: z.string().trim().min(1).default('15m'),
  JWT_REFRESH_SECRET: z.string().trim().min(1, 'JWT_REFRESH_SECRET is required'),
  JWT_REFRESH_EXPIRES_IN: z.string().trim().min(1).default('90d'),

  GOOGLE_CLIENT_ID: optionalNonEmptyString,
  ADMIN_EMAIL: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().trim().toLowerCase().email().optional()
  ),
  FIREBASE_PROJECT_ID: optionalNonEmptyString,
  FIREBASE_CLIENT_EMAIL: optionalNonEmptyString,
  FIREBASE_PRIVATE_KEY: optionalNonEmptyString.transform((val) =>
    val ? val.replace(/\\n/g, '\n') : undefined
  ),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const formattedErrors = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || 'ENV'}: ${issue.message}`)
    .join('\n');
  console.error(`Invalid environment variables:\n${formattedErrors}`);
  process.exit(1);
}

export const env = Object.freeze(parsed.data);
export default env;
