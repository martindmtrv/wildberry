import axios from 'axios';
import { getGoogleAccessToken } from '../utils/googleAuth';
import Logger from '../utils/Logger';

/**
 * Thin client for the Google Play Developer (Android Publisher) API, the pull
 * side of Google Play support: RTDN says events happened, this confirms what
 * they mean now. Paths come from the spec's purchases API definition, all under
 * https://androidpublisher.googleapis.com/androidpublisher/v3/applications.
 */
const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

/** Every Play API request must hang up on its own; no request may be left open */
export const REQUEST_TIMEOUT_MS = 10_000;

/** Follow at most this many pages of voided purchases so a bad cursor cannot spin forever */
const MAX_VOIDED_PAGES = 100;

/**
 * A failed call to the Play API. Keeps the HTTP status as a property so
 * callers can tell a permanent 404/410 from a temporary failure, and never
 * carries the purchase token, the full URL or the Authorization header.
 */
export class GoogleApiError extends Error {
  readonly httpStatus: number | undefined;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'GoogleApiError';
    this.httpStatus = httpStatus;
  }
}

/** An amount of money; int64 units arrive as a string, and zero parts are left out */
export interface Money {
  currencyCode?: string;
  units?: string;
  nanos?: number;
}

/** One item of a subscription purchase */
export interface SubscriptionLineItem {
  productId?: string;
  expiryTime?: string;
  /** Absent while the item isn't owned yet, as in a deferred replacement */
  latestSuccessfulOrderId?: string;
  offerDetails?: { basePlanId?: string; offerId?: string };
  /** Exactly one is set; freeTrial and the others may be empty objects */
  offerPhase?: { basePrice?: object; freeTrial?: object; introductoryPrice?: object; prorationPeriod?: object };
  autoRenewingPlan?: { autoRenewEnabled?: boolean; recurringPrice?: Money };
  prepaidPlan?: object;
}

/** The state of one subscription (subscriptionsv2.get), spec fields only */
export interface SubscriptionPurchaseV2 {
  kind?: string;
  etag?: string;
  /** SUBSCRIPTION_STATE_* enum, e.g. ACTIVE, IN_GRACE_PERIOD, EXPIRED */
  subscriptionState?: string;
  startTime?: string;
  regionCode?: string;
  linkedPurchaseToken?: string;
  /** Present, as an empty object, only for a license tester's purchase */
  testPurchase?: object;
  externalAccountIdentifiers?: { obfuscatedExternalAccountId?: string };
  lineItems?: SubscriptionLineItem[];
}

/** One one-time product purchase (products.get), spec fields only */
export interface ProductPurchase {
  kind?: string;
  orderId?: string;
  productId?: string;
  purchaseToken?: string;
  /** 0 Purchased, 1 Canceled, 2 Pending */
  purchaseState?: number;
  /** 0 Test, 1 Promo, 2 Rewarded; absent for an ordinary purchase */
  purchaseType?: number;
  obfuscatedExternalAccountId?: string;
  purchaseTimeMillis?: string;
  quantity?: number;
  refundableQuantity?: number;
}

/** One order (orders.get): what the customer was actually charged */
export interface Order {
  orderId?: string;
  state?: string;
  createTime?: string;
  lastEventTime?: string;
  orderHistory?: { refundEvent?: { eventTime?: string } };
  /** What the customer paid, after discounts and with tax */
  total?: Money;
  lineItems?: Array<{
    productId?: string;
    listingPrice?: Money;
    total?: Money;
    oneTimePurchaseDetails?: { purchaseOptionId?: string };
  }>;
}

interface BillingPeriod {
  billingPeriodDuration?: string;
}

/** A price per region, each in that region's currency */
export interface RegionalPrice {
  regionCode?: string;
  price?: Money;
}

/** Prices for regions Play may launch in later, always both */
export interface OtherRegionsPrices {
  usdPrice?: Money;
  eurPrice?: Money;
}

/** A subscription as set up in the Play Console (monetization.subscriptions.get) */
export interface SubscriptionProduct {
  productId?: string;
  basePlans?: Array<{
    basePlanId?: string;
    /** DRAFT, ACTIVE or INACTIVE */
    state?: string;
    regionalConfigs?: RegionalPrice[];
    otherRegionsConfig?: OtherRegionsPrices;
    autoRenewingBasePlanType?: BillingPeriod;
    prepaidBasePlanType?: BillingPeriod;
    installmentsBasePlanType?: BillingPeriod;
  }>;
}

/** A one-time product as set up in the Play Console (monetization.onetimeproducts.get) */
export interface OneTimeProduct {
  productId?: string;
  purchaseOptions?: Array<{
    purchaseOptionId?: string;
    state?: string;
    buyOption?: { legacyCompatible?: boolean };
    regionalPricingAndAvailabilityConfigs?: RegionalPrice[];
    newRegionsConfig?: OtherRegionsPrices;
  }>;
}

/** One voided (canceled, refunded or charged-back) purchase (voidedpurchases.list) */
export interface VoidedPurchase {
  kind?: string;
  orderId?: string;
  purchaseToken?: string;
  purchaseTimeMillis?: string;
  voidedQuantity?: number;
  /** 0 Other ... 8 Unacknowledged_purchase */
  voidedReason?: number;
  voidedSource?: string;
  voidedTimeMillis?: string;
}

