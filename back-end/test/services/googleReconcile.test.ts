import crypto from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import axios from 'axios';
import { googleConfig } from '../../src/config';
import { query } from '../../src/database';
import { initializeDatabase } from '../../src/database/init';
import { processGoogleNotification, toGoogleEvent } from '../../src/modules/webhooks/googleService';
import {
  reconcilePackage,
  runGoogleReconciliation,
  runScheduledReconciliation,
  untilFirstReconciliation,
} from '../../src/services/googleReconcile';
import { resetGoogleTokenCache } from '../../src/utils/googleAuth';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const at = (ms: number) => new Date(ms).toISOString();
const usd = (units: number, nanos = 0) => ({ currencyCode: 'USD', units: String(units), nanos });

describe('Google reconciliation', () => {
  // Google, as a map from URL to a response, or to an HTTP error status
  let play: Record<string, object | number>;
  let get: any;
  let post: any;
  let pkg: string;
  let seq = 0;
  const savedConfig = { ...googleConfig };

  beforeAll(async () => {
    await initializeDatabase();
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    Object.assign(googleConfig, { serviceAccountJson: '{}', serviceAccountEmail: 'x@y.test', serviceAccountKey: privateKey });
    resetGoogleTokenCache();
    post = spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 't', expires_in: 3600 } });
    get = spyOn(axios, 'get').mockImplementation((async (url: string) => {
      const answer = play[url] ?? 404;
      if (typeof answer === 'number') throw Object.assign(new Error('failed'), { response: { status: answer } });
      return { data: answer };
    }) as any);
  });

  afterAll(() => {
    get.mockRestore();
    post.mockRestore();
    Object.assign(googleConfig, savedConfig);
    resetGoogleTokenCache();
  });

  beforeEach(() => {
    pkg = `com.example.swept${++seq}`;
    // One monthly and one yearly base plan, so fetchInterval has somewhere to look
    play = {
      [`${BASE}/${pkg}/subscriptions/pro`]: {
        productId: 'pro',
        basePlans: [
          { basePlanId: 'monthly', autoRenewingBasePlanType: { billingPeriodDuration: 'P1M' } },
          { basePlanId: 'yearly', autoRenewingBasePlanType: { billingPeriodDuration: 'P1Y' } },
        ],
      },
      // Every package answers the voided list, empty, unless a test says otherwise
      [`${BASE}/${pkg}/purchases/voidedpurchases?type=1`]: { voidedPurchases: [] },
    };
    get.mockClear();
  });

  const rows = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows;
  const subscription = async (token: string) =>
    (await rows('SELECT * FROM subscriptions WHERE store_original_transaction_id = $1', [token]))[0];
  const sales = (type?: string) =>
    rows(
      `SELECT t.*, p.store_product_id
       FROM transactions t JOIN apps a ON a.id = t.app_id LEFT JOIN products p ON p.id = t.product_id
       WHERE a.bundle_id = $1 AND a.platform = 'android' AND ($2::text IS NULL OR t.type = $2) ORDER BY t.id`,
      [pkg, type ?? null]
    );

  const deliver = (body: object, { time = NOW as number | null, id = `reconcile-msg-${++seq}` } = {}) => {
    const payload = { version: '1.0', packageName: pkg, ...(time === null ? {} : { eventTimeMillis: String(time) }), ...body };
    return processGoogleNotification(id, toGoogleEvent(payload)!, payload);
  };
  const notify = (notificationType: number, token: string, options?: { time?: number | null; id?: string }) =>
    deliver({ subscriptionNotification: { version: '1.0', notificationType, purchaseToken: token } }, options);

  const order = (orderId: string, total: object, { created = NOW, state = 'PROCESSED', ...rest }: any = {}) => {
    play[`${BASE}/${pkg}/orders/${orderId}`] = { orderId, state, createTime: at(created), total, ...rest };
  };
  /** Sets what Google says about a subscription: an active monthly one, unless overridden */
  const subscribe = (
    token: string,
    { state = 'ACTIVE', plan = 'monthly', price = usd(9, 990000000), orderId = `GPA.${token}`, expires = NOW + 20 * DAY, renews = true, item = {}, ...rest }: any = {}
  ) => {
    play[`${BASE}/${pkg}/purchases/subscriptionsv2/tokens/${token}`] = {
      startTime: at(NOW - 10 * DAY),
      subscriptionState: `SUBSCRIPTION_STATE_${state}`,
      lineItems: [{
        productId: 'pro',
        expiryTime: at(expires),
        latestSuccessfulOrderId: orderId,
        offerDetails: { basePlanId: plan },
        offerPhase: { basePrice: {} },
        // As Google does, false is left out
        autoRenewingPlan: { ...(renews ? { autoRenewEnabled: true } : {}), recurringPrice: price },
        ...item,
      }],
      ...rest,
    };
  };
  const buy = (token: string, productId = 'coins', purchase: object = {}) => {
    play[`${BASE}/${pkg}/purchases/products/${productId}/tokens/${token}`] = {
      purchaseState: 0, orderId: `GPA.${token}`, purchaseTimeMillis: String(NOW - DAY), ...purchase,
    };
  };
  /** A one-time purchase notification stored by the webhook but never applied */
  const storedPurchaseNotification = (token: string, productId: string) =>
    rows(
      `INSERT INTO google_notifications (message_id, notification_type, package_name, purchase_token, product_id, payload)
       VALUES ($1, 'ONE_TIME_PRODUCT_PURCHASED', $2, $3, $4, '{}')`,
      [`missed-${pkg}-${token}`, pkg, token, productId]
    );
  /** A subscription notification stored by the webhook (a missed expiry, a renewal, ...) */
  const storedSubscriptionNotification = (type: string, token: string) =>
    rows(
      `INSERT INTO google_notifications (message_id, notification_type, package_name, purchase_token, payload)
       VALUES ($1, $2, $3, $4, '{}')`,
      [`missed-${pkg}-${token}`, type, pkg, token]
    );
  const voided = (packageName: string, entries: object[]) => {
    play[`${BASE}/${packageName}/purchases/voidedpurchases?type=1`] = { voidedPurchases: entries };
  };

  // Apply a purchase through the webhook and then run one sweep with no pause
  const sweep = (packageName = pkg) => reconcilePackage(packageName, 0);

  it('catches an expiry whose notification was missed', async () => {
    subscribe('rc_m1');
    order('GPA.rc_m1', usd(9, 990000000));
    await notify(4, 'rc_m1', { time: NOW - 2 * HOUR });
    expect((await subscription('rc_m1')).status).toBe('active');

    // Google now says it expired, and no expiry notification ever arrived
    subscribe('rc_m1', { state: 'EXPIRED', renews: false });
    await sweep();
    expect(await subscription('rc_m1')).toMatchObject({ status: 'churned', will_renew: false });
  });

  it('records a renewal whose notification was missed, as a sale of its own', async () => {
    subscribe('rc_m2');
    order('GPA.rc_m2', usd(9, 990000000));
    await notify(4, 'rc_m2', { time: NOW - 2 * DAY });

    // The renewal went through but its notification never arrived
    subscribe('rc_m2', { orderId: 'GPA.rc_m2..0', expires: NOW + 50 * DAY });
    order('GPA.rc_m2..0', usd(9, 990000000));
    await sweep();

    expect((await sales()).map((s) => s.store_transaction_id)).toEqual(['GPA.rc_m2', 'GPA.rc_m2..0']);
    expect((await subscription('rc_m2')).status).toBe('active');
    expect(await rows(
      `SELECT 1 FROM subscriptions WHERE store_original_transaction_id = 'rc_m2' AND expires_at = $1::timestamp`,
      [at(NOW + 50 * DAY)]
    )).toHaveLength(1);
  });

  it('applies a one-time purchase whose notification was stored but never applied', async () => {
    buy('rc_m3');
    order('GPA.rc_m3', usd(1, 990000000));
    await storedPurchaseNotification('rc_m3', 'coins');

    await sweep();
    const [sale] = await sales();
    expect(sale).toMatchObject({ type: 'one_time', store_transaction_id: 'GPA.rc_m3', store_product_id: 'coins' });
    expect(Number(sale.amount)).toBe(1.99);
  });

  it('takes the subscription from a missed SUBSCRIPTION notification with no row yet', async () => {
    subscribe('rc_m4');
    order('GPA.rc_m4', usd(9, 990000000));
    await storedSubscriptionNotification('SUBSCRIPTION_PURCHASED', 'rc_m4');

    await sweep();
    expect(await subscription('rc_m4')).toMatchObject({ status: 'active' });
    expect((await sales())[0].store_transaction_id).toBe('GPA.rc_m4');
  });

  it('records a refund that arrived as a voided purchase but no sale of its own', async () => {
    subscribe('rc_m5');
    order('GPA.rc_m5', usd(9, 990000000));
    await notify(4, 'rc_m5', { time: NOW - 2 * DAY });

    voided(pkg, [{ orderId: 'GPA.rc_m5', purchaseTimeMillis: String(NOW - 2 * DAY), voidedReason: 3, voidedTimeMillis: String(NOW) }]);
    const summary = await sweep();

    expect(summary.refundsRecorded).toBe(1);
    const refunds = await sales('refund');
    expect(refunds.map((r) => r.store_transaction_id)).toEqual(['refund:GPA.rc_m5']);
    // The refund counts what the sale counted, from the original transaction
    expect(refunds[0]).toMatchObject({ currency: 'USD', environment: 'Production' });
    expect(Number(refunds[0].amount)).toBe(9.99);
  });

  it('does not take a partial refund, or one without an order, for a full one', async () => {
    buy('rc_p1');
    order('GPA.rc_p1', usd(3, 980000000));
    await storedPurchaseNotification('rc_p1', 'coins');
    voided(pkg, [
      // No order id names nothing
      { purchaseTimeMillis: String(NOW), voidedTimeMillis: String(NOW) },
      // A partial refund is not an order-wide reversal
      { orderId: 'GPA.rc_p1', voidedQuantity: 2, voidedTimeMillis: String(NOW) },
    ]);
    const summary = await sweep();
    expect(summary.refundsRecorded).toBe(0);
    expect((await sales()).map((sale) => sale.store_transaction_id)).toEqual(['GPA.rc_p1']);
  });

  it('records refunds that let the customer keep the purchase, which Google does not list as voided', async () => {
    buy('rc_k1');
    order('GPA.rc_k1', usd(1, 990000000));
    await storedPurchaseNotification('rc_k1', 'coins');
    subscribe('rc_k2', { orderId: 'GPA.rc_k2..0' });
    order('GPA.rc_k2', usd(9, 990000000), { created: NOW - 40 * DAY });
    order('GPA.rc_k2..0', usd(9, 990000000), { created: NOW - 10 * DAY });
    await notify(4, 'rc_k2', { time: NOW - 2 * DAY });
    expect((await sweep()).refundsRecorded).toBe(0);

    const refunded = NOW - 3 * HOUR;
    order('GPA.rc_k1', usd(1, 990000000), {
      state: 'REFUNDED', lastEventTime: at(NOW), orderHistory: { refundEvent: { eventTime: at(refunded) } },
    });
    // An older renewal's order, not the one the subscription names
    order('GPA.rc_k2', usd(9, 990000000), { created: NOW - 40 * DAY, state: 'REFUNDED', lastEventTime: at(NOW) });
    expect(await sweep()).toMatchObject({ ordersChecked: 3, refundsRecorded: 2, failures: 0 });
    expect((await sales('refund')).map((r) => r.store_transaction_id).sort()).toEqual(['refund:GPA.rc_k1', 'refund:GPA.rc_k2']);
    expect(await rows(
      `SELECT 1 FROM transactions WHERE store_transaction_id = 'refund:GPA.rc_k1' AND created_at = $1::timestamp`,
      [at(refunded)]
    )).toHaveLength(1);
    expect((await subscription('rc_k2')).status).toBe('active');

    expect(await sweep()).toMatchObject({ ordersChecked: 1, refundsRecorded: 0 });
  });

  it('looks up only recent, paid, real orders for a refund, and carries on past one that is gone', async () => {
    const buyFor = async (token: string, total: object, options = {}, purchase = {}) => {
      buy(token, 'coins', purchase);
      order(`GPA.${token}`, total, options);
      await storedPurchaseNotification(token, 'coins');
    };
    await buyFor('rc_q1', usd(1), { created: NOW - 61 * DAY });
    await buyFor('rc_q2', usd(0));
    await buyFor('rc_q3', usd(1), {}, { purchaseType: 0 });
    await buyFor('rc_q4', usd(1), { created: NOW - DAY, state: 'PARTIALLY_REFUNDED' });
    await buyFor('rc_q5', usd(1));
    await sweep();
    expect(await sales()).toHaveLength(5);

    delete play[`${BASE}/${pkg}/orders/GPA.rc_q5`];
    get.mockClear();
    expect(await sweep()).toMatchObject({ ordersChecked: 2, refundsRecorded: 0, failures: 0 });
    expect(get.mock.calls.map((c: any[]) => c[0]).filter((url: string) => url.includes('/orders/'))).toEqual([
      `${BASE}/${pkg}/orders/GPA.rc_q5`, `${BASE}/${pkg}/orders/GPA.rc_q4`,
    ]);
  });

  it('changes nothing when run twice, and does not ask about a finished purchase again', async () => {
    subscribe('rc_m6');
    order('GPA.rc_m6', usd(9, 990000000));
    await notify(4, 'rc_m6', { time: NOW - 2 * DAY });
    buy('rc_m7');
    order('GPA.rc_m7', usd(1, 990000000));
    await storedPurchaseNotification('rc_m7', 'coins');
    voided(pkg, [{ orderId: 'GPA.rc_m6', voidedTimeMillis: String(NOW) }]);

    expect(await sweep()).toEqual({ subscriptionsChecked: 1, purchasesChecked: 1, ordersChecked: 1, refundsRecorded: 1, failures: 0 });
    const before = await sales();
    expect(before).toHaveLength(3);
    expect(await sweep()).toEqual({ subscriptionsChecked: 1, purchasesChecked: 0, ordersChecked: 1, refundsRecorded: 0, failures: 0 });
    expect(await sales()).toEqual(before);
  });

  it('does not ask again about a one-time purchase the webhook recorded', async () => {
    buy('rc_w1');
    order('GPA.rc_w1', usd(1, 990000000));
    await deliver({ oneTimeProductNotification: { version: '1.0', notificationType: 1, purchaseToken: 'rc_w1', sku: 'coins' } });
    expect(await sales()).toHaveLength(1);
    expect((await sweep()).purchasesChecked).toBe(0);
  });

  it('leaves a running subscription alone when Google does not know it', async () => {
    subscribe('rc_gone1');
    order('GPA.rc_gone1', usd(9, 990000000));
    await notify(4, 'rc_gone1', { time: NOW - 2 * DAY });
    const before = await subscription('rc_gone1');

    delete play[`${BASE}/${pkg}/purchases/subscriptionsv2/tokens/rc_gone1`];
    expect((await sweep()).subscriptionsChecked).toBe(1);
    expect(await subscription('rc_gone1')).toEqual(before);
  });

  it('ends a subscription that expired so long ago that Google forgot it', async () => {
    for (const [token, days] of [['rc_old1', 61], ['rc_old2', 59]] as const) {
      subscribe(token, { expires: NOW - days * DAY });
      order(`GPA.${token}`, usd(9, 990000000));
      await notify(4, token, { time: NOW - 90 * DAY });
      play[`${BASE}/${pkg}/purchases/subscriptionsv2/tokens/${token}`] = 410;
    }
    await sweep();
    expect(await subscription('rc_old1')).toMatchObject({ status: 'churned', will_renew: false });
    expect(await subscription('rc_old2')).toMatchObject({ status: 'active' });
    const [customer] = await rows(`SELECT active_subscriptions FROM customers WHERE app_user_id = 'google:rc_old1'`);
    expect(customer.active_subscriptions).toEqual([]);
  });

  it('brings back a subscription whose recovery from account hold was missed', async () => {
    subscribe('rc_h1');
    order('GPA.rc_h1', usd(9, 990000000));
    await notify(4, 'rc_h1', { time: NOW - 9 * DAY });
    subscribe('rc_h1', { state: 'ON_HOLD', expires: NOW - 5 * DAY });
    await notify(5, 'rc_h1', { time: NOW - 5 * DAY });
    expect((await subscription('rc_h1')).status).toBe('churned');

    subscribe('rc_h1');
    await sweep();
    expect((await subscription('rc_h1')).status).toBe('active');
  });

  it('does not revive a subscription that another one replaced', async () => {
    subscribe('rc_r1');
    order('GPA.rc_r1', usd(9, 990000000));
    await notify(4, 'rc_r1', { time: NOW - 3 * DAY });
    // Google still calls the old one canceled, with paid time left
    subscribe('rc_r1', { state: 'CANCELED', renews: false });
    subscribe('rc_r2', { plan: 'yearly', linkedPurchaseToken: 'rc_r1' });
    order('GPA.rc_r2', usd(99));
    await notify(4, 'rc_r2', { time: NOW - 2 * DAY });

    expect((await sweep()).subscriptionsChecked).toBe(1);
    expect((await subscription('rc_r1')).status).toBe('churned');
    expect((await subscription('rc_r2')).status).toBe('active');
  });

  it('leaves alone a subscription that churned long ago', async () => {
    subscribe('rc_c1', { state: 'EXPIRED', renews: false, expires: NOW - 121 * DAY });
    order('GPA.rc_c1', usd(9, 990000000), { created: NOW - 151 * DAY });
    await notify(13, 'rc_c1', { time: NOW - 2 * DAY });
    expect((await subscription('rc_c1')).status).toBe('churned');

    get.mockClear();
    expect((await sweep()).subscriptionsChecked).toBe(0);
    expect(get.mock.calls.map((c: any[]) => c[0])).toEqual([`${BASE}/${pkg}/purchases/voidedpurchases?type=1`]);
  });

  it('carries on past a token that fails with 503', async () => {
    subscribe('rc_f1');
    order('GPA.rc_f1', usd(9, 990000000));
    await notify(4, 'rc_f1', { time: NOW - 2 * DAY });
    subscribe('rc_f2');
    order('GPA.rc_f2', usd(9, 990000000));
    await notify(4, 'rc_f2', { time: NOW - 2 * DAY });

    play[`${BASE}/${pkg}/purchases/subscriptionsv2/tokens/rc_f1`] = 503;
    subscribe('rc_f2', { state: 'EXPIRED', renews: false });
    const summary = await sweep();
    expect(summary.failures).toBe(1);
    // The failing token is left as it was, and the other one still ran
    expect(await subscription('rc_f1')).toMatchObject({ status: 'active' });
    expect(await subscription('rc_f2')).toMatchObject({ status: 'churned' });
    expect((await sales()).map((s) => s.store_transaction_id)).toEqual(['GPA.rc_f1', 'GPA.rc_f2']);
  });

  it.each([401, 403, 429])('stops at a %i instead of failing on everything else', async (status) => {
    for (const token of [`rc_x1-${status}`, `rc_x2-${status}`]) {
      subscribe(token);
      order(`GPA.${token}`, usd(9, 990000000));
      await notify(4, token, { time: NOW - 2 * DAY });
      play[`${BASE}/${pkg}/purchases/subscriptionsv2/tokens/${token}`] = status;
    }
    buy(`rc_x3-${status}`);
    await storedPurchaseNotification(`rc_x3-${status}`, 'coins');

    get.mockClear();
    expect((await sweep()).failures).toBe(1);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('checks every Android app, whatever happens to one of them', async () => {
    subscribe('rc_e1');
    order('GPA.rc_e1', usd(9, 990000000));
    await notify(4, 'rc_e1', { time: NOW - 2 * DAY });
    subscribe('rc_e1', { state: 'EXPIRED', renews: false });
    // Every other test's app is a 404 or worse here
    await runGoogleReconciliation(0);
    expect((await subscription('rc_e1')).status).toBe('churned');
  });

  it('checks an app that only a notification has named', async () => {
    await storedSubscriptionNotification('SUBSCRIPTION_PURCHASED', 'rc_new');
    subscribe('rc_new');
    order('GPA.rc_new', usd(9, 990000000));
    await runGoogleReconciliation(0);
    expect((await subscription('rc_new')).status).toBe('active');
    expect(await sales()).toHaveLength(1);
  });

  it('stops at once, for every app, when Google gives no access token', async () => {
    subscribe('rc_auth');
    order('GPA.rc_auth', usd(9, 990000000));
    await notify(4, 'rc_auth', { time: NOW - 2 * DAY });

    resetGoogleTokenCache();
    post.mockClear();
    get.mockClear();
    post.mockImplementationOnce(async () => {
      throw Object.assign(new Error('failed'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    });
    expect(await runGoogleReconciliation(0)).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
  });

  it('counts the wait for the next run from the last one, across restarts', async () => {
    const MINUTE = 60 * 1000;
    await rows(`DELETE FROM settings WHERE key = 'google_reconcile_last_run'`);
    // Never run: soon, but not at once
    expect(await untilFirstReconciliation(6 * HOUR)).toBe(MINUTE);
    expect(await untilFirstReconciliation(1000)).toBe(1000);

    await runScheduledReconciliation(0);
    const left = await untilFirstReconciliation(6 * HOUR);
    expect(left).toBeGreaterThan(6 * HOUR - MINUTE);
    expect(left).toBeLessThanOrEqual(6 * HOUR);
    expect(await untilFirstReconciliation(6 * HOUR, Date.now() + 4 * HOUR)).toBeLessThanOrEqual(2 * HOUR);
    expect(await untilFirstReconciliation(6 * HOUR, Date.now() + 7 * HOUR)).toBe(MINUTE);
  });

  it('does not overwrite newer webhook data', async () => {
    subscribe('rc_n1');
    order('GPA.rc_n1', usd(9, 990000000));
    await notify(4, 'rc_n1', { time: NOW - 2 * DAY });

    // A cancellation webhook event, applied with a time after the sweep's fetch
    await rows(
      `UPDATE subscriptions SET status = 'active', will_renew = false, updated_at = $1,
        last_verified_at = $1 WHERE store_original_transaction_id = 'rc_n1'`,
      [at(Date.now() + HOUR)]
    );
    // Google's answer is the stale one it gave when the purchase happened
    subscribe('rc_n1');
    await sweep();

    // The cancellation the webhook applied survives the older fetch
    expect(get.mock.calls.map((c: any[]) => c[0])).toContain(`${BASE}/${pkg}/purchases/subscriptionsv2/tokens/rc_n1`);
    expect(await subscription('rc_n1')).toMatchObject({ will_renew: false });
  });
});