import { AutoRenewStatus } from '@apple/app-store-server-library';
import { DbClient, transaction } from '../../database';
import Logger from '../../utils/Logger';
import { VerifiedNotification } from '../../utils/jwsVerify';

// What a notification type does to the subscription's status. Types not
// listed (renewal preference and status changes, price increases, failed
// renewals still in retry) leave it as it is.
const CHURNED = new Set(['EXPIRED', 'GRACE_PERIOD_EXPIRED', 'REVOKE', 'REFUND']);

const PRODUCT_TYPES: Record<string, string> = {
  'Auto-Renewable Subscription': 'subscription',
  'Non-Renewing Subscription': 'subscription',
  'Non-Consumable': 'non_consumable',
  'Consumable': 'consumable',
};

const DAY = 24 * 60 * 60 * 1000;

const timestamp = (ms?: number) => (ms === undefined ? null : new Date(ms).toISOString());

/**
 * Records a verified App Store Server Notification and applies it to the
 * sales tables, in one transaction. Everything it needs is in the
 * notification itself; it makes no App Store Server API calls.
 * @returns false when the notification was already processed
 * @throws If anything fails; nothing is stored, so Apple's retry redoes it
 */
export async function processAppleNotification(notification: VerifiedNotification): Promise<boolean> {
  const { notificationType, subtype, notificationUUID, data } = notification;
  const tx = notification.transaction;

  return transaction(async (client) => {
    const stored = await client.query(
      `INSERT INTO apple_notifications (
          notification_uuid, notification_type, subtype, environment, bundle_id,
          original_transaction_id, transaction_id, product_id, payload, signed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (notification_uuid) DO NOTHING
       RETURNING notification_uuid`,
      [
        notificationUUID,
        notificationType,
        subtype ?? null,
        data?.environment ?? null,
        data?.bundleId ?? null,
        tx?.originalTransactionId ?? null,
        tx?.transactionId ?? null,
        tx?.productId ?? null,
        JSON.stringify(notification),
        timestamp(notification.signedDate),
      ]
    );
    if (stored.rows.length === 0) {
      Logger.info(`Apple notification ${notificationUUID} already processed`);
      return false;
    }

    // TEST, summaries and external purchase tokens carry no transaction
    if (tx?.transactionId && tx.originalTransactionId && tx.productId && data?.bundleId) {
      await applyTransaction(client, notification);
    }
    Logger.info(`Processed Apple notification ${notificationType}${subtype ? `/${subtype}` : ''} ${notificationUUID}`);
    return true;
  });
}

