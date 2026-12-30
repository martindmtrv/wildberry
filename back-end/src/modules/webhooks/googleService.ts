import { DbClient, query, transaction } from '../../database';
import {
  applyOneTimePurchase,
  applySubscription,
  fetchOneTimePurchase,
  fetchSubscription,
  recordRefund,
} from '../../services/googleSales';
import Logger from '../../utils/Logger';

// Google's real-time developer notification codes, from its RTDN reference.
// SubscriptionNotification.notificationType: 1-13 and 17-22.
const SUBSCRIPTION_NAMES: Record<number, string> = {
  1: 'SUBSCRIPTION_RECOVERED',
  2: 'SUBSCRIPTION_RENEWED',
  3: 'SUBSCRIPTION_CANCELED',
  4: 'SUBSCRIPTION_PURCHASED',
  5: 'SUBSCRIPTION_ON_HOLD',
  6: 'SUBSCRIPTION_IN_GRACE_PERIOD',
  7: 'SUBSCRIPTION_RESTARTED',
  // Deprecated by Google, but its name appears in the spec's code list
  8: 'SUBSCRIPTION_PRICE_CHANGE_CONFIRMED',
  9: 'SUBSCRIPTION_DEFERRED',
  10: 'SUBSCRIPTION_PAUSED',
  11: 'SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED',
  12: 'SUBSCRIPTION_REVOKED',
  13: 'SUBSCRIPTION_EXPIRED',
  17: 'SUBSCRIPTION_ITEMS_CHANGED',
  18: 'SUBSCRIPTION_CANCELLATION_SCHEDULED',
  19: 'SUBSCRIPTION_PRICE_CHANGE_UPDATED',
  20: 'SUBSCRIPTION_PENDING_PURCHASE_CANCELED',
  21: 'SUBSCRIPTION_PLAN_TRANSITION_UPDATED',
  22: 'SUBSCRIPTION_PRICE_STEP_UP_CONSENT_UPDATED',
};

// OneTimeProductNotification.notificationType
const ONE_TIME_NAMES: Record<number, string> = {
  1: 'ONE_TIME_PRODUCT_PURCHASED',
  2: 'ONE_TIME_PRODUCT_CANCELED',
  3: 'ONE_TIME_PRODUCT_REWARDED',
};

// VoidedPurchaseNotification.refundType
const FULL_REFUND = 1;

/** The event a push carries, as one flat record the sales tables can use */
export interface GoogleEvent {
  kind: 'subscription' | 'one_time_product' | 'voided_purchase';
  /** Google's canonical name for the code; SUBSCRIPTION_UNKNOWN_<n> when unrecognized */
  type: string;
  /** The raw numeric notificationType, as sent by Google */
  code?: number;
  packageName?: string;
  purchaseToken?: string;
  /** One-time notifications only, from their sku field */
  productId?: string;
  /** Voided purchases carry the order and refund shape of what was voided */
  orderId?: string;
  productType?: number;
  refundType?: number;
  /** From eventTimeMillis; NULL when absent or unusable, for ordering late deliveries */
  eventTime: Date | null;
}

/** eventTimeMillis arrives as a string (or a long) in the samples; NULL when absent or unusable */
function toEventTime(payload: Record<string, any>): Date | null {
  const raw = payload?.eventTimeMillis;
  if (raw === undefined || raw === null || raw === '') return null;
  const ms = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The event name for a notification, or SUBSCRIPTION_UNKNOWN_<n> for an unrecognized code */
function eventName(names: Record<number, string>, raw: unknown, prefix: 'SUBSCRIPTION' | 'ONE_TIME_PRODUCT'): string {
  const code = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof code !== 'number' || !Number.isInteger(code)) return `${prefix}_UNKNOWN`;
  return names[code] ?? `${prefix}_UNKNOWN_${code}`;
}

/**
 * Turns a decoded DeveloperNotification into one event. The notification's
 * fields are mutually exclusive, so we take whichever is present,
 * subscription first. Unknown kinds and unknown notification codes come back
 * as null or an UNKNOWN name rather than a guessed status; extra fields on
 * the payload are ignored, as Google may add more over time.
 */
