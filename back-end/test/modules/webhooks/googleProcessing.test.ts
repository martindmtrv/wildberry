import crypto from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import axios from 'axios';
import { googleConfig, reportingConfig } from '../../../src/config';
import { query } from '../../../src/database';
import { initializeDatabase } from '../../../src/database/init';
import { getDashboardSummary, getOverviewStats } from '../../../src/database/models/analytics';
import { updateProduct } from '../../../src/database/models/product';
import { processAppleNotification } from '../../../src/modules/webhooks/appleService';
import { processGoogleNotification, toGoogleEvent } from '../../../src/modules/webhooks/googleService';
import { resetGoogleTokenCache } from '../../../src/utils/googleAuth';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const at = (ms: number) => new Date(ms).toISOString();
const usd = (units: number, nanos = 0) => ({ currencyCode: 'USD', units: String(units), nanos });

describe('Google notification processing', () => {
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

  // Every test has an app of its own, with a monthly and a yearly plan
  beforeEach(() => {
    pkg = `com.example.app${++seq}`;
    play = {
      [`${BASE}/${pkg}/subscriptions/pro`]: {
        productId: 'pro',
        basePlans: [
          { basePlanId: 'monthly', autoRenewingBasePlanType: { billingPeriodDuration: 'P1M' } },
          { basePlanId: 'yearly', autoRenewingBasePlanType: { billingPeriodDuration: 'P1Y' } },
          { basePlanId: 'pass', prepaidBasePlanType: { billingPeriodDuration: 'P1Y' } },
        ],
      },
    };
    get.mockClear();
  });

  const rows = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows;
  const subscription = async (token: string) =>
    (await rows('SELECT * FROM subscriptions WHERE store_original_transaction_id = $1', [token]))[0];
  const sales = (type?: string) =>
    rows(
      `SELECT t.*, p.store_product_id, to_char(t.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created
       FROM transactions t JOIN apps a ON a.id = t.app_id LEFT JOIN products p ON p.id = t.product_id
       WHERE a.bundle_id = $1 AND a.platform = 'android' AND ($2::text IS NULL OR t.type = $2) ORDER BY t.id`,
      [pkg, type ?? null]
    );
  const appId = async (platform = 'android') =>
    (await rows('SELECT id FROM apps WHERE bundle_id = $1 AND platform = $2', [pkg, platform]))[0]?.id;
  const stats = async () =>
    getOverviewStats({ startDate: at(NOW - 900 * DAY), endDate: at(NOW + DAY), appId: String(await appId()) } as any);
  const netRevenue = async () =>
    (await getDashboardSummary({ startDate: at(NOW - 900 * DAY), endDate: at(NOW + DAY), appId: String(await appId()) } as any))
      .revenue.allTime;

  const deliver = (body: object, { time = NOW as number | null, id = `msg-${++seq}` } = {}) => {
    const payload = { version: '1.0', packageName: pkg, ...(time === null ? {} : { eventTimeMillis: String(time) }), ...body };
    return processGoogleNotification(id, toGoogleEvent(payload)!, payload);
  };
  const notify = (notificationType: number, token: string, options?: { time?: number | null; id?: string }) =>
    deliver({ subscriptionNotification: { version: '1.0', notificationType, purchaseToken: token } }, options);
  const notifyOneTime = (notificationType: number, token: string, sku: string) =>
    deliver({ oneTimeProductNotification: { version: '1.0', notificationType, purchaseToken: token, sku } });
  const notifyVoided = (orderId: string, { refundType = 1 } = {}) =>
    deliver({ voidedPurchaseNotification: { purchaseToken: 'any', orderId, productType: 1, refundType } });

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

  const listPlans = (plans: any[]) => {
    play[`${BASE}/${pkg}/subscriptions/pro`] = {
      productId: 'pro',
      basePlans: plans.map((plan) => ({ state: 'ACTIVE', autoRenewingBasePlanType: { billingPeriodDuration: 'P1M' }, ...plan })),
    };
  };

  describe('subscriptions', () => {
    it('records a new subscription as a sale at what was paid', async () => {
      subscribe('a1');
      order('GPA.a1', usd(10, 890000000), { created: NOW - 10 * DAY });
      expect(await notify(4, 'a1')).toBe(true);

      const [sale, ...more] = await sales();
      expect(more).toHaveLength(0);
      expect(sale.store_transaction_id).toBe('GPA.a1');
      expect(sale.type).toBe('subscription');
      expect(Number(sale.amount)).toBe(10.89);
      // Tax is in what was paid; what it counts for is the product's price
      expect(Number(sale.normalized_amount)).toBe(9.99);
      expect(sale.environment).toBe('Production');
      expect(sale.created).toBe(at(NOW - 10 * DAY).slice(0, 19));

      const sub = await subscription('a1');
      expect(sub.status).toBe('active');
      expect(sub.interval).toBe('month');
      expect(sub.will_renew).toBe(true);
      expect(Number(sub.amount)).toBe(9.99);

      const customer = (await rows(`SELECT * FROM customers WHERE app_user_id = 'google:a1'`))[0];
      expect(customer.active_subscriptions).toEqual(['pro:monthly']);
      expect(customer.latest_expiration_date).not.toBeNull();
    });

    it('keeps one subscription across renewals, with a sale for each', async () => {
      subscribe('b1', { orderId: 'GPA.b' });
      order('GPA.b', usd(9, 990000000));
      await notify(4, 'b1', { time: NOW - 2 * HOUR });
      subscribe('b1', { orderId: 'GPA.b..0', expires: NOW + 50 * DAY });
      order('GPA.b..0', usd(9, 990000000));
      await notify(2, 'b1', { time: NOW - HOUR });

      expect((await sales()).map((s) => s.store_transaction_id)).toEqual(['GPA.b', 'GPA.b..0']);
      expect(await rows('SELECT 1 FROM subscriptions WHERE app_id = $1', [await appId()])).toHaveLength(1);
      expect((await stats()).mrr).toBeCloseTo(9.99, 2);
    });

    it('keeps a canceled subscription active until it expires, and renewing again once restarted', async () => {
      subscribe('c1');
      order('GPA.c1', usd(9, 990000000));
      await notify(4, 'c1', { time: NOW - 4 * HOUR });
      subscribe('c1', { state: 'CANCELED', renews: false });
      await notify(3, 'c1', { time: NOW - 3 * HOUR });
      expect(await subscription('c1')).toMatchObject({ status: 'active', will_renew: false });

      subscribe('c1');
      await notify(7, 'c1', { time: NOW - 2 * HOUR });
      expect(await subscription('c1')).toMatchObject({ status: 'active', will_renew: true });

      subscribe('c1', { state: 'CANCELED', renews: false, expires: NOW - 1000 });
      await notify(3, 'c1', { time: NOW - HOUR });
      expect(await subscription('c1')).toMatchObject({ status: 'churned', will_renew: false });
    });

    it.each([
      ['ON_HOLD', 5, 'churned'],
      ['PAUSED', 10, 'churned'],
      ['EXPIRED', 13, 'churned'],
      ['EXPIRED', 12, 'churned'],
      ['IN_GRACE_PERIOD', 6, 'active'],
    ])('takes the status from Google: %s (type %i) is %s', async (state, code, status) => {
      const token = `d${++seq}`;
      subscribe(token);
      order(`GPA.${token}`, usd(9, 990000000));
      await notify(4, token, { time: NOW - HOUR });
      subscribe(token, { state });
      await notify(code, token);
      expect((await subscription(token)).status).toBe(status);
      const customer = (await rows('SELECT active_subscriptions a FROM customers WHERE app_user_id = $1', [`google:${token}`]))[0];
      expect(customer.a).toEqual(status === 'active' ? ['pro:monthly'] : []);
    });

    it('stays recovered until the next renewal', async () => {
      subscribe('e1', { state: 'ON_HOLD' });
      order('GPA.e1', usd(9, 990000000));
      await notify(5, 'e1', { time: NOW - 4 * HOUR });
      subscribe('e1');
      await notify(1, 'e1', { time: NOW - 3 * HOUR });
      expect((await subscription('e1')).status).toBe('recovered');
      await notify(19, 'e1', { time: NOW - 2 * HOUR });
      expect((await subscription('e1')).status).toBe('recovered');
      await notify(2, 'e1', { time: NOW - HOUR });
      expect((await subscription('e1')).status).toBe('active');
    });

    it('counts a free trial for nothing until it is paid for', async () => {
      subscribe('f1', { orderId: 'GPA.f', item: { offerPhase: { freeTrial: {} } } });
      order('GPA.f', usd(0));
      await notify(4, 'f1', { time: NOW - 2 * HOUR });
      expect(await stats()).toMatchObject({ mrr: 0, totalRevenue: 0 });
      expect((await subscription('f1')).status).toBe('active');

      subscribe('f1', { orderId: 'GPA.f..0' });
      order('GPA.f..0', usd(9, 990000000));
      await notify(2, 'f1', { time: NOW - HOUR });
      const after = await stats();
      expect(after.mrr).toBeCloseTo(9.99, 2);
      expect(after.totalRevenue).toBeCloseTo(9.99, 2);
    });

    it('counts a yearly plan a twelfth a month, apart from the monthly one', async () => {
      subscribe('g1', { plan: 'yearly', price: usd(120) });
      order('GPA.g1', usd(120));
      await notify(4, 'g1');
      expect((await subscription('g1')).interval).toBe('year');
      expect((await stats()).mrr).toBeCloseTo(10, 2);

      subscribe('g2');
      order('GPA.g2', usd(9, 990000000));
      await notify(4, 'g2');
      expect((await stats()).mrr).toBeCloseTo(19.99, 2);
      const products = await rows('SELECT store_product_id, price FROM products WHERE app_id = $1 ORDER BY 1', [await appId()]);
      expect(products.map((p) => [p.store_product_id, Number(p.price)])).toEqual([['pro:monthly', 9.99], ['pro:yearly', 120]]);
    });

    it('records a prepaid plan, which never renews, at its order price', async () => {
      subscribe('h1', { plan: 'pass', item: { autoRenewingPlan: undefined, prepaidPlan: {} } });
      order('GPA.h1', usd(60), { lineItems: [{ productId: 'pro', listingPrice: usd(50) }] });
      await notify(4, 'h1');
      const sub = await subscription('h1');
      expect(sub).toMatchObject({ will_renew: false, interval: 'year', status: 'active' });
      expect(Number(sub.normalized_amount)).toBe(50);
    });

    it("records a license tester's purchase, but not in the revenue figures", async () => {
      // With no order to look up, which test purchases may not have
      subscribe('i1', { testPurchase: {} });
      await notify(4, 'i1');
      expect((await subscription('i1')).environment).toBe('Sandbox');
      expect((await sales())[0].environment).toBe('Sandbox');
      expect(await stats()).toMatchObject({ mrr: 0, totalRevenue: 0, activeSubscriptions: 0 });
    });

    it('processes a message once', async () => {
      subscribe('j1');
      order('GPA.j1', usd(9, 990000000));
      expect(await notify(4, 'j1', { id: 'same' })).toBe(true);
      const calls = get.mock.calls.length;
      expect(await notify(4, 'j1', { id: 'same' })).toBe(false);
      expect(get.mock.calls.length).toBe(calls);
      expect(await sales()).toHaveLength(1);
    });

    it('processes a message once when it arrives twice at the same time', async () => {
      subscribe('j2');
      order('GPA.j2', usd(9, 990000000));
      const results = await Promise.all([notify(4, 'j2', { id: 'twice' }), notify(4, 'j2', { id: 'twice' })]);
      expect(results.sort()).toEqual([false, true]);
      expect(await sales()).toHaveLength(1);
    });

    it('never lets an older notification undo a newer one, but still records its sale', async () => {
      subscribe('k1', { state: 'EXPIRED', orderId: 'GPA.k..1' });
      order('GPA.k..1', usd(9, 990000000));
      await notify(13, 'k1', { time: NOW });
      subscribe('k1', { orderId: 'GPA.k..0' });
      order('GPA.k..0', usd(9, 990000000));
      await notify(2, 'k1', { time: NOW - DAY });
      expect((await subscription('k1')).status).toBe('churned');
      expect(await sales()).toHaveLength(2);
    });

    it('only stores a notification for a purchase Google does not have', async () => {
      expect(await notify(4, 'gone', { id: 'gone-1' })).toBe(true);
      expect(await rows(`SELECT 1 FROM google_notifications WHERE message_id = 'gone-1'`)).toHaveLength(1);
      expect(await appId()).toBeUndefined();
    });

    it.each([403, 429, 503])('stores nothing when Google answers %i, so the retry works', async (status) => {
      const token = `l${++seq}`;
      const id = `retry-${status}`;
      subscribe(token);
      play[`${BASE}/${pkg}/orders/GPA.${token}`] = status;
      await expect(notify(4, token, { id })).rejects.toThrow(String(status));
      expect(await rows('SELECT 1 FROM google_notifications WHERE message_id = $1', [id])).toHaveLength(0);
      expect(await subscription(token)).toBeUndefined();

      order(`GPA.${token}`, usd(9, 990000000));
      expect(await notify(4, token, { id })).toBe(true);
      expect(await sales()).toHaveLength(1);
    });

    it('replaces the old purchase on a plan change, for the same customer', async () => {
      subscribe('m1');
      order('GPA.m1', usd(9, 990000000));
      await notify(4, 'm1', { time: NOW - HOUR });
      subscribe('m2', { plan: 'yearly', price: usd(120), linkedPurchaseToken: 'm1' });
      order('GPA.m2', usd(120));
      await notify(4, 'm2');

      const [before, after] = [await subscription('m1'), await subscription('m2')];
      expect(before).toMatchObject({ status: 'churned', will_renew: false });
      expect(after.customer_id).toBe(before.customer_id);
      expect((await stats()).mrr).toBeCloseTo(10, 2);
      const customer = (await rows('SELECT active_subscriptions a FROM customers WHERE id = $1', [after.customer_id]))[0];
      expect(customer.a).toEqual(['pro:yearly']);
    });

    it('does not revive a replaced purchase on a later notification', async () => {
      subscribe('xr1');
      order('GPA.xr1', usd(9, 990000000));
      await notify(4, 'xr1', { time: NOW - 3 * HOUR });
      subscribe('xr2', { plan: 'yearly', price: usd(120), linkedPurchaseToken: 'xr1' });
      order('GPA.xr2', usd(120));
      await notify(4, 'xr2', { time: NOW - 2 * HOUR });
      // Google still calls the old one canceled, with paid time left
      subscribe('xr1', { state: 'CANCELED', renews: false });
      await notify(3, 'xr1', { time: NOW - HOUR });

      expect(await subscription('xr1')).toMatchObject({ status: 'churned', will_renew: false });
      expect((await stats()).mrr).toBeCloseTo(10, 2);
    });

    it('knows a purchase was replaced when it hears of the replacement first', async () => {
      subscribe('xs2', { plan: 'yearly', price: usd(120), linkedPurchaseToken: 'xs1' });
      order('GPA.xs2', usd(120));
      await notify(4, 'xs2', { time: NOW - HOUR });
      subscribe('xs1', { state: 'CANCELED', renews: false });
      order('GPA.xs1', usd(9, 990000000));
      await notify(3, 'xs1');

      const [before, after] = [await subscription('xs1'), await subscription('xs2')];
      expect(before).toMatchObject({ status: 'churned', will_renew: false, customer_id: after.customer_id });
      expect(after.status).toBe('active');
      expect((await stats()).mrr).toBeCloseTo(10, 2);
      // It was still paid for
      expect(await sales()).toHaveLength(2);
    });

    it('has a renewal retried until its order is paid', async () => {
      subscribe('xp1', { orderId: 'GPA.xp..0' });
      order('GPA.xp..0', usd(9, 990000000), { state: 'PENDING' });
      await expect(notify(2, 'xp1', { id: 'pending-renewal' })).rejects.toThrow('not paid yet');
      expect(await rows(`SELECT 1 FROM google_notifications WHERE message_id = 'pending-renewal'`)).toHaveLength(0);

      order('GPA.xp..0', usd(9, 990000000));
      expect(await notify(2, 'xp1', { id: 'pending-renewal' })).toBe(true);
      expect(await sales()).toHaveLength(1);
    });

    it('applies the status without the sale once an order has been missing for a day', async () => {
      subscribe('xq1');
      expect(await notify(4, 'xq1', { time: NOW - 25 * HOUR })).toBe(true);
      expect((await subscription('xq1')).status).toBe('active');
      expect(await sales()).toHaveLength(0);
    });

    it.each(['PENDING', 'PENDING_PURCHASE_CANCELED'])('writes no sale for a %s purchase', async (state) => {
      const token = `n${++seq}`;
      subscribe(token, { state, orderId: undefined });
      await notify(20, token);
      expect(await subscription(token)).toBeUndefined();
      expect(await appId()).toBeUndefined();
    });

    it("uses the app's own account ID for the customer when it sets one", async () => {
      subscribe('o1', { externalAccountIdentifiers: { obfuscatedExternalAccountId: 'user-42' } });
      order('GPA.o1', usd(9, 990000000));
      await notify(4, 'o1');
      const customer = (await rows(`SELECT id FROM customers WHERE app_user_id = 'user-42'`))[0];
      expect((await subscription('o1')).customer_id).toBe(customer.id);
    });

    it('matches a product made in the dashboard by its name', async () => {
      const id = (await rows(`INSERT INTO apps (name, bundle_id, platform) VALUES ('Mine', $1, 'android') RETURNING id`, [pkg]))[0].id;
      await rows(`INSERT INTO products (name, app_id, type, price, currency) VALUES ('pro', $1, 'subscription', 8, 'EUR')`, [id]);
      listPlans([{ basePlanId: 'monthly' }, { basePlanId: 'next', state: 'DRAFT' }]);
      subscribe('p1');
      order('GPA.p1', usd(9, 990000000));
      await notify(4, 'p1');
      expect(await rows('SELECT 1 FROM products WHERE app_id = $1', [id])).toHaveLength(1);
      expect(Number((await sales())[0].normalized_amount)).toBe(8);
    });

    it('ties no dashboard product to one of several plans', async () => {
      const id = (await rows(`INSERT INTO apps (name, bundle_id, platform) VALUES ('Mine', $1, 'android') RETURNING id`, [pkg]))[0].id;
      await rows(`INSERT INTO products (name, app_id, type, price, currency) VALUES ('pro', $1, 'subscription', 99, 'USD')`, [id]);
      await rows(`INSERT INTO products (name, app_id, type, price, currency) VALUES ('pro:yearly', $1, 'subscription', 90, 'USD')`, [id]);
      subscribe('multi1');
      order('GPA.multi1', usd(9, 990000000));
      await notify(4, 'multi1');
      subscribe('multi2', { plan: 'yearly', price: usd(99) });
      order('GPA.multi2', usd(99));
      await notify(4, 'multi2');

      const [monthly, yearly] = await sales();
      expect(Number(monthly.normalized_amount)).toBe(9.99);
      // Its full name does say which plan is meant
      expect(Number(yearly.normalized_amount)).toBe(90);
      expect((await rows(`SELECT store_product_id s FROM products WHERE app_id = $1 AND name = 'pro'`, [id]))[0].s).toBeNull();
    });

    it("prices a product in the reporting currency, whatever its first buyer paid in", async () => {
      listPlans([{
        basePlanId: 'monthly',
        regionalConfigs: [
          { regionCode: 'EC', price: usd(5) },
          { regionCode: 'JP', price: { currencyCode: 'JPY', units: '1200' } },
          { regionCode: 'US', price: usd(7, 990000000) },
        ],
      }]);
      const yen = { currencyCode: 'JPY', units: '1200' };
      subscribe('yen1', { price: yen });
      order('GPA.yen1', yen);
      await notify(4, 'yen1');

      const [sale] = await sales();
      expect(sale).toMatchObject({ currency: 'JPY' });
      expect([Number(sale.amount), Number(sale.normalized_amount)]).toEqual([1200, 7.99]);
      expect((await rows('SELECT price, currency FROM products WHERE app_id = $1', [await appId()]))[0]).toMatchObject({ price: '7.99', currency: 'USD' });
      expect((await stats()).mrr).toBeCloseTo(7.99, 2);
    });

    it('counts a sale as nothing, not as a foreign amount, until its product has a price', async () => {
      const yen = { currencyCode: 'JPY', units: '1200' };
      subscribe('yen2', { price: yen });
      order('GPA.yen2', yen);
      await notify(4, 'yen2');
      expect(await stats()).toMatchObject({ mrr: 0, totalRevenue: 0 });

      await updateProduct(String((await sales())[0].product_id), { price: 8 } as any, new Date(NOW - 900 * DAY));
      expect(await stats()).toMatchObject({ mrr: 8, totalRevenue: 8 });
    });

    it('uses the configured reporting currency, on the dashboard too', async () => {
      reportingConfig.currency = 'EUR';
      try {
        listPlans([{ basePlanId: 'monthly', otherRegionsConfig: { usdPrice: usd(8), eurPrice: { currencyCode: 'EUR', units: '7' } } }]);
        subscribe('eur1');
        order('GPA.eur1', usd(9, 990000000));
        await notify(4, 'eur1');
        expect(Number((await sales())[0].normalized_amount)).toBe(7);
        expect((await getDashboardSummary({ startDate: at(NOW - DAY), endDate: at(NOW) } as any)).revenue.currency).toBe('EUR');
      } finally {
        reportingConfig.currency = undefined;
      }
    });

    it('records every renewal when several are processed late', async () => {
      subscribe('late', { orderId: 'GPA.late' });
      order('GPA.late', usd(9, 990000000), { created: NOW - 30 * DAY });
      await notify(4, 'late', { time: NOW - 30 * DAY });

      subscribe('late', { orderId: 'GPA.late..2' });
      order('GPA.late..0', usd(9, 990000000), { created: NOW - 21 * DAY });
      order('GPA.late..1', usd(9, 990000000), { created: NOW - 14 * DAY, state: 'REFUNDED' });
      order('GPA.late..2', usd(9, 990000000), { created: NOW - 7 * DAY });
      for (const _ of [0, 1, 2]) await notify(2, 'late');

      const recorded = (await sales()).map((s) => [s.store_transaction_id, s.type, s.created.slice(0, 10)]);
      expect(recorded.filter(([, type]) => type !== 'refund')).toEqual([
        ['GPA.late', 'subscription', at(NOW - 30 * DAY).slice(0, 10)],
        ['GPA.late..0', 'subscription', at(NOW - 21 * DAY).slice(0, 10)],
        ['GPA.late..1', 'subscription', at(NOW - 14 * DAY).slice(0, 10)],
        ['GPA.late..2', 'subscription', at(NOW - 7 * DAY).slice(0, 10)],
      ]);
      expect(await sales('refund')).toHaveLength(1);

      // Once on record, none is asked for again but the latest
      get.mockClear();
      await notify(2, 'late');
      expect(get.mock.calls.filter(([url]: any[]) => url.includes('/orders/'))).toHaveLength(1);
    });

    it("survives backfilling a product's price", async () => {
      subscribe('q1');
      order('GPA.q1', usd(9, 990000000));
      await notify(4, 'q1');
      const product = (await sales())[0].product_id;
      await updateProduct(String(product), { price: 12.99 } as any, new Date(NOW - 900 * DAY));
      expect(Number((await sales())[0].normalized_amount)).toBe(12.99);
      expect((await stats()).mrr).toBeCloseTo(12.99, 2);
    });

    it('stores a long purchase token', async () => {
      const token = 'x'.repeat(400);
      subscribe(token, { orderId: 'GPA.long' });
      order('GPA.long', usd(9, 990000000));
      await notify(4, token);
      expect((await subscription(token)).status).toBe('active');
    });
  });

  it('stores the notification as sent, with its time in UTC or none', async () => {
    subscribe('r1');
    order('GPA.r1', usd(9, 990000000));
    await notify(4, 'r1', { id: 'with-time', time: 1503349566168 });
    await notify(4, 'r1', { id: 'without-time', time: null });
    const stored = await rows(
      `SELECT message_id, payload, to_char(event_time, 'YYYY-MM-DD HH24:MI:SS') AS t FROM google_notifications
       WHERE message_id IN ('with-time', 'without-time') ORDER BY message_id`
    );
    expect(stored.map((s) => s.t)).toEqual(['2017-08-21 21:06:06', null]);
    expect(stored[0].payload.subscriptionNotification).toEqual({ version: '1.0', notificationType: 4, purchaseToken: 'r1' });
  });

  it('keeps the iOS and Android apps of one identifier apart', async () => {
    await processAppleNotification({
      notificationType: 'SUBSCRIBED',
      notificationUUID: `both-${pkg}`,
      signedDate: NOW,
      data: { bundleId: pkg, environment: 'Production' },
      transaction: {
        transactionId: `both-${pkg}`, originalTransactionId: `both-${pkg}`, bundleId: pkg, productId: 'pro',
        type: 'Auto-Renewable Subscription', purchaseDate: NOW, expiresDate: NOW + 30 * DAY, price: 4990, currency: 'USD',
      },
    } as any);
    subscribe('s1');
    order('GPA.s1', usd(9, 990000000));
    await notify(4, 's1');

    const [ios, android] = [await appId('ios'), await appId('android')];
    expect(ios).not.toBe(android);
    const byApp = await rows('SELECT app_id, amount FROM transactions WHERE app_id IN ($1, $2)', [ios, android]);
    expect(Object.fromEntries(byApp.map((t) => [t.app_id, Number(t.amount)]))).toEqual({ [ios]: 4.99, [android]: 9.99 });
  });

  describe('one-time products', () => {
    const buy = (token: string, purchase: object = {}) => {
      play[`${BASE}/${pkg}/purchases/products/coins/tokens/${token}`] = {
        purchaseState: 0, orderId: `GPA.${token}`, purchaseTimeMillis: String(NOW - DAY), ...purchase,
      };
    };

    it('records a purchase as a sale', async () => {
      buy('t1');
      order('GPA.t1', usd(1, 990000000));
      await notifyOneTime(1, 't1', 'coins');
      const [sale] = await sales();
      expect(sale).toMatchObject({ type: 'one_time', store_transaction_id: 'GPA.t1', store_product_id: 'coins', environment: 'Production' });
      expect(Number(sale.amount)).toBe(1.99);
      expect(await netRevenue()).toBeCloseTo(1.99, 2);
    });

    it('takes the price of the option it was bought with, in the reporting currency', async () => {
      const yen = { currencyCode: 'JPY', units: '300' };
      play[`${BASE}/${pkg}/oneTimeProducts/coins`] = {
        purchaseOptions: [
          { purchaseOptionId: 'rent', state: 'ACTIVE', regionalPricingAndAvailabilityConfigs: [{ regionCode: 'US', price: usd(1) }] },
          { purchaseOptionId: 'buy', state: 'ACTIVE', regionalPricingAndAvailabilityConfigs: [{ regionCode: 'US', price: usd(2) }] },
        ],
      };
      buy('option');
      order('GPA.option', yen, { lineItems: [{ productId: 'coins', listingPrice: yen, oneTimePurchaseDetails: { purchaseOptionId: 'buy' } }] });
      await notifyOneTime(1, 'option', 'coins');
      expect(await netRevenue()).toBe(2);
    });

    it('counts every item of a multi-quantity purchase, at the price of one', async () => {
      buy('t2', { quantity: 3 });
      order('GPA.t2', usd(6), { lineItems: [{ productId: 'coins', listingPrice: usd(2), total: usd(6) }] });
      await notifyOneTime(1, 't2', 'coins');
      expect(Number((await rows('SELECT price FROM products WHERE app_id = $1', [await appId()]))[0].price)).toBe(2);
      expect(await netRevenue()).toBeCloseTo(6, 2);
    });

    it.each([
      ['pending', { purchaseState: 2 }],
      ['canceled', { purchaseState: 1 }],
      ['rewarded', { purchaseType: 2 }],
    ])('writes no sale for a %s purchase', async (_, purchase) => {
      const token = `u${++seq}`;
      buy(token, purchase);
      await notifyOneTime(1, token, 'coins');
      expect(await sales()).toHaveLength(0);
    });

    it('writes nothing for a cancellation or a Play Games reward', async () => {
      buy('u-none');
      await notifyOneTime(2, 'u-none', 'coins');
      await notifyOneTime(3, 'u-none', 'coins');
      expect(await sales()).toHaveLength(0);
      expect(get).not.toHaveBeenCalled();
    });

    it('records a promo code purchase as free, and the next one at its price', async () => {
      buy('v1', { purchaseType: 1 });
      await notifyOneTime(1, 'v1', 'coins');
      expect(Number((await sales())[0].amount)).toBe(0);
      buy('v2');
      order('GPA.v2', usd(1, 990000000));
      await notifyOneTime(1, 'v2', 'coins');
      expect(await netRevenue()).toBeCloseTo(1.99, 2);
    });

    it('leaves a test purchase, which may have no order, out of the revenue', async () => {
      buy('w1', { purchaseType: 0, orderId: undefined });
      await notifyOneTime(1, 'w1', 'coins');
      expect((await sales())[0]).toMatchObject({ environment: 'Sandbox', store_transaction_id: 'w1' });
      expect(await netRevenue()).toBe(0);
    });

    it('records no sale without knowing its amount', async () => {
      buy('w2');
      await expect(notifyOneTime(1, 'w2', 'coins')).rejects.toThrow('gave no amount');
      expect(await sales()).toHaveLength(0);

      // Google has it by the time Pub/Sub tries again
      order('GPA.w2', usd(1, 990000000));
      await notifyOneTime(1, 'w2', 'coins');
      expect(await sales()).toHaveLength(1);
    });
  });

  describe('refunds', () => {
    it('takes back the refunded renewal and no other, once', async () => {
      for (const [n, orderId] of ['GPA.x', 'GPA.x..0'].entries()) {
        subscribe('x1', { orderId });
        order(orderId, usd(9, 990000000));
        await notify(n ? 2 : 4, 'x1', { time: NOW - (3 - n) * HOUR });
      }
      await notifyVoided('GPA.x..0');
      await notifyVoided('GPA.x..0');

      const refunds = await sales('refund');
      expect(refunds.map((r) => r.store_transaction_id)).toEqual(['refund:GPA.x..0']);
      expect(refunds[0]).toMatchObject({ currency: 'USD', environment: 'Production', store_product_id: 'pro:monthly' });
      expect(await netRevenue()).toBeCloseTo(9.99, 2);
      // Only losing the subscription ends it
      expect((await subscription('x1')).status).toBe('active');
    });

    it('only stores a refund of a sale it never recorded, or of part of one', async () => {
      expect(await notifyVoided('GPA.unknown')).toBe(true);
      subscribe('y1');
      order('GPA.y1', usd(9, 990000000));
      await notify(4, 'y1');
      expect(await notifyVoided('GPA.y1', { refundType: 2 })).toBe(true);
      expect(await sales('refund')).toHaveLength(0);
    });

    it('records the refund with the sale when the refund came first', async () => {
      await notifyVoided('GPA.z1');
      subscribe('z1', { state: 'EXPIRED' });
      order('GPA.z1', usd(9, 990000000), { state: 'REFUNDED', lastEventTime: at(NOW) });
      await notify(12, 'z1');
      expect(await sales()).toHaveLength(2);
      expect(await netRevenue()).toBe(0);
    });
  });
});
