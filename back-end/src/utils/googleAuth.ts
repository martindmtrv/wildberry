import axios from 'axios';
import jwt from 'jsonwebtoken';
import { googleConfig } from '../config';
import Logger from './Logger';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** The OAuth request must hang up on its own, like every other Play call */
export const TOKEN_TIMEOUT_MS = 10_000;
/** Refresh this early so a request never races the token's expiry */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * No access token could be had, so no Play API call can work. Not a
 * GoogleApiError, whose 404 would mean that a purchase doesn't exist.
 */
export class GoogleAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

let cached: CachedToken | null = null;

/**
 * True once a service-account key is configured. Google Play support stays
 * dormant without one, the way Apple's stays dormant without its credentials.
 */
export function googleEnabled(): boolean {
  return Boolean(googleConfig.serviceAccountJson && googleConfig.serviceAccountEmail);
}

/**
 * Mints an OAuth access token for the Android Publisher API from a service
 * account. This follows the standard service-account JWT bearer flow: sign a
 * short-lived assertion with the account's private key and trade it at
 * Google's token endpoint.
 */
export async function mintGoogleToken(
  clientEmail: string,
  privateKey: string,
  scope: string
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  const now = Math.floor(Date.now() / 1000);
  let assertion: string;
  try {
    assertion = jwt.sign(
      { iss: clientEmail, scope, aud: OAUTH_TOKEN_URL, iat: now, exp: now + 3600 },
      privateKey,
      { algorithm: 'RS256' }
    );
  } catch {
    throw new GoogleAuthError("The service account's private_key can't be used to sign");
  }

  let response;
  try {
    response = await axios.post(
      OAUTH_TOKEN_URL,
      new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: TOKEN_TIMEOUT_MS }
    );
  } catch (error: any) {
    // Never the raw axios error: it holds the request body, and the assertion
    // in it is as good as a password for an hour
    const reason = error.response?.data?.error;
    throw new GoogleAuthError(
      `Google refused or failed to issue an access token (HTTP ${error.response?.status ?? 'n/a'})` +
        (typeof reason === 'string' ? `: ${reason}` : '')
    );
  }

  if (!response.data?.access_token) {
    throw new GoogleAuthError('Google token endpoint returned no access token');
  }
  // expires_in is Google's own lifetime for the token; default it to an hour
  // when absent so a misbehaving endpoint cannot poison the cache forever
  const expiresIn = Number(response.data.expires_in) > 0 ? Number(response.data.expires_in) : 3600;
  return { accessToken: response.data.access_token, expiresInSeconds: expiresIn };
}

/**
 * The configured service account's access token, cached until shortly before
 * it expires so Play API calls never race the expiry.
 */
export async function getGoogleAccessToken(): Promise<string> {
  if (!googleEnabled()) {
    throw new Error('Google Play is not configured; set GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  if (cached && cached.expiresAt > Date.now() + REFRESH_MARGIN_MS) {
    return cached.accessToken;
  }

  const minted = await mintGoogleToken(
    googleConfig.serviceAccountEmail!,
    googleConfig.serviceAccountKey!,
    googleConfig.publisherScope
  );
  cached = { accessToken: minted.accessToken, expiresAt: Date.now() + minted.expiresInSeconds * 1000 };
  Logger.info('Minted a new Google API access token');
  return cached.accessToken;
}

/** Drops the cached token so the next call mints a fresh one */
export function resetGoogleTokenCache() {
  cached = null;
}