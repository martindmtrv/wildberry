import fs from 'fs';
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
  REPORTING_CURRENCY: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^([A-Z]{3})?$/, 'must be a three-letter currency code, like USD')
    .optional(),
  // Inline service-account JSON or a path to it; absent leaves Google Play off
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GOOGLE_PUBLISHER_SCOPE: z
    .string()
    .default('https://www.googleapis.com/auth/androidpublisher'),
  // The service account the Pub/Sub push subscription signs its tokens with,
  // and the audience it puts in them; both are required once Google is on
  GOOGLE_PUSH_AUTH_EMAIL: z.string().optional(),
  GOOGLE_PUSH_TOKEN_AUDIENCE: z.string().optional(),
  // How often the reconciliation sweep runs; unset means only on request
  // (at most what setInterval can hold, about 24 days: past that it runs nonstop)
  // Blank counts as unset; coercing it would give 0 and stop the server
  GOOGLE_RECONCILE_INTERVAL_MS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().positive().max(2 ** 31 - 1).optional()
  ),
});

const env = envSchema.parse(process.env);

// The currency the revenue figures are in. Unset, it is the one most sales'
// products are priced in (getReportingCurrency).
export const reportingConfig = {
  currency: env.REPORTING_CURRENCY || undefined,
};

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

// How often the Google reconciliation sweep runs; undefined means manual only
export const googleReconcileIntervalMs = env.GOOGLE_RECONCILE_INTERVAL_MS;

// Where notifications are passed on until the dashboard's settings are saved
export const appriseDefaults = {
  url: env.APPRISE_URL || '',
  tag: env.APPRISE_TAG || '',
};

// A service account with access to the Play Developer API turns Google Play
// support on; unset, and everything Google stays dormant. Once it is set, its
// JSON must be readable and complete, and push verification needs its own
// email and audience: a half-configured Google would reject every push at
// runtime, so it fails here at startup instead.
function loadServiceAccount(raw?: string): { email?: string; key?: string } {
  if (!raw) return {};
  let text: string;
  try {
    text = raw.trim().startsWith('{') ? raw : fs.readFileSync(raw, 'utf8');
  } catch (error: any) {
    // Never echo the configured value itself; only whether reading failed
    throw new Error(
      `GOOGLE_SERVICE_ACCOUNT_JSON is set but could not be read${
        error?.code ? ` (${String(error.code)})` : ''
      }`
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON is set but its value is not valid JSON'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON must contain the service-account key JSON object'
    );
  }
  if (!parsed.client_email) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email');
  }
  if (!parsed.private_key) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is missing private_key');
  }
  return { email: parsed.client_email, key: parsed.private_key };
}

const serviceAccount = loadServiceAccount(env.GOOGLE_SERVICE_ACCOUNT_JSON);

if (serviceAccount.email) {
  const missing = [
    env.GOOGLE_PUSH_AUTH_EMAIL ? null : 'GOOGLE_PUSH_AUTH_EMAIL',
    env.GOOGLE_PUSH_TOKEN_AUDIENCE ? null : 'GOOGLE_PUSH_TOKEN_AUDIENCE',
  ].filter((name): name is string => Boolean(name));
  if (missing.length) {
    throw new Error(
      `Google Play push verification needs ${missing.join(' and ')}: the service account ` +
        'the Pub/Sub subscription signs push tokens with, and the audience it puts in them'
    );
  }
}

export const googleConfig = {
  serviceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  serviceAccountEmail: serviceAccount.email,
  serviceAccountKey: serviceAccount.key,
  publisherScope: env.GOOGLE_PUBLISHER_SCOPE,
  // The push subscription's auth identity and token audience, read from config
  // only; a request header never supplies either
  pushAuthEmail: env.GOOGLE_PUSH_AUTH_EMAIL,
  pushTokenAudience: env.GOOGLE_PUSH_TOKEN_AUDIENCE,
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