/** A page of token pagination (discovery's TokenPagination), spec fields only */
export interface TokenPagination {
  previousPageToken?: string;
  nextPageToken?: string;
}

/** The list response, spec fields only */
export interface VoidedPurchasesListResponse {
  voidedPurchases?: VoidedPurchase[];
  tokenPagination?: TokenPagination;
}

async function apiGet<T>(label: string, path: string): Promise<T> {
  const accessToken = await getGoogleAccessToken();
  try {
    const response = await axios.get(path, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: REQUEST_TIMEOUT_MS,
    });
    return response.data as T;
  } catch (error: any) {
    // Only Google's structured error text and the status go into the message,
    // never the raw axios error, which can embed the request URL
    const httpStatus: number | undefined = error.response?.status;
    const detail: string | undefined = error.response?.data?.error?.message;
    throw new GoogleApiError(
      `Google Play API ${label} failed (HTTP ${httpStatus ?? 'n/a'})${detail ? `: ${detail}` : ''}`,
      httpStatus
    );
  }
}

/** The current or last state of one subscription, by purchase token */
export async function getSubscription(purchaseToken: string, packageName: string): Promise<SubscriptionPurchaseV2> {
  return apiGet<SubscriptionPurchaseV2>(
    'subscriptionsv2.get',
    `${BASE}/${encodeURIComponent(packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`
  );
}

/** One one-time product purchase, by product SKU and purchase token */
export async function getProductPurchase(
  productId: string,
  purchaseToken: string,
  packageName: string
): Promise<ProductPurchase> {
  return apiGet<ProductPurchase>(
    'products.get',
    `${BASE}/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(
      productId
    )}/tokens/${encodeURIComponent(purchaseToken)}`
  );
}

/** One order, by order id. Needs the Play Console permission to view financial data */
export async function getOrder(orderId: string, packageName: string): Promise<Order> {
  return apiGet<Order>(
    'orders.get',
    `${BASE}/${encodeURIComponent(packageName)}/orders/${encodeURIComponent(orderId)}`
  );
}

/** A subscription's setup, which is where its billing periods are */
export async function getSubscriptionProduct(productId: string, packageName: string): Promise<SubscriptionProduct> {
  return apiGet<SubscriptionProduct>(
    'monetization.subscriptions.get',
    `${BASE}/${encodeURIComponent(packageName)}/subscriptions/${encodeURIComponent(productId)}`
  );
}

/** A one-time product's setup, which is where its prices are */
export async function getOneTimeProduct(productId: string, packageName: string): Promise<OneTimeProduct> {
  return apiGet<OneTimeProduct>(
    'monetization.onetimeproducts.get',
    `${BASE}/${encodeURIComponent(packageName)}/oneTimeProducts/${encodeURIComponent(productId)}`
  );
}

/**
 * Every purchase Google has voided (refunded or charged back) for this
 * package in the last 30 days, the furthest back Google goes. A refund that
 * let the customer keep the purchase isn't among them.
 */
export async function getVoidedPurchases(packageName: string): Promise<VoidedPurchase[]> {
  const purchases: VoidedPurchase[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_VOIDED_PAGES; page++) {
    // type=1 includes voided subscriptions; the default is one-time products only
    const query = new URLSearchParams({ type: '1' });
    if (pageToken) query.set('token', pageToken);
    const data = await apiGet<VoidedPurchasesListResponse>(
      'voidedpurchases.list',
      `${BASE}/${encodeURIComponent(packageName)}/purchases/voidedpurchases?${query.toString()}`
    );
    purchases.push(...(data.voidedPurchases ?? []));
    pageToken = data.tokenPagination?.nextPageToken;
    if (!pageToken) return purchases;
  }
  Logger.warn(`Google lists more voided purchases for ${packageName} than ${MAX_VOIDED_PAGES} pages; the rest were skipped`);
  return purchases;
}

/** An amount as a number, or null when Google gave none */
export function moneyToNumber(money: Money | undefined): number | null {
  if (!money) return null;
  return Number(money.units ?? 0) + (money.nanos ?? 0) / 1e9;
}

/**
 * What a product costs in one currency. Several regions can share one at
 * different prices, so its home region goes first (US for USD: a currency code
 * starts with its country's), then Google's price for regions to come.
 */
export function priceIn(
  currency: string,
  regions: RegionalPrice[] = [],
  otherRegions: OtherRegionsPrices = {}
): Money | undefined {
  const matching = regions
    .filter((r) => r.price?.currencyCode === currency)
    .sort((a, b) => (a.regionCode ?? '').localeCompare(b.regionCode ?? ''));
  return (
    matching.find((r) => r.regionCode === currency.slice(0, 2))?.price ??
    [otherRegions.usdPrice, otherRegions.eurPrice].find((p) => p?.currencyCode === currency) ??
    matching[0]?.price
  );
}

/**
 * The interval an ISO 8601 billing period counts as. The sales tables know
 * months and years; as with Apple, anything shorter than about a year is a month.
 */
export function intervalFromPeriod(period: string | undefined): 'month' | 'year' | null {
  const match = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?$/.exec(period ?? '');
  if (!match || period === 'P') return null;
  const [years, months, weeks, days] = match.slice(1).map((n) => Number(n ?? 0));
  return years * 365 + months * 30 + weeks * 7 + days >= 300 ? 'year' : 'month';
}
