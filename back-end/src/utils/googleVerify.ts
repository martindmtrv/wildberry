import { createRemoteJWKSet, jwtVerify } from 'jose';
import Logger from './Logger';
import { googleConfig } from '../config';

// Google's public signing keys for the OIDC tokens it puts on Pub/Sub push
// requests. v3 serves the JWKS form; v1 only ever returns PEM certificates.
// Fetched through jose's own cache and refreshed hourly; a fetch failure
// fails closed rather than accepting an unverifiable request.
const GOOGLE_JWKS_URL = new URL('https://www.googleapis.com/oauth2/v3/certs');
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;

let keySet: ReturnType<typeof createRemoteJWKSet> | null = null;

function jwks() {
  if (!keySet) {
    keySet = createRemoteJWKSet(GOOGLE_JWKS_URL, { cacheMaxAge: JWKS_CACHE_TTL_MS });
  }
  return keySet;
}

/** Drops the cached key set so the next verification fetches them again */
export function resetGoogleJwksCache() {
  keySet = null;
}

/**
 * Verifies the OIDC token a Pub/Sub push carries in its Authorization header.
 * The token must be signed by Google's keys, issued by Google, addressed to
 * the audience configured for this endpoint, unexpired, and marked as coming
 * from the service account the push subscription signs with — all read from
 * configuration, never from anything the request itself supplies. Returns
 * true when the sender is really Google.
 */
export async function verifyGooglePush(
  authorization: string | undefined
): Promise<boolean> {
  if (!authorization?.startsWith('Bearer ')) return false;
  const token = authorization.slice('Bearer '.length).trim();
  if (!token) return false;

  const audience = googleConfig.pushTokenAudience;
  const expectedEmail = googleConfig.pushAuthEmail;
  if (!audience || !expectedEmail) {
    // Unreachable in a healthy deployment: startup refuses a service account
    // without push verification config. Fail closed regardless.
    Logger.error(
      'A Google push arrived but push verification is not configured ' +
        '(GOOGLE_PUSH_AUTH_EMAIL / GOOGLE_PUSH_TOKEN_AUDIENCE)'
    );
    return false;
  }

  try {
    const { payload } = await jwtVerify(token, jwks(), {
      // Both spellings appear in Google's own samples and guidance
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience,
    });

    // Beyond signature and standard claims, the token must say it was issued
    // to the configured service account, with that claim verified
    if (payload.email !== expectedEmail) {
      Logger.error('Rejected a Google push token from an unexpected service account');
      return false;
    }
    if (payload.email_verified !== true) {
      Logger.error('Rejected a Google push token whose email is not marked verified');
      return false;
    }
    return true;
  } catch (error: any) {
    Logger.error(`Rejected a Google push token: ${error.message}`);
    return false;
  }
}

/** The RTDN message Pub/Sub delivered, decoded from its base64 envelope */
export interface GooglePushMessage {
  /** The Pub/Sub message id, used to dedupe redeliveries */
  messageId: string;
  /** The inner notification: a subscriptionNotification and/or oneTimeProductNotification */
  payload: Record<string, any>;
}

/**
 * Decodes the base64 `data` of a Pub/Sub push body. Throws on anything that
 * is not a well-formed message, so callers can answer 400 without guessing.
 */
export function parseGooglePush(body: any): GooglePushMessage {
  const data = body?.message?.data;
  if (typeof data !== 'string' || !data) {
    throw new Error('Missing message.data in the Pub/Sub push body');
  }
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
  } catch {
    throw new Error('message.data is not base64-encoded JSON');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('message.data does not decode to an object');
  }
  const messageId = String(body?.message?.messageId ?? body?.message_id ?? '');
  return { messageId, payload };
}