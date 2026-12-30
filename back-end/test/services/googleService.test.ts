import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import axios from 'axios';
import crypto from 'crypto';
import {
  GoogleApiError,
  REQUEST_TIMEOUT_MS,
  getSubscription,
  getOrder,
  getProductPurchase,
  getSubscriptionProduct,
  getVoidedPurchases,
  intervalFromPeriod,
  moneyToNumber,
} from '../../src/services/googleService';
import { TOKEN_TIMEOUT_MS, resetGoogleTokenCache } from '../../src/utils/googleAuth';

const PACKAGE = 'com.some.thing';

describe('Google Play API client', () => {
  const savedConfig: any = {};

  beforeAll(async () => {
    // Enable Google like the reconcile tests do; only the token POST is stubbed
    const { googleConfig } = await import('../../src/config');
    Object.assign(savedConfig, { ...googleConfig });
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    Object.assign(googleConfig, {
      serviceAccountJson: JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: privateKey }),
      serviceAccountEmail: 'x@y.iam.gserviceaccount.com',
      serviceAccountKey: privateKey,
    });
  });

  afterAll(async () => {
    Object.assign((await import('../../src/config')).googleConfig, savedConfig);
    resetGoogleTokenCache();
  });

  function stubTokenEndpoint() {
    return spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'ya29.t', expires_in: 3600 } });
  }

  it('reads one subscription from the exact subscriptionsv2 URL with a timeout', async () => {
    const post = stubTokenEndpoint();
    const get = spyOn(axios, 'get').mockResolvedValue({
      data: { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' },
    });
    try {
      const token = 'tok+slash/x';
      const data = await getSubscription(token, PACKAGE);
      expect(data).toEqual({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' });

      const [url, config] = get.mock.calls[0];
      expect(url).toBe(
        `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
          `/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`
      );
      expect(config.timeout).toBe(REQUEST_TIMEOUT_MS);
      expect(config.headers.Authorization).toMatch(/^Bearer /);
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });

  it('reads one product purchase from the exact products URL with a timeout', async () => {
    const post = stubTokenEndpoint();
    const get = spyOn(axios, 'get').mockResolvedValue({ data: { orderId: 'GSO.1234' } });
    try {
      const token = 'tok%encoded?';
      await getProductPurchase('pro+yearly', token, PACKAGE);

      const [url, config] = get.mock.calls[0];
      expect(url).toBe(
        `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
          `/purchases/products/${encodeURIComponent('pro+yearly')}/tokens/${encodeURIComponent(token)}`
      );
      expect(config.timeout).toBe(REQUEST_TIMEOUT_MS);
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });

  it('lists voided purchases including subscriptions and follows nextPageToken', async () => {
    const post = stubTokenEndpoint();
    const get = spyOn(axios, 'get');
    try {
      get.mockResolvedValueOnce({
        data: {
          voidedPurchases: [{ purchaseToken: 'voided-a' }, { orderId: 'GS.0000-0000-0000' }],
          tokenPagination: { nextPageToken: 'page-2' },
        },
      });
      get.mockResolvedValueOnce({ data: { voidedPurchases: [{ purchaseToken: 'voided-b' }] } });

      const purchases = await getVoidedPurchases(PACKAGE);
      // The order ID stays, since that is what names the refunded charge
      expect(purchases).toEqual([
        { purchaseToken: 'voided-a' },
        { orderId: 'GS.0000-0000-0000' },
        { purchaseToken: 'voided-b' },
      ]);

      const [firstUrl, firstConfig] = get.mock.calls[0];
      expect(firstUrl).toBe(
        `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
          `/purchases/voidedpurchases?type=1`
      );
      // type=1 is required: the default (0) omits voided subscription purchases
      expect(firstConfig.timeout).toBe(REQUEST_TIMEOUT_MS);

      const [secondUrl] = get.mock.calls[1];
      expect(secondUrl).toBe(
        `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
          `/purchases/voidedpurchases?type=1&token=page-2`
      );
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });

  it('reads orders and subscription products from their exact URLs', async () => {
    const post = stubTokenEndpoint();
    const get = spyOn(axios, 'get').mockResolvedValue({ data: {} });
    try {
      await getOrder('GPA.1234-5678..0', PACKAGE);
      await getSubscriptionProduct('pro', PACKAGE);
      const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;
      expect(get.mock.calls.map(([url]) => url)).toEqual([`${base}/orders/GPA.1234-5678..0`, `${base}/subscriptions/pro`]);
      for (const [, config] of get.mock.calls) expect(config!.timeout).toBe(REQUEST_TIMEOUT_MS);
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });

  it('reads amounts with either part left out', () => {
    expect(moneyToNumber({ currencyCode: 'USD', units: '9', nanos: 990000000 })).toBeCloseTo(9.99, 6);
    expect(moneyToNumber({ currencyCode: 'USD', nanos: 990000000 })).toBeCloseTo(0.99, 6);
    expect(moneyToNumber({ currencyCode: 'JPY', units: '1200' })).toBe(1200);
    expect(moneyToNumber({ currencyCode: 'USD' })).toBe(0);
    expect(moneyToNumber(undefined)).toBeNull();
  });

  it.each([
    ['P1W', 'month'], ['P4W', 'month'], ['P1M', 'month'], ['P6M', 'month'], ['P12M', 'year'], ['P1Y', 'year'],
    ['P', null], ['nonsense', null], [undefined, null],
  ] as [string | undefined, string | null][])('counts a billing period of %s as %s', (period, interval) => {
    expect(intervalFromPeriod(period)).toBe(interval as any);
  });

  it('stops paging when Google returns no nextPageToken', async () => {
    const post = stubTokenEndpoint();
    const get = spyOn(axios, 'get').mockResolvedValue({
      data: { voidedPurchases: [{ purchaseToken: 'only-page' }] },
    });
    try {
      expect(await getVoidedPurchases(PACKAGE)).toEqual([{ purchaseToken: 'only-page' }]);
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });

  it('keeps the HTTP status on errors without leaking tokens or URLs', async () => {
    const post = stubTokenEndpoint();
    const secretToken = 'SUPER_SECRET_PURCHASE_TOKEN';
    const get = spyOn(axios, 'get').mockRejectedValue(
      Object.assign(new Error('not found'), { response: { status: 404, data: { error: { message: 'Not Found' } } } })
    );
    try {
      await expect(getSubscription(secretToken, PACKAGE)).rejects.toThrowError(GoogleApiError);
      const thrown: any = await getSubscription(secretToken, PACKAGE).catch((e) => e);
      expect(thrown.httpStatus).toBe(404);
      expect(thrown.message).not.toContain(secretToken);
      expect(thrown.message).not.toContain('androidpublisher.googleapis.com');
      expect(thrown.message).not.toContain('Bearer');

      const transient: any = await getSubscription(secretToken, PACKAGE).catch((e) => e);
      expect(transient.httpStatus).toBe(404);
    } finally {
      get.mockRestore();
      post.mockRestore();
    }
  });

  it('puts a timeout on the OAuth token request too', async () => {
    const post = spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'ya29.t', expires_in: 3600 } });
    try {
      resetGoogleTokenCache();
      const { getGoogleAccessToken } = await import('../../src/utils/googleAuth');
      expect(await getGoogleAccessToken()).toBe('ya29.t');

      const [, , config] = post.mock.calls[0];
      expect(config.timeout).toBe(TOKEN_TIMEOUT_MS);
    } finally {
      post.mockRestore();
      resetGoogleTokenCache();
    }
  });
});
