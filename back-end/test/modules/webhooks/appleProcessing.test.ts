import { beforeAll, describe, expect, it } from 'bun:test';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Chain, loadChain } from '../../helpers/appleChain';
import { TEST_BUNDLE_ID as BUNDLE_ID } from '../../preload';

const WEBHOOK = '/api/v1/webhooks/apple';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

describe('Apple notification processing', () => {
  let chain: Chain;
  let app: any;
  let query: typeof import('../../../src/database').query;
  let uuid = 0;

  const sign = (payload: object) =>
    jwt.sign(payload, chain.leafKey, {
      algorithm: 'ES256',
      header: { alg: 'ES256', x5c: chain.x5c },
      noTimestamp: true,
    });

  // A monthly subscription bought ten days ago, unless overridden
  const transaction = (overrides: object = {}) => ({
    transactionId: '1001',
    originalTransactionId: '1001',
    bundleId: BUNDLE_ID,
    productId: 'com.example.app.pro.monthly',
    type: 'Auto-Renewable Subscription',
    purchaseDate: NOW - 10 * DAY,
    originalPurchaseDate: NOW - 10 * DAY,
    expiresDate: NOW + 20 * DAY,
    price: 2990,
    currency: 'USD',
    environment: 'Sandbox',
    signedDate: NOW,
    ...overrides,
  });

  const send = (
    notificationType: string,
    tx: object | null,
    { subtype, signedDate = NOW, notificationUUID }: { subtype?: string; signedDate?: number; notificationUUID?: string } = {}
  ) =>
    request(app)
      .post(WEBHOOK)
      .send({
        signedPayload: sign({
          notificationType,
          subtype,
          notificationUUID: notificationUUID ?? `00000000-0000-0000-0000-${String(++uuid).padStart(12, '0')}`,
          version: '2.0',
          signedDate,
          data: {
            bundleId: BUNDLE_ID,
            environment: 'Sandbox',
            ...(tx ? { signedTransactionInfo: sign(tx) } : {}),
          },
        }),
      });

  const rows = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows;
  const subscription = async (original: string) =>
    (await rows('SELECT * FROM subscriptions WHERE store_original_transaction_id = $1', [original]))[0];

  beforeAll(async () => {
    chain = loadChain(process.env.TEST_TRUSTED_CHAIN_DIR!);
    app = (await import('../../../src/app')).default;
    query = (await import('../../../src/database')).query;
    await (await import('../../../src/database/init')).initializeDatabase();
  });

  it('records a new subscription as a sale', async () => {
    const response = await send('SUBSCRIBED', transaction(), { subtype: 'INITIAL_BUY' });
    expect(response.status).toBe(200);

    const sales = await rows(`SELECT * FROM transactions WHERE store_transaction_id = '1001'`);
    expect(sales).toHaveLength(1);
    expect(Number(sales[0].amount)).toBe(2.99);
    expect(sales[0].type).toBe('subscription');

    const sub = await subscription('1001');
    expect(sub.status).toBe('active');
    expect(sub.interval).toBe('month');

    // The app, product and customer didn't exist beforehand
    expect(await rows('SELECT 1 FROM apps WHERE bundle_id = $1', [BUNDLE_ID])).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM products WHERE store_product_id = 'com.example.app.pro.monthly'`)).toHaveLength(1);
    const customers = await rows(`SELECT * FROM customers WHERE app_user_id = 'apple:1001'`);
    expect(customers[0].active_subscriptions).toEqual(['com.example.app.pro.monthly']);
  });

  it('ignores a notification Apple sends again', async () => {
    const notificationUUID = '11111111-1111-1111-1111-111111111111';
    const tx = transaction({ transactionId: '2001', originalTransactionId: '2001' });
    expect((await send('SUBSCRIBED', tx, { notificationUUID })).status).toBe(200);
    expect((await send('SUBSCRIBED', tx, { notificationUUID })).status).toBe(200);

    expect(await rows(`SELECT 1 FROM transactions WHERE store_transaction_id = '2001'`)).toHaveLength(1);
    expect(await rows('SELECT 1 FROM apple_notifications WHERE notification_uuid = $1', [notificationUUID])).toHaveLength(1);
  });

  it('adds a sale for each renewal', async () => {
    await send('DID_RENEW', transaction({ transactionId: '1002', purchaseDate: NOW, expiresDate: NOW + 30 * DAY }), { signedDate: NOW + 1000 });

    const sales = await rows(`SELECT 1 FROM transactions t JOIN customers c ON c.id = t.customer_id WHERE c.app_user_id = 'apple:1001'`);
    expect(sales).toHaveLength(2);
    expect(await rows(`SELECT 1 FROM subscriptions WHERE store_original_transaction_id = '1001'`)).toHaveLength(1);
  });

  it('marks an expired subscription churned, and keeps it so when an older notification arrives late', async () => {
    await send('EXPIRED', transaction({ transactionId: '1002' }), { subtype: 'VOLUNTARY', signedDate: NOW + 5000 });
    expect((await subscription('1001')).status).toBe('churned');

    await send('DID_RENEW', transaction({ transactionId: '1002' }), { signedDate: NOW + 2000 });
    expect((await subscription('1001')).status).toBe('churned');
    const customers = await rows(`SELECT * FROM customers WHERE app_user_id = 'apple:1001'`);
    expect(customers[0].active_subscriptions).toEqual([]);
  });

  it('records a refund against revenue and removes it when reversed', async () => {
    const tx = transaction({ transactionId: '3001', originalTransactionId: '3001', appAccountToken: 'a8b5a3b0-4f0e-4a7e-9d5c-0f6b3c1d2e4f' });
    await send('SUBSCRIBED', tx, { subtype: 'INITIAL_BUY' });
    await send('REFUND', { ...tx, revocationDate: NOW }, { signedDate: NOW + 1000 });

    const refunds = await rows(`SELECT * FROM transactions WHERE store_transaction_id = 'refund:3001'`);
    expect(refunds).toHaveLength(1);
    expect(refunds[0].type).toBe('refund');
    expect((await subscription('3001')).status).toBe('churned');
    // The app's own account token is the customer when there is one
    expect(await rows(`SELECT 1 FROM customers WHERE app_user_id = 'a8b5a3b0-4f0e-4a7e-9d5c-0f6b3c1d2e4f'`)).toHaveLength(1);

    await send('REFUND_REVERSED', tx, { signedDate: NOW + 2000 });
    expect(await rows(`SELECT 1 FROM transactions WHERE store_transaction_id = 'refund:3001'`)).toHaveLength(0);
    expect((await subscription('3001')).status).toBe('active');
  });

  it('records a one-time purchase without a subscription', async () => {
    const tx = transaction({
      transactionId: '4001',
      originalTransactionId: '4001',
      productId: 'com.example.app.pro.lifetime',
      type: 'Non-Consumable',
      price: 39990,
      expiresDate: undefined,
    });
    expect((await send('ONE_TIME_CHARGE', tx)).status).toBe(200);

    const sales = await rows(`SELECT * FROM transactions WHERE store_transaction_id = '4001'`);
    expect(sales[0].type).toBe('one_time');
    expect(Number(sales[0].amount)).toBe(39.99);
    expect(await subscription('4001')).toBeUndefined();
  });

  it('accepts a TEST notification, which has no transaction', async () => {
    const notificationUUID = '22222222-2222-2222-2222-222222222222';
    expect((await send('TEST', null, { notificationUUID })).status).toBe(200);
    const stored = await rows('SELECT * FROM apple_notifications WHERE notification_uuid = $1', [notificationUUID]);
    expect(stored[0].notification_type).toBe('TEST');
  });

  it('answers 500 and stores nothing when processing fails, so Apple retries', async () => {
    // Longer than the notification_uuid column
    const notificationUUID = 'x'.repeat(80);
    const tx = transaction({ transactionId: '5001', originalTransactionId: '5001' });
    expect((await send('SUBSCRIBED', tx, { notificationUUID })).status).toBe(500);
    expect(await rows(`SELECT 1 FROM transactions WHERE store_transaction_id = '5001'`)).toHaveLength(0);
  });
});