async function applyTransaction(client: DbClient, notification: VerifiedNotification) {
  const { notificationType, subtype } = notification;
  const tx = notification.transaction!;
  const environment = notification.data?.environment ?? null;
  const bundleId = notification.data!.bundleId!;
  const id = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows[0].id;

  const appId = await id(
    `INSERT INTO apps (name, bundle_id, platform) VALUES ($1, $1, 'ios')
     ON CONFLICT (bundle_id, platform) DO UPDATE SET bundle_id = EXCLUDED.bundle_id
     RETURNING id`,
    [bundleId]
  );

  // The customer is the app's own account token when the app sets one, and
  // otherwise the purchase itself
  const customerId = await id(
    `INSERT INTO customers (app_user_id, first_seen) VALUES ($1, $2)
     ON CONFLICT (app_user_id) DO UPDATE SET request_date = NOW()
     RETURNING id`,
    [tx.appAccountToken ?? `apple:${tx.originalTransactionId}`, timestamp(tx.originalPurchaseDate ?? tx.purchaseDate) ?? new Date().toISOString()]
  );

  // Apple gives prices in thousandths of the currency unit
  const amount = (tx.price ?? 0) / 1000;
  const currency = tx.currency ?? 'USD';
  const isSubscription = tx.type === 'Auto-Renewable Subscription';

  // A product made in the dashboard is matched by its name the first time
  await client.query(
    `UPDATE products SET store_product_id = $2
     WHERE app_id = $1 AND store_product_id IS NULL AND name = $2`,
    [appId, tx.productId]
  );
  const product = (await client.query(
    `INSERT INTO products (name, app_id, type, price, currency, store_product_id)
     VALUES ($1, $2, $3, $4, $5, $1)
     ON CONFLICT (app_id, store_product_id) DO UPDATE SET updated_at = NOW()
     RETURNING id, price, currency`,
    [tx.productId, appId, PRODUCT_TYPES[tx.type ?? ''] ?? 'non_consumable', amount, currency]
  )).rows[0];
  const productId = product.id;

  // What the sale counts for in the revenue figures: the product's price as
  // it is now, which a product first seen here takes from this sale. A free
  // one (a trial) counts for nothing.
  const normalized = amount === 0 ? 0 : Number(product.price);

  // The charge. A transaction ID is recorded once however many notifications
  // mention it, and a purchase shared through Family Sharing is no charge.
  if (tx.inAppOwnershipType !== 'FAMILY_SHARED') {
    await client.query(
      `INSERT INTO transactions (app_id, customer_id, product_id, store_transaction_id, type, amount, currency, normalized_amount, environment, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (store_transaction_id) DO NOTHING`,
      [appId, customerId, productId, tx.transactionId, isSubscription ? 'subscription' : 'one_time', amount, currency, normalized, environment, timestamp(tx.purchaseDate) ?? new Date().toISOString()]
    );
  }

  const refundId = `refund:${tx.transactionId}`;
  if (notificationType === 'REFUND') {
    // A refund takes back what its sale counted for, whatever the product
    // costs by now
    await client.query(
      `INSERT INTO transactions (app_id, customer_id, product_id, store_transaction_id, type, amount, currency, normalized_amount, environment, created_at)
       VALUES ($1, $2, $3, $4, 'refund', $5, $6,
          COALESCE((SELECT normalized_amount FROM transactions WHERE store_transaction_id = $9), $10::numeric), $7, $8)
       ON CONFLICT (store_transaction_id) DO NOTHING`,
      [appId, customerId, productId, refundId, amount, currency, environment, timestamp(tx.revocationDate ?? notification.signedDate) ?? new Date().toISOString(), tx.transactionId, normalized]
    );
  } else if (notificationType === 'REFUND_REVERSED') {
    await client.query('DELETE FROM transactions WHERE store_transaction_id = $1', [refundId]);
  }

  if (isSubscription) {
    const expired = tx.expiresDate !== undefined && tx.expiresDate < Date.now();
    let status: string | null = null;
    if (CHURNED.has(notificationType as string)) {
      status = 'churned';
    } else if (subtype === 'RESUBSCRIBE' || subtype === 'BILLING_RECOVERY') {
      status = 'recovered';
    } else if (notificationType === 'SUBSCRIBED' || notificationType === 'DID_RENEW') {
      status = 'active';
    } else if (notificationType === 'REFUND_REVERSED') {
      status = expired ? 'churned' : 'active';
    }

    // The period isn't in the notification, so it comes from the dates:
    // anything shorter than about a year counts as monthly
    const length = (tx.expiresDate ?? 0) - (tx.purchaseDate ?? 0);
    const renewal = notification.renewalInfo;

    // Apple can deliver notifications out of order; an older one never
    // overwrites what a newer one set
    await client.query(
      `INSERT INTO subscriptions (
          app_id, customer_id, product_id, status, interval, amount, change_type,
          store_original_transaction_id, will_renew, expires_at, environment, created_at, updated_at,
          normalized_amount
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $15)
       ON CONFLICT (store_original_transaction_id) DO UPDATE SET
          product_id = EXCLUDED.product_id,
          status = COALESCE($14::varchar, subscriptions.status),
          interval = EXCLUDED.interval,
          amount = EXCLUDED.amount,
          normalized_amount = EXCLUDED.normalized_amount,
          change_type = COALESCE(EXCLUDED.change_type, subscriptions.change_type),
          will_renew = COALESCE(EXCLUDED.will_renew, subscriptions.will_renew),
          expires_at = COALESCE(EXCLUDED.expires_at, subscriptions.expires_at),
          updated_at = EXCLUDED.updated_at
       WHERE subscriptions.updated_at <= EXCLUDED.updated_at`,
      [
        appId, customerId, productId,
        status ?? (expired ? 'churned' : 'active'),
        length >= 300 * DAY ? 'year' : 'month',
        amount,
        subtype === 'UPGRADE' ? 'upgrade' : subtype === 'DOWNGRADE' ? 'downgrade' : null,
        tx.originalTransactionId,
        renewal ? renewal.autoRenewStatus === AutoRenewStatus.ON : null,
        timestamp(tx.expiresDate),
        environment,
        timestamp(tx.originalPurchaseDate ?? tx.purchaseDate) ?? new Date().toISOString(),
        timestamp(notification.signedDate) ?? new Date().toISOString(),
        status,
        normalized,
      ]
    );
  }

  // Keep the customer's summary columns in step with the tables above
  await client.query(
    `UPDATE customers SET
        active_subscriptions = ARRAY(
            SELECT p.store_product_id::text FROM subscriptions s JOIN products p ON p.id = s.product_id
            WHERE s.customer_id = $1 AND s.status IN ('active', 'recovered')),
        all_purchased_product_identifiers = ARRAY(
            SELECT DISTINCT p.store_product_id::text FROM transactions t JOIN products p ON p.id = t.product_id
            WHERE t.customer_id = $1 AND t.type != 'refund'),
        latest_expiration_date = (SELECT MAX(expires_at) FROM subscriptions WHERE customer_id = $1),
        original_purchase_date = COALESCE(original_purchase_date, $2)
     WHERE id = $1`,
    [customerId, timestamp(tx.originalPurchaseDate ?? tx.purchaseDate)]
  );
}
