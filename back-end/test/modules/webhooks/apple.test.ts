import { beforeAll, describe, expect, it } from 'bun:test';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Chain, loadChain, makeChain } from '../../helpers/appleChain';
import { TEST_BUNDLE_ID as BUNDLE_ID } from '../../preload';

const WEBHOOK = '/api/v1/webhooks/apple';

const sign = (chain: Chain, payload: object) =>
  jwt.sign(payload, chain.leafKey, {
    algorithm: 'ES256',
    header: { alg: 'ES256', x5c: chain.x5c },
    noTimestamp: true,
  });

const transaction = (chain: Chain, overrides: object = {}) =>
  sign(chain, {
    transactionId: '2000000123456789',
    originalTransactionId: '2000000123456789',
    bundleId: BUNDLE_ID,
    productId: 'com.example.app.pro',
    appAccountToken: '7e3fe358-2cbb-4b03-9d3f-7d2f1d4c9a11',
    environment: 'Sandbox',
    signedDate: Date.now(),
    ...overrides,
  });

const notification = (chain: Chain, data: object = {}) =>
  sign(chain, {
    notificationType: 'SUBSCRIBED',
    notificationUUID: '123e4567-e89b-12d3-a456-426614174000',
    version: '2.0',
    signedDate: Date.now(),
    data: {
      bundleId: BUNDLE_ID,
      environment: 'Sandbox',
      signedTransactionInfo: transaction(chain),
      ...data,
    },
  });

describe('Apple Webhook', () => {
  let trusted: Chain;
  let rogue: Chain;
  let app: any;
  let verifyNotification: typeof import('../../../src/utils/jwsVerify').verifyNotification;

  beforeAll(async () => {
    // test/preload.ts made the trusted chain and pointed the verifier at its root
    trusted = loadChain(process.env.TEST_TRUSTED_CHAIN_DIR!);
    rogue = makeChain('rogue');

    app = (await import('../../../src/app')).default;
    verifyNotification = (await import('../../../src/utils/jwsVerify')).verifyNotification;
    await (await import('../../../src/database/init')).initializeDatabase();
  });

  it('accepts a notification signed by a trusted chain', async () => {
    const response = await request(app).post(WEBHOOK).send({ signedPayload: notification(trusted) });
    expect(response.status).toBe(200);
  });

  it('decodes the signed transaction inside the notification', async () => {
    const verified = await verifyNotification(notification(trusted));
    expect(verified.notificationType).toBe('SUBSCRIBED');
    expect(verified.transaction?.transactionId).toBe('2000000123456789');
    expect(verified.transaction?.appAccountToken).toBe('7e3fe358-2cbb-4b03-9d3f-7d2f1d4c9a11');
  });

  it('returns 400 for a missing signedPayload', async () => {
    const response = await request(app).post(WEBHOOK).send({});
    expect(response.status).toBe(400);
    expect(response.body).toHaveProperty('error', 'Missing signedPayload');
  });

  it('rejects a payload with no real signature', async () => {
    const body = Buffer.from(
      JSON.stringify({
        notificationType: 'SUBSCRIBED',
        data: { bundleId: BUNDLE_ID, environment: 'Sandbox' },
      })
    ).toString('base64url');
    const header = Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url');
    const response = await request(app).post(WEBHOOK).send({ signedPayload: `${header}.${body}.forged` });
    expect(response.status).toBe(401);
  });

  it('rejects a notification signed by an untrusted chain', async () => {
    const response = await request(app).post(WEBHOOK).send({ signedPayload: notification(rogue) });
    expect(response.status).toBe(401);
  });

  it('rejects a trusted leaf key presented with another chain', async () => {
    const mixed = { ...rogue, x5c: trusted.x5c };
    const response = await request(app).post(WEBHOOK).send({ signedPayload: notification(mixed) });
    expect(response.status).toBe(401);
  });

  it('rejects a notification for another app', async () => {
    const signedPayload = notification(trusted, { bundleId: 'com.someone.else' });
    const response = await request(app).post(WEBHOOK).send({ signedPayload });
    expect(response.status).toBe(401);
  });

  it('rejects an untrusted transaction inside a trusted notification', async () => {
    const signedPayload = notification(trusted, { signedTransactionInfo: transaction(rogue) });
    const response = await request(app).post(WEBHOOK).send({ signedPayload });
    expect(response.status).toBe(401);
  });

  it('rejects the Xcode environment, which is never chain-checked', async () => {
    const signedPayload = notification(rogue, { environment: 'Xcode' });
    const response = await request(app).post(WEBHOOK).send({ signedPayload });
    expect(response.status).toBe(401);
  });

  it('rejects Production notifications without an app Apple ID configured', async () => {
    const signedPayload = notification(trusted, { environment: 'Production' });
    const response = await request(app).post(WEBHOOK).send({ signedPayload });
    expect(response.status).toBe(401);
  });
});
