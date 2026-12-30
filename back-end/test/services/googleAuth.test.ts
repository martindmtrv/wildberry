import crypto from 'crypto';
import { inspect } from 'util';
import { describe, expect, it, spyOn } from 'bun:test';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import {
  googleEnabled,
  getGoogleAccessToken,
  mintGoogleToken,
  resetGoogleTokenCache,
} from '../../src/utils/googleAuth';

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const CLIENT_EMAIL = 'wildberry@test.iam.gserviceaccount.com';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

describe('Google auth', () => {
  it('reports Google Play disabled until a service account is configured', () => {
    // The test preload sets no GOOGLE_SERVICE_ACCOUNT_JSON, so this is off
    expect(googleEnabled()).toBe(false);
  });

  describe('mintGoogleToken', () => {
    it('trades the service-account assertion for an access token', async () => {
      const post = spyOn(axios, 'post').mockResolvedValue({
        data: { access_token: 'ya29.token', expires_in: 3600 },
      });

      const minted = await mintGoogleToken(CLIENT_EMAIL, privateKey, SCOPE);
      expect(minted.accessToken).toBe('ya29.token');
      // The cache lifetime comes from Google's expires_in, not a fixed hour
      expect(minted.expiresInSeconds).toBe(3600);

      const [url, body] = post.mock.calls[0];
      expect(url).toBe('https://oauth2.googleapis.com/token');

      const params = new URLSearchParams(body as string);
      expect(params.get('grant_type')).toBe(
        'urn:ietf:params:oauth:grant-type:jwt-bearer'
      );

      // The assertion is a signed JWT claiming the service account's identity
      const claims = jwt.decode(params.get('assertion')!) as Record<string, unknown>;
      expect(claims.iss).toBe(CLIENT_EMAIL);
      expect(claims.scope).toBe(SCOPE);
      expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
      expect(typeof claims.iat).toBe('number');

      post.mockRestore();
    });

    it('defaults the expiry to an hour when Google omits expires_in', async () => {
      const post = spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'ya29.token' } });
      try {
        const minted = await mintGoogleToken(CLIENT_EMAIL, privateKey, SCOPE);
        expect(minted.expiresInSeconds).toBe(3600);
      } finally {
        post.mockRestore();
      }
    });

    it('throws when the token endpoint returns nothing usable', async () => {
      const post = spyOn(axios, 'post').mockResolvedValue({ data: {} });
      await expect(mintGoogleToken(CLIENT_EMAIL, privateKey, SCOPE)).rejects.toThrow(
        /no access token/
      );
      post.mockRestore();
    });
  });

  it('keeps the signed assertion out of the error when Google fails', async () => {
    let assertion = '';
    const post = spyOn(axios, 'post').mockImplementation((async (_url: string, body: string) => {
      assertion = new URLSearchParams(body).get('assertion')!;
      throw Object.assign(new Error('Request failed'), {
        config: { data: body },
        response: { status: 400, data: { error: 'invalid_grant' } },
      });
    }) as any);
    try {
      const error: any = await mintGoogleToken(CLIENT_EMAIL, privateKey, SCOPE).catch((e) => e);
      expect(error.message).toMatch(/HTTP 400.*invalid_grant/);
      expect(assertion).not.toBe('');
      expect(inspect(error, { depth: null, showHidden: true })).not.toContain(assertion);
    } finally {
      post.mockRestore();
    }
  });

  describe('getGoogleAccessToken', () => {
    it('refuses to mint tokens while Google Play is unconfigured', async () => {
      await expect(getGoogleAccessToken()).rejects.toThrow(/not configured/);
    });
  });

  // resetGoogleTokenCache exists so the module-level cache can be cleared;
  // exercised here to confirm it never throws on a fresh state
  it('exposes a cache reset for testing', () => {
    resetGoogleTokenCache();
  });
});