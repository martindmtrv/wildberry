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

  // A Production notification as it is once verified. The webhook only
  // verifies those with an app Apple ID configured, so it skips the request.
  const sendLive = async (notificationType: string, tx: object, { signedDate = NOW }: { signedDate?: number } = {}) => {
    const { processAppleNotification } = await import('../../../src/modules/webhooks/appleService');
    return processAppleNotification({
      notificationType,
      notificationUUID: `00000000-0000-0000-0000-${String(++uuid).padStart(12, '0')}`,
      signedDate,
      data: { bundleId: BUNDLE_ID, environment: 'Production' },
      transaction: { ...tx, environment: 'Production' },
    } as any);
  };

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
    expect(Number(sales[0].normalized_amount)).toBe(2.99);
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

  it('counts a sale as the price set on its product, whatever was charged', async () => {
    // The product was first sold at 2.99 USD
    const tx = transaction({ transactionId: '6001', originalTransactionId: '6001', price: 3490, currency: 'EUR' });
    await send('SUBSCRIBED', tx, { subtype: 'INITIAL_BUY' });

    const sale = (await rows(`SELECT * FROM transactions WHERE store_transaction_id = '6001'`))[0];
    expect(Number(sale.amount)).toBe(3.49);
    expect(sale.currency).toBe('EUR');
    expect(Number(sale.normalized_amount)).toBe(2.99);
    expect(Number((await subscription('6001')).normalized_amount)).toBe(2.99);

    // A free trial counts for nothing
    await send('SUBSCRIBED', transaction({ transactionId: '6002', originalTransactionId: '6002', price: 0 }));
    expect(Number((await rows(`SELECT * FROM transactions WHERE store_transaction_id = '6002'`))[0].normalized_amount)).toBe(0);
  });

  it('applies an edited price to the sales since a date, when asked to', async () => {
    const { getRevenueMetrics } = await import('../../../src/database/models/analytics');
    const { updateProduct } = await import('../../../src/database/models/product');
    const revenue = async () =>
      (await getRevenueMetrics({ startDate: new Date(NOW - 30 * DAY).toISOString(), endDate: new Date(NOW + DAY).toISOString() }))
        .reduce((sum, day) => sum + day.netRevenue, 0);

    // First seen in yen, so that is the price the product gets
    const before = await revenue();
    const purchase = (transactionId: string, daysAgo: number) =>
      transaction({
        transactionId,
        originalTransactionId: transactionId,
        productId: 'com.example.app.pro.yen',
        type: 'Non-Consumable',
        price: 500000,
        currency: 'JPY',
        purchaseDate: NOW - daysAgo * DAY,
        expiresDate: undefined,
      });
    await sendLive('ONE_TIME_CHARGE', purchase('7001', 8));
    await sendLive('ONE_TIME_CHARGE', purchase('7002', 2));
    const counted = async (id: string) =>
      Number((await rows('SELECT * FROM transactions WHERE store_transaction_id = $1', [id]))[0].normalized_amount);
    expect(await counted('7001')).toBe(500);

    // Without a date only sales still to come take the new price
    const product = String((await rows(`SELECT id FROM products WHERE store_product_id = 'com.example.app.pro.yen'`))[0].id);
    await updateProduct(product, { price: 3.99, currency: 'USD' });
    expect(await counted('7002')).toBe(500);
    await sendLive('ONE_TIME_CHARGE', purchase('7003', 0));
    expect(await counted('7003')).toBe(3.99);

    await updateProduct(product, { price: 4.99 }, new Date(NOW - 5 * DAY));
    expect(await counted('7001')).toBe(500);
    expect(await counted('7002')).toBe(4.99);
    expect(await counted('7003')).toBe(4.99);
    expect(await revenue()).toBeCloseTo(before + 500 + 4.99 + 4.99);

    // A refund takes back what its sale counted for
    await updateProduct(product, { price: 6.99 });
    await sendLive('REFUND', { ...purchase('7002', 2), revocationDate: NOW }, { signedDate: NOW + 1000 });
    expect(await counted('refund:7002')).toBe(4.99);
    await updateProduct(product, { price: 5.99 }, new Date(0));
    expect(await counted('7001')).toBe(5.99);
    expect(await counted('refund:7002')).toBe(5.99);
    expect(await revenue()).toBeCloseTo(before + 5.99 + 5.99);
  });

  it('leaves Sandbox purchases out of the revenue figures and recent sales', async () => {
    const { getDashboardSummary, getOverviewStats, getRecentSales } = await import('../../../src/database/models/analytics');
    const range = { startDate: new Date(NOW - 30 * DAY).toISOString(), endDate: new Date(NOW + DAY).toISOString() };
    const figures = async () => ({ ...(await getOverviewStats(range)), ...(await getDashboardSummary(range)) });

    const before = await figures();
    const tx = (id: string) => transaction({ transactionId: id, originalTransactionId: id, productId: 'com.example.app.env.monthly' });
    await send('SUBSCRIBED', tx('8001'), { subtype: 'INITIAL_BUY' });
    expect(await rows(`SELECT 1 FROM transactions WHERE store_transaction_id = '8001' AND environment = 'Sandbox'`)).toHaveLength(1);
    expect(await figures()).toEqual(before);
    expect((await getRecentSales(100)).map((sale) => sale.user.name)).not.toContain('apple:8001');

    await sendLive('SUBSCRIBED', tx('8002'));
    const after = await figures();
    expect(after.revenue.total).toBeCloseTo(before.revenue.total + 2.99);
    expect(after.revenue.allTime).toBeCloseTo(before.revenue.allTime + 2.99);
    expect(after.totalRevenue).toBeCloseTo(before.totalRevenue + 2.99);
    expect(after.mrr).toBeCloseTo(before.mrr + 2.99);
    expect(after.subscriptions.active).toBe(before.subscriptions.active + 1);
    expect((await getRecentSales(100)).map((sale) => sale.user.name)).toContain('apple:8002');

    // A sale from before the range counts in the all-time total only
    await sendLive('SUBSCRIBED', transaction({ transactionId: '8003', originalTransactionId: '8003', productId: 'com.example.app.env.monthly', purchaseDate: NOW - 60 * DAY, expiresDate: NOW - 30 * DAY }));
    const older = await figures();
    expect(older.revenue.total).toBeCloseTo(after.revenue.total);
    expect(older.revenue.allTime).toBeCloseTo(after.revenue.allTime + 2.99);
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
