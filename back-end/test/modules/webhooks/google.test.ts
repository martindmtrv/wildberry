import { beforeAll, describe, expect, it, spyOn } from 'bun:test';
import request from 'supertest';
import { parseGooglePush, verifyGooglePush } from '../../../src/utils/googleVerify';
import * as googleVerify from '../../../src/utils/googleVerify';
import Logger from '../../../src/utils/Logger';
import { toGoogleEvent } from '../../../src/modules/webhooks/googleService';

const WEBHOOK = '/api/v1/webhooks/google';

const pushBody = (data: object, messageId?: string) => ({
  message: {
    data: Buffer.from(JSON.stringify(data)).toString('base64'),
    ...(messageId ? { messageId } : {}),
  },
  subscription: 'projects/pub-sub-test/subscriptions/rtdn',
});

// Spec samples from the RTDN reference, not invented shapes. A real
// subscription notification carries only version, notificationType and
// purchaseToken: no paymentState, no orderId, no product ID.
const subscriptionSample = (notificationType: number, token = 'PURCHASE_TOKEN') => ({
  version: '1.0',
  packageName: 'com.some.thing',
  eventTimeMillis: '1503349566168',
  subscriptionNotification: { version: '1.0', notificationType, purchaseToken: token },
});

describe('Google webhook', () => {
  describe('parseGooglePush', () => {
    it('decodes the base64 payload of a Pub/Sub message', () => {
      const message = parseGooglePush(
        pushBody({ subscriptionNotification: { notificationType: 3 } }, '7218591234567890')
      );
      expect(message.messageId).toBe('7218591234567890');
      expect(message.payload.subscriptionNotification.notificationType).toBe(3);
    });

    it('throws when the message has no data', () => {
      expect(() => parseGooglePush({ message: {} })).toThrow(/Missing message.data/);
    });

    it('throws when the data is not base64-encoded JSON', () => {
      const body = { message: { data: 'not-json' } };
      // 'not-json' decodes as base64 with errors replaced, which must fail parsing
      expect(() => parseGooglePush(body)).toThrow(/not base64-encoded JSON|does not decode/);
    });

    it('throws when the data decodes to a non-object', () => {
      const body = { message: { data: Buffer.from('"hello"').toString('base64') } };
      expect(() => parseGooglePush(body)).toThrow(/does not decode to an object/);
    });
  });

  describe('toGoogleEvent: subscription codes', () => {
    // Every code in Google's RTDN reference table, 1-13 and 17-22
    const cases: [number, string][] = [
      [1, 'SUBSCRIPTION_RECOVERED'],
      [2, 'SUBSCRIPTION_RENEWED'],
      [3, 'SUBSCRIPTION_CANCELED'],
      [4, 'SUBSCRIPTION_PURCHASED'],
      [5, 'SUBSCRIPTION_ON_HOLD'],
      [6, 'SUBSCRIPTION_IN_GRACE_PERIOD'],
      [7, 'SUBSCRIPTION_RESTARTED'],
      [8, 'SUBSCRIPTION_PRICE_CHANGE_CONFIRMED'],
      [9, 'SUBSCRIPTION_DEFERRED'],
      [10, 'SUBSCRIPTION_PAUSED'],
      [11, 'SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED'],
      [12, 'SUBSCRIPTION_REVOKED'],
      [13, 'SUBSCRIPTION_EXPIRED'],
      [17, 'SUBSCRIPTION_ITEMS_CHANGED'],
      [18, 'SUBSCRIPTION_CANCELLATION_SCHEDULED'],
      [19, 'SUBSCRIPTION_PRICE_CHANGE_UPDATED'],
      [20, 'SUBSCRIPTION_PENDING_PURCHASE_CANCELED'],
      [21, 'SUBSCRIPTION_PLAN_TRANSITION_UPDATED'],
      [22, 'SUBSCRIPTION_PRICE_STEP_UP_CONSENT_UPDATED'],
    ];

    it.each(cases)('names code %i as %s', (code, name) => {
      const event = toGoogleEvent(subscriptionSample(code));
      expect(event).toMatchObject({ kind: 'subscription', type: name, code });
    });

    it('carries the spec sample\'s fields and nothing invented', () => {
      const event = toGoogleEvent(subscriptionSample(4))!;
      expect(event.kind).toBe('subscription');
      expect(event.type).toBe('SUBSCRIPTION_PURCHASED');
      expect(event.packageName).toBe('com.some.thing');
      expect(event.purchaseToken).toBe('PURCHASE_TOKEN');
      // No product, order or payment state exists on subscription notifications
      expect(event.productId).toBeUndefined();
      expect((event as any).orderId).toBeUndefined();
    });

    it('marks an unknown numeric code rather than guessing a status', () => {
      for (const code of [14, 15, 16, 99]) {
        expect(toGoogleEvent(subscriptionSample(code))?.type).toBe(`SUBSCRIPTION_UNKNOWN_${code}`);
      }
    });

    it('survives a notification without any fields', () => {
      const event = toGoogleEvent({ subscriptionNotification: {} });
      expect(event?.kind).toBe('subscription');
      expect(event?.type).toBe('SUBSCRIPTION_UNKNOWN');
    });
  });

  describe('toGoogleEvent: one-time codes', () => {
    const oneTimeSample = (notificationType: number, sku = 'my.sku') => ({
      version: '1.0',
      packageName: 'com.some.thing',
      eventTimeMillis: '1503349566168',
      oneTimeProductNotification: {
        version: '1.0',
        notificationType,
        purchaseToken: 'PURCHASE_TOKEN',
        sku,
      },
    });

    it.each([
      [1, 'ONE_TIME_PRODUCT_PURCHASED'],
      [2, 'ONE_TIME_PRODUCT_CANCELED'],
      [3, 'ONE_TIME_PRODUCT_REWARDED'],
    ])('names code %i as %s', (code, name) => {
      const event = toGoogleEvent(oneTimeSample(code))!;
      expect(event).toMatchObject({ kind: 'one_time_product', type: name, code });
    });

    it('takes the product from sku, not from a token or order ID', () => {
      const event = toGoogleEvent(oneTimeSample(1))!;
      expect(event.productId).toBe('my.sku');
      expect((event as any).orderId).toBeUndefined();
    });

    it('marks an unknown one-time code rather than guessing', () => {
      expect(toGoogleEvent(oneTimeSample(42))?.type).toBe('ONE_TIME_PRODUCT_UNKNOWN_42');
    });
  });

  describe('toGoogleEvent: voided, test and unknown kinds', () => {
    it('parses the spec\'s voided purchase sample', () => {
      const event = toGoogleEvent({
        version: '1.0',
        packageName: 'com.some.app',
        eventTimeMillis: '1503349566168',
        voidedPurchaseNotification: {
          purchaseToken: 'PURCHASE_TOKEN',
          orderId: 'GS.0000-0000-0000',
          productType: 1,
          refundType: 1,
        },
      })!;
      expect(event.kind).toBe('voided_purchase');
      expect(event.type).toBe('VOIDED_PURCHASE');
      expect(event.purchaseToken).toBe('PURCHASE_TOKEN');
      expect(event.orderId).toBe('GS.0000-0000-0000');
      expect(event.productType).toBe(1);
      expect(event.refundType).toBe(1);
    });

    it('ignores a test notification', () => {
      // The endpoint accepts these with a 200 without storing anything
      expect(toGoogleEvent({ version: '1.0', packageName: 'com.some.thing', eventTimeMillis: '1503350156918', testNotification: { version: '1.0' } })).toBeNull();
    });

    it('returns null for an empty payload and ignores extra fields', () => {
      expect(toGoogleEvent({})).toBeNull();
      // Google may add fields over time; unknown ones must not break parsing
      const event = toGoogleEvent(subscriptionSample(2))!;
      expect(event.kind).toBe('subscription');
      expect((event as any).is_test_purchase).toBeUndefined();
    });

    it('converts eventTimeMillis from its string form, and NULLs when unusable', () => {
      expect(toGoogleEvent(subscriptionSample(2))?.eventTime).toEqual(new Date(1503349566168));
      expect(toGoogleEvent({ subscriptionNotification: {}, eventTimeMillis: '1700000000000' })!.eventTime)
        .toEqual(new Date(1700000000000));
      expect(toGoogleEvent({ subscriptionNotification: {} }).eventTime).toBeNull();
      expect(toGoogleEvent({ subscriptionNotification: {}, eventTimeMillis: 'tomorrow' }).eventTime).toBeNull();
    });
  });

  describe('verifyGooglePush', () => {
    it('rejects a missing or malformed authorization header without network access', async () => {
      expect(await verifyGooglePush(undefined)).toBe(false);
      expect(await verifyGooglePush('Basic dXNlcjpwYXNz')).toBe(false);
      expect(await verifyGooglePush('Bearer ')).toBe(false);
    });

    it('fails closed on a token signed by nobody in particular', async () => {
      const forged = 'eyJhbGciOiJub25lIn0.eyJpc3MiOiJnb29nbGUuY29tIn0.';
      expect(await verifyGooglePush(`Bearer ${forged}`)).toBe(false);
    });
  });

  describe('POST /api/v1/webhooks/google', () => {
    let app: any;

    beforeAll(async () => {
      app = (await import('../../../src/app')).default;
      await (await import('../../../src/database/init')).initializeDatabase();
    });

    it('refuses webhooks while Google Play is not configured', async () => {
      const response = await request(app).post(WEBHOOK).send(pushBody({}));
      expect(response.status).toBe(404);
      expect(response.body).toHaveProperty('error', 'Google Play webhooks are not enabled');
    });

    it('warns of a chargeback Google wants reviewed, without its token', async () => {
      const { googleConfig } = await import('../../../src/config');
      const saved = { ...googleConfig };
      Object.assign(googleConfig, { serviceAccountJson: '{}', serviceAccountEmail: 'x@y.test' });
      const verify = spyOn(googleVerify, 'verifyGooglePush').mockResolvedValue(true);
      const warn = spyOn(Logger, 'warn');
      try {
        const response = await request(app).post(WEBHOOK).send(pushBody({
          version: '1.0',
          packageName: 'com.some.thing',
          eventTimeMillis: '1503350156918',
          pendingRefundReviewNotification: {
            version: '1.0', pendingRefundToken: 'example-token', orderId: 'GPA.1234-5678-9012-34567', refundReason: 7,
          },
        }, 'review-1'));
        expect(response.status).toBe(200);
        expect(warn).toHaveBeenCalledTimes(1);
        const message = String(warn.mock.calls[0][0]);
        expect(message).toContain('GPA.1234-5678-9012-34567');
        expect(message).toContain('com.some.thing');
        expect(message).not.toContain('example-token');
      } finally {
        verify.mockRestore();
        warn.mockRestore();
        Object.assign(googleConfig, saved);
      }
    });

    it('refuses a push with no bearer token even once configured', async () => {
      // googleEnabled() reads the config object per request, so configuring
      // it here is enough; verification of the missing token must fail closed
      const { googleConfig } = await import('../../../src/config');
      const saved = { ...googleConfig };
      Object.assign(googleConfig, {
        serviceAccountJson: JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: 'k' }),
        serviceAccountEmail: 'x@y.iam.gserviceaccount.com',
      });
      try {
        const response = await request(app).post(WEBHOOK).send(pushBody({}));
        expect(response.status).toBe(401);
      } finally {
        Object.assign(googleConfig, saved);
      }
    });
  });
});
