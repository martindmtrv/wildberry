import { afterEach, describe, expect, it } from 'bun:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { googleConfig } from '../../src/config';
import { resetGoogleJwksCache, verifyGooglePush } from '../../src/utils/googleVerify';

const PUSH_EMAIL = 'rtdn-pusher@wildberry-prod.iam.gserviceaccount.com';
const AUDIENCE = 'https://api.example.test/api/v1/webhooks/google';
// Both spellings appear in Google's own guidance; both must be accepted
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/**
 * Signs a token the way the Pub/Sub push subscription does, with a local key
 * pair standing in for Google's. Returns the token plus the public JWK that
 * the mocked JWKS endpoint will serve.
 */
async function makeToken(claims: Record<string, any>, options: {
  iss?: string;
  aud?: string;
  expSecondsFromNow?: number;
} = {}): Promise<{ token: string; publicJwk: Record<string, any> }> {
  // Extractable so the public half can be exported into the mocked key set
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid: 'test-key' };

  const builder = new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', kid: 'test-key' })
    .setIssuedAt()
    .setIssuer(options.iss ?? ISSUERS[0])
    .setAudience(options.aud ?? AUDIENCE)
    .setExpirationTime(Math.floor(Date.now() / 1000) + (options.expSecondsFromNow ?? 300));

  return { token: await builder.sign(privateKey), publicJwk };
}

/** Swaps the JWKS endpoint for one serving exactly one key, and records URLs */
function mockJwksEndpoint(publicJwk: Record<string, any>, seenUrls: string[]) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    seenUrls.push(String(input));
    return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

/**
 * Verifies a bearer token with Google mocked out: one local key pair serves
 * the JWKS endpoint, and push verification reads only this configuration.
 */
async function verify(token: string, publicJwk: Record<string, any>): Promise<{ ok: boolean; fetchedUrls: string[] }> {
  const seenUrls: string[] = [];
  const restoreFetch = mockJwksEndpoint(publicJwk, seenUrls);
  const saved = { ...googleConfig };
  Object.assign(googleConfig, { pushAuthEmail: PUSH_EMAIL, pushTokenAudience: AUDIENCE });
  try {
    return { ok: await verifyGooglePush(`Bearer ${token}`), fetchedUrls: seenUrls };
  } finally {
    Object.assign(googleConfig, saved);
    restoreFetch();
    resetGoogleJwksCache();
  }
}

/** Signs a token and returns it together with the key the mock will serve */
async function signed(claims: Record<string, any>, options?: Parameters<typeof makeToken>[1]) {
  return makeToken(claims, options);
}

describe('verifyGooglePush', () => {
  afterEach(() => {
    resetGoogleJwksCache();
  });

  it('accepts a Google-signed push for the configured audience and service account', async () => {
    for (const issuer of ISSUERS) {
      const { token, publicJwk } = await signed(
        { email: PUSH_EMAIL, email_verified: true },
        { iss: issuer }
      );
      const { ok, fetchedUrls } = await verify(token, publicJwk);
      expect(ok).toBe(true);
      // The key set is fetched from the v3 JWKS endpoint, never over anything else
      expect(fetchedUrls.some((url) => url.startsWith('https://www.googleapis.com/oauth2/v3/certs'))).toBe(true);
    }
  });

  it('rejects a token from an unexpected service account', async () => {
    const { token, publicJwk } = await signed({ email: 'someone-else@evil.iam.gserviceaccount.com', email_verified: true });
    expect((await verify(token, publicJwk)).ok).toBe(false);
  });

  it('rejects a token whose email is not marked verified', async () => {
    const { token, publicJwk } = await signed({ email: PUSH_EMAIL, email_verified: false });
    expect((await verify(token, publicJwk)).ok).toBe(false);
  });

  it('rejects a token aimed at a different audience', async () => {
    const { token, publicJwk } = await signed(
      { email: PUSH_EMAIL, email_verified: true },
      { aud: 'https://some-other-service.example.com/push' }
    );
    expect((await verify(token, publicJwk)).ok).toBe(false);
  });

  it('rejects a token from the wrong issuer', async () => {
    const { token, publicJwk } = await signed(
      { email: PUSH_EMAIL, email_verified: true },
      { iss: 'https://login.salesforce.com' }
    );
    expect((await verify(token, publicJwk)).ok).toBe(false);
  });

  it('rejects an expired token', async () => {
    const { token, publicJwk } = await signed(
      { email: PUSH_EMAIL, email_verified: true },
      { expSecondsFromNow: -60 }
    );
    expect((await verify(token, publicJwk)).ok).toBe(false);
  });

  it('fails closed when push verification is not configured', async () => {
    const saved = { ...googleConfig };
    Object.assign(googleConfig, { pushAuthEmail: undefined, pushTokenAudience: undefined });
    try {
      expect(await verifyGooglePush('Bearer anything')).toBe(false);
    } finally {
      Object.assign(googleConfig, saved);
    }
  });

  it('rejects a token signed by nobody in particular', async () => {
    const forged = 'eyJhbGciOiJub25lIn0.eyJpc3MiOiJnb29nbGUuY29tIn0.';
    expect(await verifyGooglePush(`Bearer ${forged}`)).toBe(false);
  });
});