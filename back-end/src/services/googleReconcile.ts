import { query, transaction } from '../database';
import { GoogleAuthError, googleEnabled } from '../utils/googleAuth';
import Logger from '../utils/Logger';
import {
  applyOneTimePurchase,
  applySubscription,
  endForgottenSubscription,
  fetchOneTimePurchase,
  fetchSubscription,
  isGone,
  recordRefund,
  refundTime,
} from './googleSales';
import { getOrder, getVoidedPurchases, GoogleApiError } from './googleService';

/**
 * The pull side of Google Play support. Pub/Sub retries a notification, but
 * only for as long as its subscription keeps it, so a longer outage loses
 * some. This job asks Google again about the purchases Wildberry knows of and
 * applies the answers the way the webhook does (googleSales.ts).
 */

export interface ReconcileSummary {
  subscriptionsChecked: number;
  purchasesChecked: number;
  /** Recorded sales whose order was looked up for a refund */
  ordersChecked: number;
  /** Refunds that were not on record before */
  refundsRecorded: number;
  failures: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How long after its paid time ran out a churned subscription can come back.
 * Account hold lasts up to 60 days and a pause up to three months.
 */
const REVIVABLE_MS = 120 * DAY_MS;
/** How long a notification that led to no sale is worth asking about again */
const UNAPPLIED_MS = 30 * DAY_MS;
/** How long after a sale its order is still checked for a refund */
const REFUNDABLE_MS = 60 * DAY_MS;
/** Between requests, to stay clear of Google's quota */
const DEFAULT_PAUSE_MS = 250;
/** The credentials or the quota are the problem, so the next request would fail too */
const STOP_STATUSES = new Set([401, 403, 429]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/**
 * Subscriptions that may have changed, and those a notification named but
 * that were never recorded. A churned one whose paid time isn't over was
 * replaced by another purchase, and must not come back to life.
 */
async function subscriptionTokens(packageName: string): Promise<string[]> {
  const result = await query(
    `SELECT s.store_original_transaction_id AS token
     FROM subscriptions s JOIN apps a ON a.id = s.app_id
     WHERE a.bundle_id = $1 AND a.platform = 'android' AND s.store_original_transaction_id IS NOT NULL
       AND (s.status != 'churned' OR (s.expires_at > $2::timestamp AND s.expires_at <= $3::timestamp))
     UNION
     SELECT n.purchase_token
     FROM google_notifications n
     WHERE n.package_name = $1 AND n.notification_type LIKE 'SUBSCRIPTION\\_%' AND n.purchase_token IS NOT NULL
       AND n.received_at > $4::timestamp
       AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.store_original_transaction_id = n.purchase_token)`,
    [packageName, ago(REVIVABLE_MS), ago(0), ago(UNAPPLIED_MS)]
  );
  return result.rows.map((row: any) => row.token);
}

/** One-time purchases a notification named but that have no sale */
async function oneTimeTokens(packageName: string): Promise<Array<{ token: string; productId: string }>> {
  const result = await query(
    `SELECT DISTINCT n.purchase_token AS token, n.product_id
     FROM google_notifications n
     WHERE n.package_name = $1 AND n.notification_type = 'ONE_TIME_PRODUCT_PURCHASED'
       AND n.purchase_token IS NOT NULL AND n.product_id IS NOT NULL
       AND n.received_at > $2::timestamp
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.store_transaction_id = n.order_id)`,
    [packageName, ago(UNAPPLIED_MS)]
  );
  return result.rows.map((row: any) => ({ token: row.token, productId: row.product_id }));
}

/**
 * Recent sales that counted for something and have no refund on record.
 * Google's list of voided purchases leaves out a refund that let the customer
 * keep the purchase, so only the order itself tells.
 */
async function refundableOrders(packageName: string): Promise<string[]> {
  const result = await query(
    `SELECT t.store_transaction_id AS id
     FROM transactions t JOIN apps a ON a.id = t.app_id
     WHERE a.bundle_id = $1 AND a.platform = 'android' AND t.type != 'refund'
       AND t.environment = 'Production' AND t.amount > 0
       AND t.store_transaction_id IS NOT NULL AND t.created_at > $2::timestamp
       AND NOT EXISTS (SELECT 1 FROM transactions r WHERE r.store_transaction_id = 'refund:' || t.store_transaction_id)
     ORDER BY t.created_at DESC`,
    [packageName, ago(REFUNDABLE_MS)]
  );
  return result.rows.map((row: any) => row.id);
}

/**
 * Checks one Android app, one purchase at a time
 * @throws GoogleAuthError when Google gives no access token, as then nothing works
 */
export async function reconcilePackage(
  packageName: string,
  pauseMs: number = DEFAULT_PAUSE_MS
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { subscriptionsChecked: 0, purchasesChecked: 0, ordersChecked: 0, refundsRecorded: 0, failures: 0 };

  /**
   * Runs one check. A failure is logged, without the purchase token, and
   * counted, so that the others still run.
   * @returns false when the rest of this app has to wait for the next sweep
   */
  const check = async (what: string, run: () => Promise<void>): Promise<boolean> => {
    try {
      await run();
    } catch (error: unknown) {
      if (error instanceof GoogleAuthError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      summary.failures++;
      if (error instanceof GoogleApiError && STOP_STATUSES.has(error.httpStatus ?? 0)) {
        Logger.warn(`Google reconciliation for ${packageName} stopped at a ${what}: ${message}`);
        return false;
      }
      Logger.warn(`Google reconciliation for ${packageName} failed on a ${what}: ${message}`);
    }
    if (pauseMs > 0) await sleep(pauseMs);
    return true;
  };

  for (const token of await subscriptionTokens(packageName)) {
    const goOn = await check('subscription', async () => {
      // From before the request: a notification that comes in meanwhile is newer
      const at = new Date();
      const snapshot = await fetchSubscription(packageName, token);
      await transaction(async (client) => {
        if (snapshot) await applySubscription(client, packageName, token, snapshot, at);
        else await endForgottenSubscription(client, token, at);
      });
      summary.subscriptionsChecked++;
    });
    if (!goOn) return summary;
  }

  for (const { token, productId } of await oneTimeTokens(packageName)) {
    const goOn = await check('one-time purchase', async () => {
      const at = new Date();
      const snapshot = await fetchOneTimePurchase(packageName, productId, token);
      if (snapshot) {
        await transaction((client) => applyOneTimePurchase(client, packageName, token, snapshot, at));
      }
      summary.purchasesChecked++;
    });
    if (!goOn) return summary;
  }

  // After the above, so that the sales they reverse are on record. Google lists 30 days.
  let voided: Awaited<ReturnType<typeof getVoidedPurchases>> = [];
  const listed = await check('list of voided purchases', async () => {
    voided = await getVoidedPurchases(packageName);
  });
  if (!listed) return summary;
  for (const { orderId, voidedQuantity, voidedTimeMillis } of voided) {
    // A quantity means only part of the order was refunded
    if (!orderId || voidedQuantity !== undefined) continue;
    try {
      const at = new Date(Number(voidedTimeMillis) || Date.now());
      const outcome = await transaction((client) => recordRefund(client, orderId, at));
      if (outcome === 'recorded') summary.refundsRecorded++;
    } catch (error: unknown) {
      summary.failures++;
      Logger.error(`Google reconciliation for ${packageName} could not record the refund of ${orderId}:`, error);
    }
  }

  // Last, as these are the most requests
  for (const orderId of await refundableOrders(packageName)) {
    const goOn = await check('recorded order', async () => {
      try {
        const order = await getOrder(orderId, packageName);
        if (order.state === 'REFUNDED') {
          const outcome = await transaction((client) => recordRefund(client, orderId, refundTime(order)));
          if (outcome === 'recorded') summary.refundsRecorded++;
        }
      } catch (error: unknown) {
        // An order Google doesn't have can't tell anything, now or later
        if (!isGone(error)) throw error;
      }
      summary.ordersChecked++;
    });
    if (!goOn) return summary;
  }

  return summary;
}

let sweeping = false;

/**
 * The apps on record, and those a recent notification named without a purchase
 * being applied, which is what puts an app on record
 */
async function packageNames(): Promise<string[]> {
  const result = await query(
    `SELECT bundle_id AS name FROM apps WHERE platform = 'android' AND bundle_id IS NOT NULL
     UNION
     SELECT package_name FROM google_notifications WHERE package_name IS NOT NULL AND received_at > $1::timestamp
     ORDER BY name`,
    [ago(UNAPPLIED_MS)]
  );
  return result.rows.map((row) => row.name);
}

/**
 * Checks every Android app, unless that is still going on from last time
 * @returns Whether it got through them all, even if some checks failed
 */
export async function runGoogleReconciliation(pauseMs?: number): Promise<boolean> {
  if (!googleEnabled()) return false;
  if (sweeping) {
    Logger.info('Google reconciliation is still running; skipping this one');
    return false;
  }
  sweeping = true;
  try {
    for (const packageName of await packageNames()) {
      try {
        const done = await reconcilePackage(packageName, pauseMs);
        Logger.info(
          `Google reconciliation for ${packageName}: ${done.subscriptionsChecked} subscriptions, ` +
            `${done.purchasesChecked} purchases and ${done.ordersChecked} orders checked, ${done.refundsRecorded} refunds recorded, ${done.failures} failed`
        );
      } catch (error: unknown) {
        if (error instanceof GoogleAuthError) {
          // The same service account is used for every app
          Logger.error(`Google reconciliation stopped: ${error.message}`);
          return false;
        }
        Logger.error(`Google reconciliation for ${packageName} failed:`, error);
      }
    }
    return true;
  } catch (error: unknown) {
    Logger.error('Google reconciliation failed:', error);
    return false;
  } finally {
    sweeping = false;
  }
}

const LAST_RUN = 'google_reconcile_last_run';
/** An overdue run waits this long after a start, so that a crash loop doesn't use up Google's quota */
const STARTUP_DELAY_MS = 60 * 1000;

/** How long until the first run after a start: what is left of the interval since the last one */
export async function untilFirstReconciliation(intervalMs: number, now = Date.now()): Promise<number> {
  const saved = (await query('SELECT value FROM settings WHERE key = $1', [LAST_RUN])).rows[0]?.value?.at;
  const last = saved ? new Date(saved).getTime() : NaN;
  const left = Number.isNaN(last) ? 0 : last + intervalMs - now;
  return Math.min(intervalMs, Math.max(STARTUP_DELAY_MS, left));
}

/** Runs once and remembers when, if it got to the end, so that a restart doesn't start the wait over */
export async function runScheduledReconciliation(pauseMs?: number): Promise<void> {
  if (!(await runGoogleReconciliation(pauseMs))) return;
  await query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [LAST_RUN, JSON.stringify({ at: new Date().toISOString() })]
  );
}

/** Runs the reconciliation every so often, restarts included */
export async function scheduleGoogleReconciliation(intervalMs: number): Promise<void> {
  const plan = (delay: number) => {
    setTimeout(async () => {
      try {
        await runScheduledReconciliation();
      } catch (error: unknown) {
        Logger.error('Google reconciliation failed:', error);
      }
      plan(intervalMs);
    }, delay).unref();
  };
  const first = await untilFirstReconciliation(intervalMs);
  plan(first);
  Logger.info(`Google reconciliation runs every ${intervalMs}ms, first in ${first}ms`);
}