export function toGoogleEvent(payload: Record<string, any>): GoogleEvent | null {
  const eventTime = toEventTime(payload);
  const sub = payload?.subscriptionNotification;
  if (sub && typeof sub === 'object') {
    return {
      kind: 'subscription',
      eventTime,
      type: eventName(SUBSCRIPTION_NAMES, sub.notificationType, 'SUBSCRIPTION'),
      code: Number.isInteger(sub.notificationType) ? sub.notificationType : undefined,
      packageName: payload?.packageName ?? (typeof sub.packageName === 'string' ? sub.packageName : undefined),
      purchaseToken: typeof sub.purchaseToken === 'string' ? sub.purchaseToken : undefined,
    };
  }
  const oneTime = payload?.oneTimeProductNotification;
  if (oneTime && typeof oneTime === 'object') {
    return {
      kind: 'one_time_product',
      eventTime,
      type: eventName(ONE_TIME_NAMES, oneTime.notificationType, 'ONE_TIME_PRODUCT'),
      code: Number.isInteger(oneTime.notificationType) ? oneTime.notificationType : undefined,
      packageName: payload?.packageName ?? undefined,
      purchaseToken: typeof oneTime.purchaseToken === 'string' ? oneTime.purchaseToken : undefined,
      productId: typeof oneTime.sku === 'string' ? oneTime.sku : undefined,
    };
  }
  const voided = payload?.voidedPurchaseNotification;
  if (voided && typeof voided === 'object') {
    return {
      kind: 'voided_purchase',
      eventTime,
      type: 'VOIDED_PURCHASE',
      packageName: payload?.packageName ?? undefined,
      purchaseToken: typeof voided.purchaseToken === 'string' ? voided.purchaseToken : undefined,
      orderId: typeof voided.orderId === 'string' ? voided.orderId : undefined,
      productType: Number.isInteger(voided.productType) ? voided.productType : undefined,
      refundType: Number.isInteger(voided.refundType) ? voided.refundType : undefined,
    };
  }
  return null;
}

/**
 * How long after an event Pub/Sub is made to retry it because its order isn't
 * ready. After that the rest is applied without the sale, since an order that
 * Google never gives must not hold up the subscription's status.
 */
const ORDER_RETRY_MS = 24 * 60 * 60 * 1000;

type Apply = (client: DbClient) => Promise<void>;

/**
 * Asks Google what a notification is about and returns how to apply it, or
 * null when there is nothing to apply. A notification says only that a
 * purchase changed, so what it changed to always comes from the Play API.
 */
async function prepare(event: GoogleEvent): Promise<Apply | null> {
  const { kind, type, packageName, purchaseToken, productId, orderId } = event;
  const at = event.eventTime ?? new Date();
  const retryOrder = Date.now() - at.getTime() < ORDER_RETRY_MS;
  if (!packageName) return null;

  if (kind === 'voided_purchase') {
    if (!orderId) return null;
    if (event.refundType !== FULL_REFUND) {
      Logger.warn(`Order ${orderId} for ${packageName} was partly refunded, which the revenue figures don't show`);
      return null;
    }
    return async (client) => {
      if ((await recordRefund(client, orderId, at)) === 'no_sale') {
        Logger.warn(`Order ${orderId} for ${packageName} was refunded, but its sale was never recorded`);
      }
    };
  }

  if (!purchaseToken) return null;

  if (kind === 'subscription') {
    const snapshot = await fetchSubscription(packageName, purchaseToken);
    if (snapshot) return (client) => applySubscription(client, packageName, purchaseToken, snapshot, at, type, retryOrder);
  } else {
    // A cancellation is no refund: money going back is a voided purchase.
    // And a Play Games reward is no sale.
    if (type !== 'ONE_TIME_PRODUCT_PURCHASED' || !productId) return null;
    const snapshot = await fetchOneTimePurchase(packageName, productId, purchaseToken);
    if (snapshot) return (client) => applyOneTimePurchase(client, packageName, purchaseToken, snapshot, at, retryOrder);
  }
  Logger.warn(`Google has no purchase for a ${type} notification for ${packageName}; it was only stored`);
  return null;
}

/**
 * Records a verified Google Play notification and applies it to the sales
 * tables, in one transaction. Google is asked about the purchase before the
 * transaction starts, so no connection is held while waiting for it.
 * @returns false when the message was already processed
 * @throws If anything fails; nothing is stored, so Pub/Sub redoes it
 */
export async function processGoogleNotification(
  messageId: string,
  event: GoogleEvent,
  payload: Record<string, any>
): Promise<boolean> {
  const seen = await query('SELECT 1 FROM google_notifications WHERE message_id = $1', [messageId]);
  if (seen.rows.length > 0) {
    Logger.info(`Google notification ${messageId} already processed`);
    return false;
  }

  const apply = await prepare(event);

  return transaction(async (client) => {
    const stored = await client.query(
      `INSERT INTO google_notifications (
          message_id, notification_type, notification_subtype, package_name,
          purchase_token, order_id, product_id, payload, event_time
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (message_id) DO NOTHING
       RETURNING message_id`,
      [
        messageId,
        event.type,
        event.code !== undefined ? String(event.code) : null,
        event.packageName ?? null,
        event.purchaseToken ?? null,
        event.orderId ?? null,
        event.productId ?? null,
        JSON.stringify(payload),
        event.eventTime?.toISOString() ?? null,
      ]
    );
    // The same message can arrive twice at once
    if (stored.rows.length === 0) {
      Logger.info(`Google notification ${messageId} already processed`);
      return false;
    }

    if (apply) await apply(client);
    Logger.info(`Processed Google notification ${event.type} ${messageId}`);
    return true;
  });
}
