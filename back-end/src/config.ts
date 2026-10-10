import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
  PORT: z.string().default('3000'),
  TZ: z.string().default('UTC'),
  DATABASE_URL: z.string().optional(),
  DATABASE_SSL: z.enum(['true', 'false']).optional(),
  PGLITE_DATA_DIR: z.string().optional(),
  CORS_URL: z.string().default('http://localhost:3000'),
  ACCESS_TOKEN_VALIDITY_SEC: z.string().default('3600'),
  REFRESH_TOKEN_VALIDITY_SEC: z.string().default('86400'),
  TOKEN_ISSUER: z.string().default('your-issuer'),
  TOKEN_AUDIENCE: z.string().default('your-audience'),
  LOG_DIR: z.string().default('../logs'),
  APPLE_PRIVATE_KEY: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  APPLE_ISSUER_ID: z.string().optional(),
  APPLE_BUNDLE_ID: z.string().optional(),
  APPLE_APP_APPLE_ID: z.string().optional(),
  APPLE_ENVIRONMENT: z.enum(['Production', 'Sandbox']).optional(),
  APPLE_ONLINE_CHECKS: z.enum(['true', 'false']).default('true'),
  APPLE_ROOT_CA_DIR: z.string().optional(),
  APPRISE_URL: z.string().optional(),
  APPRISE_TAG: z.string().optional(),
});

const env = envSchema.parse(process.env);

export const environment = env.NODE_ENV;
export const port = parseInt(env.PORT);
export const timezone = env.TZ;

// A Postgres server to use instead of the embedded database (PGlite)
export const databaseUrl = env.DATABASE_URL || undefined;
// As before PGlite: TLS without certificate checks in production, none
// otherwise. DATABASE_SSL overrides it either way.
export const databaseSsl = env.DATABASE_SSL
  ? env.DATABASE_SSL === 'true'
  : env.NODE_ENV === 'production';

// Where PGlite keeps the database. Unset means in memory only.
export const dataDir = env.PGLITE_DATA_DIR || undefined;

export const corsUrl = env.CORS_URL;

export const tokenInfo = {
  accessTokenValidity: parseInt(env.ACCESS_TOKEN_VALIDITY_SEC),
  refreshTokenValidity: parseInt(env.REFRESH_TOKEN_VALIDITY_SEC),
  issuer: env.TOKEN_ISSUER,
  audience: env.TOKEN_AUDIENCE,
};

export const logDirectory = env.LOG_DIR;

// Where notifications are passed on until the dashboard's settings are saved
export const appriseDefaults = {
  url: env.APPRISE_URL || '',
  tag: env.APPRISE_TAG || '',
};

export const appleConfig = {
  privateKey: env.APPLE_PRIVATE_KEY || '',
  keyId: env.APPLE_KEY_ID || '',
  issuerId: env.APPLE_ISSUER_ID || '',
  bundleId: env.APPLE_BUNDLE_ID || '',
  // The app's numeric Apple ID; required to verify Production notifications
  appAppleId: env.APPLE_APP_APPLE_ID ? parseInt(env.APPLE_APP_APPLE_ID) : undefined,
  // Unset accepts both Production and Sandbox notifications
  environment: env.APPLE_ENVIRONMENT,
  // Certificate revocation (OCSP) checks; they need outbound internet
  onlineChecks: env.APPLE_ONLINE_CHECKS === 'true',
  // Directory of Apple root CA certificates (.cer); defaults to ./certs
  rootCaDir: env.APPLE_ROOT_CA_DIR,
};
