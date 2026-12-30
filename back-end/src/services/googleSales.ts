import { DbClient, query } from '../database';
import { getReportingCurrency } from '../database/models/analytics';
import Logger from '../utils/Logger';
import {
  getOneTimeProduct,
  getOrder,
  getProductPurchase,
  getSubscription,
  getSubscriptionProduct,
  GoogleApiError,
  intervalFromPeriod,
  Money,
  moneyToNumber,
  Order,
  OtherRegionsPrices,
  priceIn,
  ProductPurchase,
  RegionalPrice,
  SubscriptionLineItem,
  SubscriptionPurchaseV2,
} from './googleService';

/**
 * What Google Play says about a purchase, and how that goes into the sales
 * tables. Notifications only say that something changed, so both the webhook
 * and the reconciliation job fetch a purchase first (outside any database
 * transaction) and then apply it.
 */

/** A purchase Google has no record of: retrying won't help */
export const isGone = (error: unknown) =>
  error instanceof GoogleApiError && (error.httpStatus === 404 || error.httpStatus === 410);

// ISO strings, not Dates: node-postgres writes a Date in the server's time
// zone, and these columns have none
const iso = (time: string | number | Date | null | undefined): string | null => {
  if (time === null || time === undefined || time === '') return null;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** An order's details, or null when Google doesn't have the order */
async function fetchOrder(orderId: string | undefined, packageName: string): Promise<Order | null> {
  if (!orderId) return null;
  try {
    return await getOrder(orderId, packageName);
  } catch (error) {
    if (!isGone(error)) throw error;
    Logger.warn(`Google has no order ${orderId} for ${packageName}`);
    return null;
  }
}

// ---------------------------------------------------------------- subscriptions

export interface SubscriptionSnapshot {
  purchase: SubscriptionPurchaseV2;
  /** The item the customer has now, not one a deferred change will bring */
  item: SubscriptionLineItem;
  order: Order | null;
  /** Orders before that one with no sale on record, oldest first */
  earlierOrders: Order[];
  /** Null when Google doesn't list the base plan */
  plan: PlanListing | null;
}

/** What the Play Console says about a product; asked for again after a while, as prices change */
interface Listing {
  regions?: RegionalPrice[];
  otherRegions?: OtherRegionsPrices;
}

interface PlanListing extends Listing {
  /** Null when the base plan's billing period couldn't be found */
  interval: 'month' | 'year' | null;
  /** Whether its Google product is sold no other way */
  onlyPlan: boolean;
}

const LISTING_TTL_MS = 60 * 60 * 1000;
const listings = new Map<string, { listing: Listing | PlanListing; until: number }>();

async function cached<T extends Listing>(key: string, fetch: () => Promise<T | null>): Promise<T | null> {
  const known = listings.get(key);
  if (known && known.until > Date.now()) return known.listing as T;
  const listing = await fetch();
  if (listing) listings.set(key, { listing, until: Date.now() + LISTING_TTL_MS });
  return listing;
}

async function fetchPlan(packageName: string, item: SubscriptionLineItem): Promise<PlanListing | null> {
  const basePlanId = item.offerDetails?.basePlanId;
  const productId = item.productId;
  if (!productId || !basePlanId) return null;
  const key = `${packageName}/${productId}/${basePlanId}`;

  return cached<PlanListing>(key, async () => {
    try {
      const product = await getSubscriptionProduct(productId, packageName);
      const plan = product.basePlans?.find((p) => p.basePlanId === basePlanId);
      if (!plan) {
        Logger.warn(`Google lists no base plan ${key}`);
        return null;
      }
      const interval = intervalFromPeriod(
        (plan.autoRenewingBasePlanType ?? plan.prepaidBasePlanType ?? plan.installmentsBasePlanType)
          ?.billingPeriodDuration
      );
      if (!interval) Logger.warn(`No billing period found for Google base plan ${key}`);
      return {
        interval,
        // An inactive plan can still have subscribers; a draft never had any
        onlyPlan: product.basePlans!.filter((p) => p === plan || p.state !== 'DRAFT').length === 1,
        regions: plan.regionalConfigs,
        otherRegions: plan.otherRegionsConfig,
      };
    } catch (error) {
      if (!isGone(error)) throw error;
      Logger.warn(`Google has no subscription product ${productId} for ${packageName}`);
      return null;
    }
  });
}

/** The prices of the way a one-time product was bought, or else of its main one */
async function fetchOneTimeListing(packageName: string, productId: string, optionId?: string): Promise<Listing | null> {
  return cached<Listing>(`${packageName}/${productId}//${optionId ?? ''}`, async () => {
    try {
      const options = (await getOneTimeProduct(productId, packageName)).purchaseOptions ?? [];
      const option =
        options.find((o) => optionId !== undefined && o.purchaseOptionId === optionId) ??
        options.find((o) => o.buyOption?.legacyCompatible) ??
        options.find((o) => o.state !== 'DRAFT');
      return option
        ? { regions: option.regionalPricingAndAvailabilityConfigs, otherRegions: option.newRegionsConfig }
        : null;
    } catch (error) {
      if (!isGone(error)) throw error;
      Logger.warn(`Google has no one-time product ${productId} for ${packageName}`);
      return null;
    }
  });
}

/** More renewals than any subscription has, so that an odd order ID can't ask for millions */
const MAX_RENEWALS = 1000;
const ORDERS_AT_ONCE = 5;

/**
 * The paid orders between the last one on record and a subscription's latest.
 * Google names only the latest, so when renewals are processed late (or their
 * notifications were missed) the ones before it have to be worked out: the
 * first order is GPA.1, its renewals GPA.1..0, GPA.1..1 and so on.
 */
async function fetchEarlierOrders(latestOrderId: string | undefined, packageName: string): Promise<Order[]> {
  const match = /^(.+)\.\.(\d+)$/.exec(latestOrderId ?? '');
  if (!match || Number(match[2]) > MAX_RENEWALS) return [];
  const ids = [match[1], ...Array.from({ length: Number(match[2]) }, (_, n) => `${match[1]}..${n}`)];
  const recorded = new Set(
    (await query('SELECT store_transaction_id AS id FROM transactions WHERE store_transaction_id = ANY($1::text[])', [ids]))
      .rows.map((row) => row.id)
  );
  let next = ids.length;
  while (next > 0 && !recorded.has(ids[next - 1])) next--;
  const missing = ids.slice(next);

  // One by one: Google fails a batch as a whole when it lacks one of the orders
  const orders: Order[] = [];
  for (let i = 0; i < missing.length; i += ORDERS_AT_ONCE) {
    const batch = await Promise.all(missing.slice(i, i + ORDERS_AT_ONCE).map((id) => fetchOrder(id, packageName)));
    batch.forEach((order, n) => {
      if (order) orders.push({ ...order, orderId: missing[i + n] });
    });
  }
  return orders;
}

/**
 * Everything the sales tables need to know about a subscription.
 * @returns null when Google doesn't know the token, or it names no product
 * @throws When Google can't be asked right now
 */
export async function fetchSubscription(packageName: string, token: string): Promise<SubscriptionSnapshot | null> {
  let purchase: SubscriptionPurchaseV2;
  try {
    purchase = await getSubscription(token, packageName);
  } catch (error) {
    if (!isGone(error)) throw error;
    return null;
  }

  const items = (purchase.lineItems ?? []).filter((item) => item.productId);
  const item = items.find((i) => i.latestSuccessfulOrderId) ?? items[0];
  if (!item) return null;
  if (items.length > 1) {
    // One row per purchase token; subscriptions with add-ons have several
    Logger.warn(`A Google subscription for ${packageName} has ${items.length} items; only ${item.productId} is tracked`);
  }

  const [order, earlierOrders, plan] = await Promise.all([
    fetchOrder(item.latestSuccessfulOrderId, packageName),
    fetchEarlierOrders(item.latestSuccessfulOrderId, packageName),
    fetchPlan(packageName, item),
  ]);
  return { purchase, item, order, earlierOrders, plan };
}

/** The status a subscription has now, or null when it was never paid for */
function statusOf(purchase: SubscriptionPurchaseV2, item: SubscriptionLineItem): 'active' | 'churned' | null {
  switch (purchase.subscriptionState) {
    case 'SUBSCRIPTION_STATE_ACTIVE':
    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD':
      return 'active';
    case 'SUBSCRIPTION_STATE_CANCELED':
      // Canceled is only the renewal turned off; it runs until it expires
      return item.expiryTime && new Date(item.expiryTime).getTime() <= Date.now() ? 'churned' : 'active';
    case 'SUBSCRIPTION_STATE_ON_HOLD':
    case 'SUBSCRIPTION_STATE_PAUSED':
    case 'SUBSCRIPTION_STATE_EXPIRED':
      return 'churned';
    default:
      return null;
  }
}

// Notifications that start a new period, ending a "recovered" one. Any other
// (a price change, a cancellation) leaves a recovered subscription recovered.
const RESTARTS_PERIOD = new Set(['SUBSCRIPTION_PURCHASED', 'SUBSCRIPTION_RENEWED', 'SUBSCRIPTION_RESTARTED']);

export async function applySubscription(
  client: DbClient,
  packageName: string,
  token: string,
  { purchase, item, order, earlierOrders, plan }: SubscriptionSnapshot,
  /** When this was so: an older one never overwrites a newer one */
  at: Date,
  notificationType?: string,
  /** Whether to throw, so that the caller is run again, when the order isn't ready */
  retryOrder = false
): Promise<void> {
  const googleState = statusOf(purchase, item);
  if (!googleState) return;
  // A purchase that another one replaced is over, whatever Google calls it
  const replacement = (await client.query(
    `SELECT customer_id FROM subscriptions WHERE linked_purchase_token = $1 ORDER BY id LIMIT 1`,
    [token]
  )).rows[0];
  const state = replacement ? 'churned' : googleState;
  const recovered = state === 'active' && notificationType === 'SUBSCRIPTION_RECOVERED';
  const keepRecovered = state === 'active' && !recovered && !RESTARTS_PERIOD.has(notificationType ?? '');
  const environment = purchase.testPurchase ? 'Sandbox' : 'Production';
  const startedAt = iso(purchase.startTime) ?? iso(at)!;

  const appId = await upsertApp(client, packageName);

  // An upgrade, a downgrade or signing up again comes as a new purchase that
  // names the one it replaces
  const linked = purchase.linkedPurchaseToken
    ? (await client.query(
        `SELECT id, customer_id FROM subscriptions WHERE store_original_transaction_id = $1`,
        [purchase.linkedPurchaseToken]
      )).rows[0]
    : undefined;
  const existing = (await client.query(
    `SELECT customer_id FROM subscriptions WHERE store_original_transaction_id = $1`,
    [token]
  )).rows[0];
  const accountId = purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId;
  const sameCustomer = existing ?? linked ?? replacement;
  const customerId: number = !accountId && sameCustomer
    ? sameCustomer.customer_id
    : await upsertCustomer(client, accountId ?? `google:${token}`, startedAt);

  // One Google product can be sold monthly and yearly at different prices, so
  // the base plan is part of what a product is here
  const basePlanId = item.offerDetails?.basePlanId;
  const storeProductId = basePlanId ? `${item.productId}:${basePlanId}` : item.productId!;
  const recurring = item.autoRenewingPlan?.recurringPrice;
  const listed = order?.lineItems?.find((l) => l.productId === item.productId)?.listingPrice;
  const price = recurring ?? listed ?? order?.total;
  // The bare product ID could mean any of its plans, unless there is just one
  const otherNames = plan?.onlyPlan ? [item.productId!] : [];
  const product = await upsertProduct(client, appId, storeProductId, 'subscription', plan, price, otherNames);

  const sale = {
    appId, customerId, product, environment,
    type: 'subscription' as const,
    fallbackPrice: price,
    fallbackTime: startedAt,
  };
  for (const earlier of earlierOrders) {
    // Settled long ago, so asking again would change nothing
    await recordSale(client, { ...sale, order: earlier, orderId: earlier.orderId, retryOrder: false });
  }
  await recordSale(client, { ...sale, order, orderId: item.latestSuccessfulOrderId, retryOrder });

  // A free trial counts for nothing until it is paid for
  const trial = item.offerPhase
    ? item.offerPhase.freeTrial !== undefined
    : order !== null && moneyToNumber(order.total) === 0;
  const amount = trial ? 0 : moneyToNumber(price) ?? Number(product.price);

  await client.query(
    `INSERT INTO subscriptions (
        app_id, customer_id, product_id, status, interval, amount, normalized_amount,
        store_original_transaction_id, will_renew, expires_at, environment, created_at, updated_at, last_verified_at,
        linked_purchase_token
     ) VALUES ($1, $2, $3, $4, COALESCE($5::varchar, 'month'), $6, $7, $8, $9, $10, $11, $12, $13, NOW(), $15)
     ON CONFLICT (store_original_transaction_id) DO UPDATE SET
        product_id = EXCLUDED.product_id,
        status = CASE WHEN $14::boolean AND subscriptions.status = 'recovered' THEN 'recovered' ELSE EXCLUDED.status END,
        interval = COALESCE($5::varchar, subscriptions.interval),
        amount = EXCLUDED.amount,
        normalized_amount = EXCLUDED.normalized_amount,
        will_renew = EXCLUDED.will_renew,
        expires_at = COALESCE(EXCLUDED.expires_at, subscriptions.expires_at),
        environment = EXCLUDED.environment,
        linked_purchase_token = COALESCE(EXCLUDED.linked_purchase_token, subscriptions.linked_purchase_token),
        updated_at = EXCLUDED.updated_at,
        last_verified_at = NOW()
     WHERE subscriptions.updated_at <= EXCLUDED.updated_at`,
    [
      appId, customerId, product.id,
      recovered ? 'recovered' : state,
      plan?.interval ?? null,
      amount,
      amount === 0 ? 0 : Number(product.price),
      token,
      // Left out of the response when false
      !replacement && item.autoRenewingPlan?.autoRenewEnabled === true,
      iso(item.expiryTime),
      environment,
      startedAt,
      iso(at),
      keepRecovered,
      purchase.linkedPurchaseToken ?? null,
    ]
  );

  if (linked) {
    // Replaced, so it must not count as a second live subscription
    await client.query(
      `UPDATE subscriptions SET status = 'churned', will_renew = false, updated_at = GREATEST(updated_at, $2::timestamp)
       WHERE id = $1 AND (status != 'churned' OR will_renew IS DISTINCT FROM false)`,
      [linked.id, iso(at)]
    );
    if (linked.customer_id !== customerId) await updateCustomerSummary(client, linked.customer_id);
  }
  await updateCustomerSummary(client, customerId);
}

/** Google stops answering for a subscription this long after it expired */
const FORGOTTEN_AFTER_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * Ends a subscription Google no longer knows, if it ran out so long ago that
 * this is why. Its expiry was missed, and it would count as revenue forever.
 * One that Google doesn't know for any other reason is left alone.
 */
export async function endForgottenSubscription(client: DbClient, token: string, at: Date): Promise<boolean> {
  const ended = await client.query(
    `UPDATE subscriptions SET status = 'churned', will_renew = false, updated_at = $2::timestamp, last_verified_at = NOW()
     WHERE store_original_transaction_id = $1 AND status != 'churned'
       AND expires_at < $3::timestamp AND updated_at <= $2::timestamp
     RETURNING customer_id`,
    [token, iso(at), iso(at.getTime() - FORGOTTEN_AFTER_MS)]
  );
  if (ended.rows.length === 0) return false;
  await updateCustomerSummary(client, ended.rows[0].customer_id);
  return true;
}

// ------------------------------------------------------------ one-time products

export interface OneTimeSnapshot {
  productId: string;
  purchase: ProductPurchase;
  order: Order | null;
  /** Null when it wasn't paid for, or Google doesn't list the product */
  listing: Listing | null;
}

const PURCHASED = 0;
const TEST = 0;
const PROMO = 1;
const REWARDED = 2;

/** Like fetchSubscription, for a one-time product */
export async function fetchOneTimePurchase(
  packageName: string,
  productId: string,
  token: string
): Promise<OneTimeSnapshot | null> {
  let purchase: ProductPurchase;
  try {
    purchase = await getProductPurchase(productId, token, packageName);
  } catch (error) {
    if (!isGone(error)) throw error;
    return null;
  }
  // A canceled or pending purchase, or one nobody paid for, has no charge to look up
  const charged = purchase.purchaseState === PURCHASED && purchase.purchaseType !== PROMO && purchase.purchaseType !== REWARDED;
  if (!charged) return { productId, purchase, order: null, listing: null };
  const order = await fetchOrder(purchase.orderId, packageName);
  const optionId = order?.lineItems?.find((l) => l.productId === productId)?.oneTimePurchaseDetails?.purchaseOptionId;
  return { productId, purchase, order, listing: await fetchOneTimeListing(packageName, productId, optionId) };
}

export async function applyOneTimePurchase(
  client: DbClient,
  packageName: string,
  token: string,
  { productId, purchase, order, listing }: OneTimeSnapshot,
  at: Date,
  /** As for applySubscription */
  retryOrder = false
): Promise<void> {
  // A Play Games reward is neither a sale nor a paying customer
  if (purchase.purchaseState !== PURCHASED || purchase.purchaseType === REWARDED) return;

  const purchasedAt = iso(purchase.purchaseTimeMillis ? Number(purchase.purchaseTimeMillis) : null) ?? iso(at)!;
  const quantity = purchase.quantity ?? 1;
  const appId = await upsertApp(client, packageName);
  const customerId = await upsertCustomer(
    client,
    purchase.obfuscatedExternalAccountId ?? `google:${token}`,
    purchasedAt
  );
  const line = order?.lineItems?.find((l) => l.productId === productId);
  // The price of one, whatever the quantity. The total is for all of them.
  const listed = line?.listingPrice ?? (quantity === 1 ? order?.total : undefined);
  const product = await upsertProduct(client, appId, productId, 'non_consumable', listing, listed);

  await recordSale(client, {
    appId, customerId, product, order, quantity,
    environment: purchase.purchaseType === TEST ? 'Sandbox' : 'Production',
    orderId: purchase.orderId ?? token,
    type: 'one_time',
    free: purchase.purchaseType === PROMO,
    fallbackPrice: listed,
    fallbackTime: purchasedAt,
    retryOrder,
  });
  // The notification names only the token and the sale only the order; this
  // ties them together, so reconciliation can tell which purchases it lacks
  await client.query(
    `UPDATE google_notifications SET order_id = $2
     WHERE purchase_token = $1 AND order_id IS NULL AND notification_type = 'ONE_TIME_PRODUCT_PURCHASED'`,
    [token, purchase.orderId ?? token]
  );
  await updateCustomerSummary(client, customerId);
}

// ---------------------------------------------------------------- sales, refunds

// An order that was paid for, including one refunded since: the refund is a
// row of its own
const PAID = new Set(['PROCESSED', 'PENDING_REFUND', 'PARTIALLY_REFUNDED', 'REFUNDED']);

/** A product row; Postgres gives decimals as strings */
interface ProductRow {
  id: number;
  price: string;
  currency: string;
}

interface Sale {
  appId: number;
  customerId: number;
  product: ProductRow;
  environment: string;
  order: Order | null;
  orderId?: string;
  type: 'subscription' | 'one_time';
  quantity?: number;
  /** Given away with a promo code, so there is no order to read */
  free?: boolean;
  fallbackPrice?: Money;
  fallbackTime: string;
  retryOrder: boolean;
}

/**
 * Records a charge, once however many notifications mention it.
 * @throws With retryOrder, when Google can't say yet what was paid
 */
async function recordSale(client: DbClient, sale: Sale): Promise<void> {
  const { appId, customerId, product, environment, order, orderId, type, quantity = 1, free = false } = sale;
  if (!orderId) return;
  // Called off before it was paid for
  if (order?.state === 'CANCELED') return;

  const unpaid = order !== null && !PAID.has(order.state ?? '');
  let amount = free ? 0 : moneyToNumber(order?.total);
  if (unpaid || (amount === null && environment !== 'Sandbox')) {
    const recorded = await client.query('SELECT 1 FROM transactions WHERE store_transaction_id = $1', [orderId]);
    if (recorded.rows.length > 0) return;
    const problem = unpaid
      ? `Order ${orderId} is not paid yet (${order.state ?? 'no state'})`
      : `Google gave no amount for order ${orderId}`;
    if (sale.retryOrder) throw new Error(`${problem}; trying again later`);
    // Better a sale missing, with a warning, than one at a made-up price
    Logger.warn(`${problem}; the sale was not recorded`);
    return;
  }
  if (amount === null) {
    // Test purchases count for nothing, and may have no order to look up
    amount = moneyToNumber(sale.fallbackPrice) ?? Number(product.price);
  }

  await client.query(
    `INSERT INTO transactions (app_id, customer_id, product_id, store_transaction_id, type, amount, currency, normalized_amount, environment, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (store_transaction_id) DO NOTHING`,
    [
      appId, customerId, product.id, orderId, type, amount,
      order?.total?.currencyCode ?? sale.fallbackPrice?.currencyCode ?? product.currency,
      // As with Apple: what the product costs now, and nothing when it was free
      amount === 0 ? 0 : Number(product.price) * quantity,
      environment,
      iso(order?.createTime) ?? sale.fallbackTime,
    ]
  );

  // The refund's own notification may have come before the sale was known
  if (order?.state === 'REFUNDED') {
    await recordRefund(client, orderId, refundTime(order));
  }
}

/** When a refunded order was refunded */
export const refundTime = (order: Order): Date =>
  new Date(order.orderHistory?.refundEvent?.eventTime ?? order.lastEventTime ?? Date.now());

/**
 * Takes back what an order's sale counted for, once.
 * @returns "known" when that was done before, "no_sale" when there is no such sale
 */
export async function recordRefund(
  client: DbClient,
  orderId: string,
  at: Date
): Promise<'recorded' | 'known' | 'no_sale'> {
  const sale = (await client.query(
    `SELECT id FROM transactions WHERE store_transaction_id = $1 AND type != 'refund'`,
    [orderId]
  )).rows[0];
  if (!sale) return 'no_sale';
  const refund = await client.query(
    `INSERT INTO transactions (app_id, customer_id, product_id, store_transaction_id, type, amount, currency, normalized_amount, environment, created_at)
     SELECT app_id, customer_id, product_id, 'refund:' || store_transaction_id, 'refund', amount, currency, normalized_amount, environment, $2::timestamp
     FROM transactions WHERE id = $1
     ON CONFLICT (store_transaction_id) DO NOTHING
     RETURNING id`,
    [sale.id, iso(at)]
  );
  return refund.rows.length > 0 ? 'recorded' : 'known';
}

// ---------------------------------------------------------------- shared rows

async function upsertApp(client: DbClient, packageName: string): Promise<number> {
  return (await client.query(
    `INSERT INTO apps (name, bundle_id, platform) VALUES ($1, $1, 'android')
     ON CONFLICT (bundle_id, platform) DO UPDATE SET bundle_id = EXCLUDED.bundle_id
     RETURNING id`,
    [packageName]
  )).rows[0].id;
}

/** The app's own account ID when it sets one, and otherwise the purchase itself */
async function upsertCustomer(client: DbClient, appUserId: string, firstSeen: string): Promise<number> {
  return (await client.query(
    `INSERT INTO customers (app_user_id, first_seen, original_purchase_date) VALUES ($1, $2, $2)
     ON CONFLICT (app_user_id) DO UPDATE SET
        request_date = NOW(),
        original_purchase_date = COALESCE(customers.original_purchase_date, EXCLUDED.original_purchase_date)
     RETURNING id`,
    [appUserId, firstSeen]
  )).rows[0].id;
}

/**
 * The product a sale is of. Every sale counts as its product's price, so a new
 * product takes the one Google lists in the reporting currency, not what its
 * first buyer paid in theirs.
 */
async function upsertProduct(
  client: DbClient,
  appId: number,
  storeProductId: string,
  type: string,
  listing: Listing | null,
  salePrice: Money | undefined,
  otherNames: string[] = []
): Promise<ProductRow> {
  const find = async () => (await client.query(
    'SELECT id, price, currency FROM products WHERE app_id = $1 AND store_product_id = $2',
    [appId, storeProductId]
  )).rows[0] as ProductRow | undefined;

  let known = await find();
  if (!known) {
    // A product made in the dashboard is matched by its name the first time
    for (const name of [storeProductId, ...otherNames]) {
      const matched = await client.query(
        `UPDATE products SET store_product_id = $2
         WHERE id = (SELECT id FROM products WHERE app_id = $1 AND store_product_id IS NULL AND name = $3 ORDER BY id LIMIT 1)
         RETURNING id`,
        [appId, storeProductId, name]
      );
      if (matched.rows.length > 0) break;
    }
    known = await find();
  }
  if (known && Number(known.price) > 0) return known;

  const currency = await getReportingCurrency(client);
  const price =
    priceIn(currency, listing?.regions, listing?.otherRegions) ??
    (salePrice?.currencyCode === currency ? salePrice : undefined);
  // A product first seen in a giveaway has no price until somebody pays
  const product = (await client.query(
    `INSERT INTO products (name, app_id, type, price, currency, store_product_id)
     VALUES ($1, $2, $3, $4, $5, $1)
     ON CONFLICT (app_id, store_product_id) DO UPDATE SET
        updated_at = NOW(),
        price = CASE WHEN products.price = 0 THEN EXCLUDED.price ELSE products.price END,
        currency = CASE WHEN products.price = 0 AND EXCLUDED.price > 0 THEN EXCLUDED.currency ELSE products.currency END
     RETURNING id, price, currency`,
    [storeProductId, appId, type, moneyToNumber(price) ?? 0, currency]
  )).rows[0] as ProductRow;
  if (Number(product.price) === 0 && (moneyToNumber(salePrice) ?? 0) > 0) {
    Logger.warn(
      `Google lists no ${currency} price for ${storeProductId}, so its sales count as 0; ` +
        'set its price on the Products page, and apply it to past sales there'
    );
  }
  return product;
}

/** Keeps a customer's summary columns in step with the sales tables */
async function updateCustomerSummary(client: DbClient, customerId: number): Promise<void> {
  await client.query(
    `UPDATE customers SET
        active_subscriptions = ARRAY(
            SELECT p.store_product_id::text FROM subscriptions s JOIN products p ON p.id = s.product_id
            WHERE s.customer_id = $1 AND s.status IN ('active', 'recovered')),
        all_purchased_product_identifiers = ARRAY(
            SELECT DISTINCT p.store_product_id::text FROM transactions t JOIN products p ON p.id = t.product_id
            WHERE t.customer_id = $1 AND t.type != 'refund'),
        latest_expiration_date = (SELECT MAX(expires_at) FROM subscriptions WHERE customer_id = $1)
     WHERE id = $1`,
    [customerId]
  );
}
