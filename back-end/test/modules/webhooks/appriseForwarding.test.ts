import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Chain, loadChain } from '../../helpers/appleChain';
import { TEST_BUNDLE_ID as BUNDLE_ID } from '../../preload';

const WEBHOOK = '/api/v1/webhooks/apple';
const NOW = Date.now();

describe('Forwarding notifications to Apprise', () => {
  let chain: Chain;
  let app: any;
  let query: typeof import('../../../src/database').query;
  let apprise: typeof import('../../../src/services/apprise');
  // A stand-in Apprise API server that records what it is sent
  let server: ReturnType<typeof Bun.serve>;
  let received: { path: string; body: any }[] = [];
  let status = 200;
  let uuid = 0;

  const sign = (payload: object) =>
    jwt.sign(payload, chain.leafKey, {
      algorithm: 'ES256',
      header: { alg: 'ES256', x5c: chain.x5c },
      noTimestamp: true,
    });

  const send = async (notificationType: string, transactionId: string | null, subtype?: string) => {
    const notificationUUID = `aaaaaaaa-0000-0000-0000-${String(++uuid).padStart(12, '0')}`;
    const response = await request(app)
      .post(WEBHOOK)
      .send({
        signedPayload: sign({
          notificationType,
          subtype,
          notificationUUID,
          version: '2.0',
          signedDate: NOW,
          data: {
            bundleId: BUNDLE_ID,
            environment: 'Sandbox',
            ...(transactionId
              ? {
                  signedTransactionInfo: sign({
                    transactionId,
                    originalTransactionId: transactionId,
                    bundleId: BUNDLE_ID,
                    productId: 'com.example.app.pro.monthly',
                    type: 'Auto-Renewable Subscription',
                    purchaseDate: NOW,
                    expiresDate: NOW + 30 * 24 * 60 * 60 * 1000,
                    price: 2990,
                    currency: 'USD',
                    storefront: 'USA',
                    environment: 'Sandbox',
                    signedDate: NOW,
                  }),
                }
              : {}),
          },
        }),
      });
    expect(response.status).toBe(200);
    return notificationUUID;
  };

  // Forwarding happens after the webhook has answered, so wait for its outcome
  const outcome = async (notificationUUID: string) => {
    for (let i = 0; i < 50; i++) {
      const row = (await query('SELECT forwarded_at, forward_error FROM apple_notifications WHERE notification_uuid = $1', [notificationUUID])).rows[0];
      if (row.forwarded_at || row.forward_error) return row;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { forwarded_at: null, forward_error: null };
  };

  beforeAll(async () => {
    chain = loadChain(process.env.TEST_TRUSTED_CHAIN_DIR!);
    app = (await import('../../../src/app')).default;
    query = (await import('../../../src/database')).query;
    apprise = await import('../../../src/services/apprise');
    await (await import('../../../src/database/init')).initializeDatabase();

    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        received.push({ path: new URL(req.url).pathname, body: await req.json() });
        return new Response(status === 200 ? 'OK' : 'no such key', { status });
      },
    });
    await apprise.saveForwardSettings({
      enabled: true,
      url: `http://localhost:${server.port}/notify/mykey`,
      tag: 'sales',
      categories: ['purchases', 'refunds'],
    });
  });

  afterAll(async () => {
    // Later test files share this database
    await apprise.saveForwardSettings({ enabled: false, url: '', categories: [] });
    server.stop(true);
  });

  it('sends a readable message for a new subscription', async () => {
    const id = await send('SUBSCRIBED', '9001', 'INITIAL_BUY');
    expect((await outcome(id)).forwarded_at).not.toBeNull();

    expect(received).toHaveLength(1);
    expect(received[0].path).toBe('/notify/mykey');
    expect(received[0].body).toEqual({
      title: `${BUNDLE_ID}: New subscription`,
      body: 'com.example.app.pro.monthly · $2.99 · USA · Sandbox',
      type: 'success',
      format: 'text',
      tag: 'sales',
    });
  });

  it('skips kinds of notification that are not selected', async () => {
    received = [];
    const id = await send('DID_RENEW', '9002');
    expect(await outcome(id)).toEqual({ forwarded_at: null, forward_error: null });
    expect(received).toHaveLength(0);
  });

  it('does not send a notification Apple repeats a second time', async () => {
    received = [];
    uuid--;
    await send('DID_RENEW', '9002');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(0);
  });

  it('still accepts the notification when Apprise fails, and records why', async () => {
    received = [];
    status = 424;
    const id = await send('REFUND', '9001');
    const row = await outcome(id);
    expect(row.forwarded_at).toBeNull();
    expect(row.forward_error).toBe('Apprise answered 424: no such key');
    status = 200;
  });

  it('keeps settings saved from the dashboard and rejects a URL that is not http', async () => {
    const saved = await apprise.getForwardSettings();
    expect(saved.tag).toBe('sales');
    expect(saved.categories).toEqual(['purchases', 'refunds']);
    expect(apprise.saveForwardSettings({ enabled: true, url: 'ftp://example.com' })).rejects.toThrow();
  });
});
